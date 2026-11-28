import { execFileSync } from 'node:child_process';
import { setDefaultResultOrder } from 'node:dns';
import { EnvHttpProxyAgent, ProxyAgent, fetch as undiciFetch } from 'undici';

// Windows löst Namen gelegentlich zuerst über IPv6 auf, obwohl IPv6 nicht ins
// Internet führt. Node/undici versucht dann den toten Weg. IPv4 zuerst ist für
// die Anbieter-Endpunkte die robustere Wahl und ändert nichts an IPv6-Zielen.
try {
  setDefaultResultOrder('ipv4first');
} catch {
  // Ältere Node-Versionen kennen die Option nicht; dann gilt die Systemreihenfolge.
}

const ROUTE_TTL_MS = 5 * 60_000;
let proxyEnv = null;

function envValue(...names) {
  for (const name of names) {
    const value = proxyEnv ? proxyEnv[name] : process.env[name];
    if (value && String(value).trim()) return String(value).trim();
  }
  return '';
}

function normalizeProxy(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.href;
  } catch {
    return '';
  }
}

/** Nur für die Anzeige: Zugangsdaten aus einer Proxy-URL entfernen. */
function sanitizeProxy(value) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

function parseWindowsProxy(value) {
  const parts = String(value || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean);
  const pick =
    parts.find((part) => /^https=/i.test(part)) ||
    parts.find((part) => /^http=/i.test(part)) ||
    parts.find((part) => !part.includes('='));
  if (!pick) return '';
  const raw = pick.replace(/^[a-z]+=/i, '').trim();
  if (!raw || /^socks/i.test(raw)) return '';
  return normalizeProxy(raw);
}

/** Nur für Tests und die Windows-Erkennung; liest die Ausgabe von reg query. */
export function parseWindowsProxySettings(output) {
  const text = String(output || '').replace(/\0/g, '');
  const value = (name) => {
    const match = text.match(new RegExp(`\\s${name}\\s+REG_\\w+\\s+(.+)$`, 'm'));
    return match ? match[1].trim() : '';
  };
  const enabled = /^(0x1|1)$/i.test(value('ProxyEnable'));
  const server = value('ProxyServer');
  const bypass = value('ProxyOverride');
  const pac = Boolean(value('AutoConfigURL'));
  if (!enabled || !server) return { proxy: '', bypass, pac, unsupported: false };
  const proxy = parseWindowsProxy(server);
  return { proxy, bypass, pac, unsupported: !proxy && Boolean(server) };
}

function readWindowsProxy() {
  if (process.platform !== 'win32') return { proxy: '', bypass: '', pac: false, unsupported: false };
  try {
    const output = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return parseWindowsProxySettings(output);
  } catch {
    return { proxy: '', bypass: '', pac: false, unsupported: false };
  }
}

function detectRoute() {
  const rawHttp = envValue('HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy');
  const rawHttps = envValue('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy');
  const httpProxy = normalizeProxy(rawHttp);
  const httpsProxy = normalizeProxy(rawHttps);

  if (rawHttp || rawHttps) {
    if ((rawHttp && !httpProxy) || (rawHttps && !httpsProxy)) {
      return {
        dispatcher: null,
        bypass: '',
        status: { mode: 'invalid', proxy: '', source: 'Umgebungsvariable' },
      };
    }
    try {
      const dispatcher = new EnvHttpProxyAgent({
        // Leere Werte dürfen nicht auf process.env zurückfallen; die Quelle
        // ist bereits die zusammengeführte Konfiguration.
        httpProxy: httpProxy || '',
        httpsProxy: httpsProxy || '',
        noProxy: envValue('NO_PROXY', 'no_proxy'),
        // HTTP-Ziele gehen als absolute URL an den Proxy; HTTPS tunnelt weiter.
        proxyTunnel: false,
      });
      return {
        dispatcher,
        // NO_PROXY wird vom Agenten selbst ausgewertet.
        bypass: '',
        status: {
          mode: 'env',
          proxy: sanitizeProxy(httpsProxy || httpProxy),
          source: 'Umgebungsvariable',
        },
      };
    } catch {
      return {
        dispatcher: null,
        bypass: '',
        status: { mode: 'invalid', proxy: '', source: 'Umgebungsvariable' },
      };
    }
  }

  const system = readWindowsProxy();
  if (system.proxy) {
    try {
      return {
        dispatcher: new ProxyAgent({ uri: system.proxy, proxyTunnel: false }),
        bypass: system.bypass,
        status: { mode: 'system', proxy: sanitizeProxy(system.proxy), source: 'Windows' },
      };
    } catch {
      return {
        dispatcher: null,
        bypass: '',
        status: { mode: 'invalid', proxy: '', source: 'Windows' },
      };
    }
  }
  if (system.unsupported) {
    return {
      dispatcher: null,
      bypass: '',
      status: { mode: 'unsupported', proxy: '', source: 'Windows' },
    };
  }
  if (system.pac) {
    return {
      dispatcher: null,
      bypass: '',
      status: { mode: 'pac', proxy: '', source: 'Windows (PAC)' },
    };
  }
  return {
    dispatcher: null,
    bypass: '',
    status: { mode: 'direct', proxy: '', source: 'Direktverbindung' },
  };
}

let current = null;
let currentAt = 0;

function route(force = false) {
  const now = Date.now();
  if (!force && current && now - currentAt < ROUTE_TTL_MS) return current;
  current = detectRoute();
  currentAt = now;
  return current;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

function matchesBypass(hostname, rules) {
  const host = String(hostname || '').toLowerCase();
  if (isLoopbackHost(host)) return true;
  for (const raw of String(rules || '').split(';')) {
    const rule = raw.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    const pattern = rule.replace(/^\*\.?/, '').replace(/^\./, '');
    if (!pattern) continue;
    if (!pattern.includes('*')) {
      if (host === pattern || host.endsWith(`.${pattern}`)) return true;
      continue;
    }
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    if (new RegExp(`^${escaped}$`, 'i').test(host)) return true;
  }
  return false;
}

/**
 * fetch für alle ausgehenden Anbieter- und Suchanfragen. Nutzt denselben
 * Netzwerkweg wie der Rest des Rechners: Proxy aus der Umgebung oder aus den
 * Windows-Interneteinstellungen. Lokale Dienste bleiben immer direkt.
 */
export function fetchOutbound(url, options = {}) {
  const active = route();
  let target;
  try {
    target = new URL(url);
  } catch {
    return undiciFetch(url, options);
  }
  if (!active.dispatcher || matchesBypass(target.hostname, active.bypass)) {
    return undiciFetch(url, options);
  }
  return undiciFetch(url, { ...options, dispatcher: active.dispatcher });
}

/** Liest Proxy-Einstellungen beim nächsten Aufruf neu ein. */
export function refreshOutbound() {
  return route(true);
}

/**
 * Übernimmt Proxy-Variablen aus der .env. Der lokale Proxy lädt die .env
 * selbst und schreibt sie nicht in process.env; ohne diesen Schritt würden
 * HTTPS_PROXY & Co. aus der Datei ignoriert.
 */
export function configureOutbound(env) {
  proxyEnv = env && typeof env === 'object' ? { ...env } : null;
  return refreshOutbound();
}

/** Öffentlich nur für Diagnose; enthält keine Zugangsdaten. */
export function outboundStatus() {
  return { ...route().status };
}

function networkDetails(error) {
  const codes = [];
  const messages = [];
  const seen = new Set();
  const visit = (value, depth = 0) => {
    if (!value || depth > 4 || seen.has(value)) return;
    if (typeof value === 'object') seen.add(value);
    if (value.code) codes.push(String(value.code));
    if (value.errno) codes.push(String(value.errno));
    if (typeof value.message === 'string' && value.message.trim()) {
      messages.push(value.message.trim());
    }
    if (Array.isArray(value.errors)) value.errors.forEach((entry) => visit(entry, depth + 1));
    if (value.cause && value.cause !== value) visit(value.cause, depth + 1);
  };
  visit(error);
  return {
    codes: codes.join(' ').toUpperCase(),
    message: messages
      .join(' ')
      .replace(/\s+/g, ' ')
      .replace(/([?&](?:key|api[_-]?key|apikey|token|access[_-]?token)=)[^&\s]+/gi, '$1…')
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1…')
      .replace(/(https?:\/\/)[^/@\s]+@/gi, '$1…@')
      .slice(0, 180),
  };
}

/** Übersetzt einen Transportfehler in eine kurze, hilfreiche Ursache. */
export function describeNetworkError(error) {
  const haystack = networkDetails(error);
  const text = `${haystack.codes} ${haystack.message}`;
  if (/ENOTFOUND|EAI_AGAIN|ENODATA/i.test(text)) return 'DNS-Auflösung fehlgeschlagen';
  if (/ECONNREFUSED/i.test(text)) return 'Verbindung vom Ziel abgelehnt';
  if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|CONNECT_TIMEOUT/i.test(text)) {
    return 'Verbindungsaufbau hat zu lange gedauert';
  }
  if (/CERT_|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS_CERT|ERR_SSL|certificate/i.test(text)) {
    return 'TLS-Zertifikat nicht vertrauenswürdig';
  }
  if (/PROXY|Proxy Authentication/i.test(text)) return 'Proxy-Verbindung fehlgeschlagen';
  if (/ENETUNREACH|EHOSTUNREACH|ENETDOWN/i.test(text)) return 'Netzwerk nicht erreichbar';
  if (/ECONNRESET|UND_ERR_SOCKET|other side closed/i.test(text)) return 'Verbindung wurde unterbrochen';
  if (/EPROTO|SSL|TLS/i.test(text)) return 'TLS-Verbindung fehlgeschlagen';
  if (/ERR_INVALID_URL/i.test(text)) return 'Anbieter-Adresse ist ungültig';
  return haystack.message ? `Netzwerkfehler: ${haystack.message}` : 'Netzwerkfehler ohne nähere Angabe';
}
