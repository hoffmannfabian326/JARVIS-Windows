'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const si = require('systeminformation');

/** Zustimmung wird einmalig im Benutzerverzeichnis gespeichert. */
function consentFile() {
  return path.join(app.getPath('userData'), 'monitor-consent.json');
}

function getConsent() {
  try {
    const raw = JSON.parse(fs.readFileSync(consentFile(), 'utf8'));
    return typeof raw?.granted === 'boolean' ? raw.granted : null;
  } catch {
    return null;
  }
}

function setConsent(granted) {
  try {
    fs.mkdirSync(path.dirname(consentFile()), { recursive: true });
    fs.writeFileSync(consentFile(), JSON.stringify({ granted: Boolean(granted), at: new Date().toISOString() }));
  } catch {
    /* nicht schreibbar: Zustimmung gilt nur für diese Sitzung */
  }
  return Boolean(granted);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function pickGpu(graphics) {
  const controllers = graphics?.controllers ?? [];
  return (
    controllers.find((c) => c.utilizationGpu != null || c.temperatureGpu != null) ??
    controllers.find((c) => c.model) ??
    null
  );
}

/**
 * Grafik und Temperatur sind die teuersten Abfragen: Unter Windows starten
 * sie eigene WMI- bzw. nvidia-smi-Prozesse. Für die Anzeige reicht ein
 * Zehn-Sekunden-Takt, CPU/RAM bleiben aktuell.
 */
const SLOW_TTL_MS = 10_000;
/** Telemetrie, Automation und Gaming fragen parallel — ein kurzer Cache bündelt das. */
const SAMPLE_TTL_MS = 2500;
/**
 * WMI- und nvidia-smi-Abfragen können unter Windows hängen bleiben. Jede
 * Einzelabfrage bekommt deshalb ein Zeitlimit, damit ein Messzyklus nie offen
 * bleibt und der letzte Stand weiter angezeigt wird.
 */
const QUERY_TIMEOUT_MS = 4000;
/** Notbremse für den gesamten Zyklus, falls das Sammeln selbst hängt. */
const SAMPLE_TIMEOUT_MS = 5000;

/** Wettlauf gegen die Uhr; nach Ablauf zählt der Ersatzwert. */
function withTimeout(promise, ms, fallback) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallback), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function runQuery(query) {
  return withTimeout(Promise.resolve().then(query), QUERY_TIMEOUT_MS, null);
}

let cachedSample = null;
let cachedAt = 0;
let pendingSample = null;
let graphicsCache = null;
let graphicsAt = 0;
let graphicsPending = false;
let temperatureCache = null;
let temperatureAt = 0;
let temperaturePending = false;

/** Laufende Abfragen werden nicht verdoppelt; solange sie hängen, gilt der Cache. */
function graphicsQuery() {
  graphicsPending = true;
  return runQuery(() => si.graphics()).finally(() => {
    graphicsPending = false;
  });
}

function temperatureQuery() {
  temperaturePending = true;
  return runQuery(() => si.cpuTemperature()).finally(() => {
    temperaturePending = false;
  });
}

async function collect() {
  const started = Date.now();
  const graphicsFresh = Boolean(graphicsCache) && started - graphicsAt < SLOW_TTL_MS;
  const temperatureFresh = Boolean(temperatureCache) && started - temperatureAt < SLOW_TTL_MS;
  const [load, temperature, mem, graphics, disks, networks] = await Promise.all([
    runQuery(() => si.currentLoad()),
    temperatureFresh || temperaturePending ? Promise.resolve(temperatureCache) : temperatureQuery(),
    runQuery(() => si.mem()),
    graphicsFresh || graphicsPending ? Promise.resolve(graphicsCache) : graphicsQuery(),
    withTimeout(Promise.resolve().then(() => si.fsSize()), QUERY_TIMEOUT_MS, []),
    withTimeout(Promise.resolve().then(() => si.networkStats()), QUERY_TIMEOUT_MS, []),
  ]);
  if (!graphicsFresh && graphics) {
    graphicsCache = graphics;
    graphicsAt = Date.now();
  }
  if (!temperatureFresh && temperature) {
    temperatureCache = temperature;
    temperatureAt = Date.now();
  }

  const gpu = pickGpu(graphics);
  const cpuTemp = finite(temperature?.main) && temperature.main > 0 ? Math.round(temperature.main) : null;

  return {
    at: Date.now(),
    cpu: {
      load: finite(load?.currentLoad) ? Math.round(load.currentLoad) : null,
      temp: cpuTemp,
      cores: finite(load?.cpus?.length) ? load.cpus.length : null,
    },
    gpu: {
      name: gpu?.model ?? null,
      load: finite(gpu?.utilizationGpu) ? Math.round(gpu.utilizationGpu) : null,
      temp: finite(gpu?.temperatureGpu) ? Math.round(gpu.temperatureGpu) : null,
      // systeminformation liefert die nvidia-smi-Werte in MiB, der Hub
      // speichert und formatiert VRAM jedoch in Bytes.
      vramUsed: Number.isFinite(gpu?.memoryUsed) ? Math.round(gpu.memoryUsed * 1024 * 1024) : null,
      vramTotal: Number.isFinite(gpu?.memoryTotal) ? Math.round(gpu.memoryTotal * 1024 * 1024) : null,
    },
    mem:
      mem && finite(mem.total) && mem.total > 0 && finite(mem.used)
        ? {
            used: mem.used,
            total: mem.total,
            percent: Math.max(0, Math.min(100, Math.round((mem.used / mem.total) * 100))),
          }
        : null,
    disk: (() => {
      const disk = (disks ?? []).find((entry) => finite(entry.size) && entry.size > 0) ?? null;
      if (!disk) return null;
      const rawPercent = finite(disk.use) ? disk.use : finite(disk.used) ? (disk.used / disk.size) * 100 : 0;
      return {
        used: finite(disk.used) ? disk.used : 0,
        size: disk.size,
        percent: Math.max(0, Math.min(100, Math.round(rawPercent))),
        mount: disk.mount ?? null,
      };
    })(),
    net: (() => {
      const active = (networks ?? []).filter((entry) => entry.operstate === 'up' && !entry.virtual);
      const list = active.length ? active : networks ?? [];
      if (!list.length) return null;
      const down = list.reduce((sum, entry) => sum + Math.max(0, finite(entry.rx_sec) ? entry.rx_sec : 0), 0);
      const up = list.reduce((sum, entry) => sum + Math.max(0, finite(entry.tx_sec) ? entry.tx_sec : 0), 0);
      return { down, up };
    })(),
  };
}

/**
 * Liefert einen gemeinsamen Messwert. Läuft bereits eine Abfrage, warten
 * alle weiteren Aufrufer auf dieselbe Zusage, statt eigene Prozesse zu
 * starten — das war die größte Dauerlast im Hauptprozess.
 */
async function sample() {
  if (cachedSample && Date.now() - cachedAt < SAMPLE_TTL_MS) return cachedSample;
  if (pendingSample) return pendingSample;
  pendingSample = withTimeout(collect(), SAMPLE_TIMEOUT_MS, null)
    .then((next) => {
      // Zeitlimit gerissen: Der letzte Messwert bleibt gültig, und der nächste
      // Aufruf startet einen frischen Versuch statt dauerhaft zu warten.
      if (!next) return cachedSample;
      cachedSample = next;
      cachedAt = Date.now();
      return next;
    })
    .finally(() => {
      pendingSample = null;
    });
  return pendingSample;
}

module.exports = { getConsent, setConsent, sample };
