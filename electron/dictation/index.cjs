'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

const SCRIPTS = {
  listen: path.join(__dirname, 'listen.ps1'),
  confirm: path.join(__dirname, 'confirm.ps1'),
  paste: path.join(__dirname, 'paste.ps1'),
};

const VOICE_READY = Buffer.from('{"ready":true}');

/**
 * Die PowerShell-Skripte liefern eine JSON-Zeile. BOM und vorgelagerte
 * Warnungen werden toleriert; die letzte JSON-Zeile gewinnt.
 */
function parsePayload(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].replace(/^\uFEFF/, '').trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      // Die Bereitschaftsmeldung ist kein Ergebnis; nur Antworten mit "ok"
      // zaehlen (alle Skripte liefern dieses Feld).
      if (parsed && typeof parsed === 'object' && 'ok' in parsed) return parsed;
    } catch {
      /* weiter mit der vorherigen Zeile */
    }
  }
  return null;
}

function run(command, args, timeoutMs, onReady) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];
    let readyTail = Buffer.alloc(0);
    let readyNotified = false;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: 'timeout' });
    }, timeoutMs);

    // Erst am Ende als UTF-8 dekodieren: ein Umlaut kann sonst zwischen zwei
    // Chunks liegen und als Ersatzzeichen ankommen.
    child.stdout.on('data', (chunk) => {
      stdoutChunks.push(chunk);
      if (!onReady || readyNotified) return;
      // Das Marker-JSON ist ASCII, deshalb reicht ein Byte-Fenster ueber
      // Chunkgrenzen. Es wird nur einmal ausgeloest.
      readyTail = Buffer.concat([readyTail, chunk]);
      if (readyTail.includes(VOICE_READY)) {
        readyNotified = true;
        onReady();
        return;
      }
      if (readyTail.length > 128) readyTail = readyTail.subarray(readyTail.length - 128);
    });
    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk);
    });
    child.on('error', (error) => finish({ ok: false, error: error.message }));
    child.on('close', () => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const parsed = parsePayload(stdout);
      if (parsed) {
        finish(parsed);
        return;
      }
      const detail = stderr.trim() || stdout.trim() || 'keine Antwort';
      finish({ ok: false, error: detail.slice(0, 240) });
    });
  });
}

function available() {
  return process.platform === 'win32';
}

/** Einmalige Diktataufnahme über die Windows-Spracherkennung (SAPI, offline). */
async function listen({ culture = 'de-DE', seconds = 12, onReady } = {}) {
  if (!available()) {
    return { ok: false, error: 'Diktat wird derzeit nur unter Windows unterstützt.' };
  }
  const timeout = Math.min(25, Math.max(4, Number(seconds) || 12));
  return run(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-STA',
      '-File',
      SCRIPTS.listen,
      '-Culture',
      culture,
      '-Seconds',
      String(timeout),
    ],
    (timeout + 8) * 1000,
    onReady,
  );
}

/** Kurze Ja/Nein-Bestätigung mit kleinem Regelvokabular. */
async function confirm({ culture = 'de-DE', seconds = 6 } = {}) {
  if (!available()) {
    return { ok: false, error: 'Sprachbestätigung wird derzeit nur unter Windows unterstützt.' };
  }
  const timeout = Math.min(10, Math.max(3, Number(seconds) || 6));
  return run(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-STA',
      '-File',
      SCRIPTS.confirm,
      '-Culture',
      culture,
      '-Seconds',
      String(timeout),
    ],
    (timeout + 6) * 1000,
  );
}

/** Fügt Text ins aktive Fenster ein (Zwischenablage + Paste, Clipboard wird zurückgesetzt). */
async function typeText(text) {
  if (!text || !String(text).trim()) return { ok: false, error: 'leerer Text' };

  if (process.platform === 'win32') {
    const base64 = Buffer.from(String(text), 'utf8').toString('base64');
    return run(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', SCRIPTS.paste, '-Base64', base64],
      8000,
    );
  }

  if (process.platform === 'darwin') {
    // AppleScript: Text über argv, keine Shell-Interpolation.
    return run(
      'osascript',
      [
        '-e',
        'on run argv\nset the clipboard to item 1 of argv\ntell application "System Events" to keystroke "v" using command down\nend run',
        String(text),
      ],
      8000,
    );
  }

  // Linux: xdotool tippt direkt, ohne die Zwischenablage zu belegen.
  const result = await run('xdotool', ['type', '--clearmodifiers', '--delay', '8', '--', String(text)], 15000);
  if (result.ok) return result;
  return { ok: false, error: result.error || 'xdotool nicht verfügbar' };
}

module.exports = { available, listen, confirm, typeText, parsePayload, run };
