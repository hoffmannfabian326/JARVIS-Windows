'use strict';

const http = require('node:http');
const { spawn } = require('node:child_process');

const DEFAULT_PORTS = [8789, 8790, 8791, 8792];
const DEFAULT_RESTART_DELAYS = [1000, 2000, 4000, 8000, 15000];
const MAX_STDERR_LINES = 40;

/** Wartet, bis der lokale Proxy auf dem Port antwortet. */
function waitForHealth(port, attempts = 60, intervalMs = 200) {
  return new Promise((resolve) => {
    let tries = 0;
    const probe = () => {
      tries += 1;
      const request = http.get(
        { host: '127.0.0.1', port, path: '/api/health', timeout: 400 },
        (response) => {
          response.resume();
          if (response.statusCode === 200) resolve(true);
          else retry();
        },
      );
      request.on('error', retry);
      request.on('timeout', () => {
        request.destroy();
        retry();
      });
    };
    const retry = () => {
      if (tries >= attempts) resolve(false);
      else setTimeout(probe, intervalMs);
    };
    probe();
  });
}

/** Beendet einen Prozess und wartet kurz auf dessen Ende. */
function terminate(child, graceMs = 1500) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* schon beendet */
      }
      finish();
    }, graceMs);
    child.once('exit', finish);
    try {
      child.kill();
    } catch {
      finish();
    }
  });
}

function cleanLine(line) {
  return String(line)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(sk[_-]|xi-|AIza)[A-Za-z0-9_-]{8,}/g, '$1…')
    .replace(/(Bearer\s+)[^\s]+/gi, '$1…')
    .replace(/([?&](?:key|api[_-]?key|apikey|token|access[_-]?token)=)[^&\s]+/gi, '$1…')
    .replace(/\s+$/, '')
    .slice(0, 600);
}

function timeLabel(at) {
  return new Date(at).toLocaleTimeString('de-DE', { hour12: false });
}

/**
 * Startet server.mjs, prüft die Gesundheit und startet nach einem Absturz mit
 * wachsendem Abstand neu. stderr bleibt als Ringpuffer für das Fehlerprogramm
 * erhalten; Zugangsdaten werden dabei grob maskiert.
 */
function createServerWatchdog(options = {}) {
  const {
    serverPath,
    ports = DEFAULT_PORTS,
    cwd,
    env = {},
    spawnImpl = spawn,
    checkHealth = (port) => waitForHealth(port),
    restartDelays = DEFAULT_RESTART_DELAYS,
    stableMs = 30_000,
    maxStderrLines = MAX_STDERR_LINES,
    onReady = () => {},
    onCrash = () => {},
    onState = () => {},
    logger = console,
  } = options;

  if (!serverPath) throw new Error('serverPath fehlt');

  let stopping = false;
  let starting = false;
  let ready = false;
  let state = 'stopped';
  let child = null;
  let currentPort = null;
  let currentUrl = '';
  let startedAt = 0;
  let readyAt = 0;
  let restarts = 0;
  let restartAttempt = 0;
  let restartTimer = null;
  let nextRestartAt = null;
  let lastExit = null;
  let lastError = '';
  const stderr = [];

  function snapshot() {
    return {
      managed: true,
      state,
      pid: child?.pid ?? null,
      port: currentPort,
      url: currentUrl,
      restarts,
      restartAttempt,
      nextRestartAt,
      lastExit: lastExit ? { ...lastExit } : null,
      startedAt,
      stderr: stderr.slice(),
      lastError,
    };
  }

  function safe(callback, value) {
    try {
      callback(value);
    } catch (error) {
      logger.warn?.('[jarvis] Server-Watchdog-Callback fehlgeschlagen:', error?.message ?? error);
    }
  }

  function setState(next) {
    state = next;
    safe(onState, snapshot());
  }

  function pushStderr(port, line) {
    const text = cleanLine(line);
    if (!text) return;
    stderr.push(`${timeLabel(Date.now())} [${port}] ${text}`);
    if (stderr.length > maxStderrLines) stderr.splice(0, stderr.length - maxStderrLines);
  }

  function attachLogs(proc, port) {
    for (const stream of [proc.stdout, proc.stderr]) {
      if (!stream) continue;
      stream.setEncoding('utf8');
      let pending = '';
      stream.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() || '';
        if (stream === proc.stderr) {
          for (const line of lines) pushStderr(port, line);
        }
      });
      stream.on('end', () => {
        if (stream === proc.stderr && pending.trim()) pushStderr(port, pending);
        pending = '';
      });
    }
  }

  function scheduleRestart() {
    if (stopping || restartTimer) return;
    const delay = restartDelays[Math.min(restartAttempt, restartDelays.length - 1)] ?? 1000;
    restartAttempt += 1;
    restarts += 1;
    nextRestartAt = Date.now() + delay;
    setState('restarting');
    safe(onCrash, snapshot());
    restartTimer = setTimeout(async () => {
      restartTimer = null;
      nextRestartAt = null;
      if (stopping) return;
      const info = await launch(true);
      if (!info && !stopping) {
        lastExit = {
          at: Date.now(),
          code: null,
          signal: null,
          uptimeMs: 0,
          port: currentPort,
        };
        scheduleRestart();
      }
    }, delay);
    restartTimer.unref?.();
  }

  function handleExit(proc, port, code, signal, error) {
    if (proc !== child) return;
    child = null;
    ready = false;
    if (stopping) {
      setState('stopped');
      return;
    }
    if (starting) {
      lastError = error ? String(error.message || error).slice(0, 300) : '';
      return;
    }
    const uptimeMs = readyAt ? Math.max(0, Date.now() - readyAt) : 0;
    if (uptimeMs >= stableMs) restartAttempt = 0;
    lastExit = {
      at: Date.now(),
      code: typeof code === 'number' ? code : null,
      signal: signal || null,
      uptimeMs,
      port,
    };
    lastError = error ? String(error.message || error).slice(0, 300) : '';
    if (error) pushStderr(port, `Prozessfehler: ${lastError}`);
    startedAt = 0;
    readyAt = 0;
    scheduleRestart();
  }

  function spawnChild(port) {
    const proc = spawnImpl(process.execPath, [serverPath], {
      cwd,
      env: { ...env, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;
    currentPort = port;
    currentUrl = `http://127.0.0.1:${port}/`;
    attachLogs(proc, port);

    let handled = false;
    const finish = (code, signal, error) => {
      if (handled) return;
      handled = true;
      handleExit(proc, port, code, signal, error);
    };
    proc.once('exit', (code, signal) => finish(code, signal, null));
    proc.once('error', (error) => finish(null, null, error));
    return proc;
  }

  async function launch(restart = false) {
    starting = true;
    setState('starting');
    const order = restart && currentPort
      ? [currentPort, ...ports.filter((port) => port !== currentPort)]
      : [...ports];

    for (const port of order) {
      if (stopping) break;
      const proc = spawnChild(port);
      let healthy = false;
      try {
        healthy = await Promise.race([
          checkHealth(port),
          new Promise((resolve) => proc.once('exit', () => resolve(false))),
          new Promise((resolve) => proc.once('error', () => resolve(false))),
        ]);
      } catch (error) {
        lastError = String(error?.message || error).slice(0, 300);
        healthy = false;
      }

      if (stopping) {
        await terminate(proc);
        break;
      }
      if (healthy && proc.exitCode === null && !proc.killed) {
        starting = false;
        ready = true;
        startedAt = Date.now();
        readyAt = Date.now();
        currentPort = port;
        currentUrl = `http://127.0.0.1:${port}/`;
        setState('running');
        const info = snapshot();
        safe(onReady, info);
        return info;
      }

      await terminate(proc);
      if (child === proc) child = null;
    }

    starting = false;
    ready = false;
    if (!stopping) setState('failed');
    return null;
  }

  async function start() {
    stopping = false;
    if (child && ready) return snapshot();
    const info = await launch(false);
    if (!info && !stopping) setState('failed');
    return info;
  }

  function stop() {
    stopping = true;
    starting = false;
    ready = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    nextRestartAt = null;
    const proc = child;
    child = null;
    setState('stopped');
    if (proc) void terminate(proc);
  }

  return {
    start,
    stop,
    status: snapshot,
    get state() {
      return state;
    },
  };
}

module.exports = { createServerWatchdog, waitForHealth, terminate };
