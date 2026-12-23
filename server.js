const http = require('http');
const fs = require('fs');
const path = require('path');
const { getDriveCapabilities, hasDisc, identifyDisc, ejectDisc } = require('./lib/drive');
const { ripAudioCD, ripVideoDisc, ripDataDisc, ripSimulated } = require('./lib/ripper');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf-8'));
const SIMULATE = config.simulate || process.env.AUTORIPPER_SIMULATE === '1';

const MIN_REAL_OUTPUT_BYTES = 1024 * 1024; // 1MB - filters out empty/near-empty stub files
function outputLooksReal(outDir) {
  try {
    const walk = (dir) => {
      let total = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) total += walk(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      }
      return total;
    };
    return walk(outDir) >= MIN_REAL_OUTPUT_BYTES;
  } catch (e) {
    return false;
  }
}

// ---- state ----
// state per drive: idle | identifying | ripping | done | error
const drives = new Map(); // device -> { label, capabilities, discPresent, state, percent, message, history }

const sseClients = new Set();
function broadcast() {
  const payload = JSON.stringify({ drives: [...drives.entries()].map(([device, d]) => ({ device, ...d })) });
  for (const res of sseClients) res.write(`data: ${payload}\n\n`);
}

function updateDrive(device, patch) {
  const d = drives.get(device);
  Object.assign(d, patch);
  broadcast();
}

// ---- drive monitor loop ----
async function initDrive(device, label) {
  const capabilities = SIMULATE
    ? { device, supportsBD: true, supportsDVD: true, supportsCD: true, model: 'Simulated Drive', ok: true }
    : await getDriveCapabilities(device);
  drives.set(device, {
    label,
    capabilities,
    discPresent: false,
    state: 'idle',
    percent: 0,
    message: 'Waiting for disc...',
    history: [],
  });
}

async function pollLoop(device) {
  const d = drives.get(device);
  // don't interrupt an active rip with polling
  if (d.state === 'ripping' || d.state === 'identifying') return;

  // drive may not have existed at startup (e.g. USB drive plugged in later) -
  // keep retrying capability detection until it succeeds, so no restart is needed
  if (!SIMULATE && !d.capabilities.ok) {
    const caps = await getDriveCapabilities(device);
    if (caps.ok) {
      d.capabilities = caps;
      updateDrive(device, { message: `Drive detected: ${caps.model}` });
    }
  }

  const present = SIMULATE ? d._simPresent : await hasDisc(device);
  if (present && !d.discPresent) {
    d.discPresent = true;
    await handleNewDisc(device);
  } else if (!present && d.discPresent && d.state !== 'ripping') {
    d.discPresent = false;
    updateDrive(device, { state: 'idle', percent: 0, message: 'Waiting for disc...' });
  }
}

async function handleNewDisc(device) {
  updateDrive(device, { state: 'identifying', percent: 0, message: 'Identifying disc...' });
  try {
    const info = SIMULATE
      ? { type: ['audio-cd', 'dvd', 'bluray'][Math.floor(Math.random() * 3)] }
      : await identifyDisc(device);

    if (info.type === 'unknown') {
      updateDrive(device, { state: 'error', message: 'Could not identify disc type. Safe to eject.' });
      return;
    }

    const niceName = info.label ? info.label.replace(/_/g, ' ') : info.type;
    updateDrive(device, { state: 'ripping', percent: 0, message: `Ripping ${niceName}...` });
    const onProgress = ({ percent, message }) => {
      updateDrive(device, {
        percent: percent ?? drives.get(device).percent,
        message: message ?? drives.get(device).message,
      });
    };

    let result;
    if (SIMULATE) {
      result = await ripSimulated(info.type, onProgress);
    } else if (info.type === 'audio-cd') {
      result = await ripAudioCD(device, config.stagingDir, onProgress);
    } else if (info.type === 'data-disc') {
      result = await ripDataDisc(device, config.stagingDir, info.label, onProgress);
    } else {
      result = await ripVideoDisc(device, config.stagingDir, info.type, onProgress);
    }

    // A tool exiting 0 doesn't guarantee it actually produced anything - verify
    // real output exists before declaring success and ejecting. Silently
    // trusting exit code alone already let two empty rips through tonight.
    if (!SIMULATE) {
      const producedOutput = outputLooksReal(result.outDir);
      if (!producedOutput) {
        updateDrive(device, {
          state: 'error',
          message: `Rip reported success but produced no usable output in ${result.outDir}. Disc NOT ejected - check logs before removing it.`,
        });
        return; // do not eject - keep the disc in place until a human looks at it
      }
    }

    const d = drives.get(device);
    d.history.unshift({ type: info.type, outDir: result.outDir, finishedAt: new Date().toISOString() });
    updateDrive(device, { state: 'done', percent: 100, message: `Done -> ${result.outDir}. Safe to swap disc.` });

    if (SIMULATE) d._simPresent = false;
    else await ejectDisc(device);

    // after a short grace period, drop back to idle so the light goes fully green/neutral
    setTimeout(() => {
      const cur = drives.get(device);
      if (cur.state === 'done') updateDrive(device, { state: 'idle', discPresent: false, percent: 0, message: 'Waiting for disc...' });
    }, 8000);
  } catch (err) {
    updateDrive(device, { state: 'error', message: `Rip failed: ${err.message}` });
  }
}

// ---- simulate mode disc-insert trigger (for testing without hardware) ----
function simInsert(device) {
  const d = drives.get(device);
  if (!d) return false;
  d._simPresent = true;
  return true;
}
function simEject(device) {
  const d = drives.get(device);
  if (!d) return false;
  d._simPresent = false;
  return true;
}

// ---- HTTP server ----
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ drives: [...drives.entries()].map(([device, d]) => ({ device, ...d })) })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (url.pathname === '/api/simulate/insert' && req.method === 'POST') {
    const device = url.searchParams.get('device');
    const ok = simInsert(device);
    res.writeHead(ok ? 200 : 404).end();
    return;
  }
  if (url.pathname === '/api/simulate/eject' && req.method === 'POST') {
    const device = url.searchParams.get('device');
    const ok = simEject(device);
    res.writeHead(ok ? 200 : 404).end();
    return;
  }

  if (url.pathname === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ simulate: SIMULATE, stagingDir: config.stagingDir }));
    return;
  }

  // static files
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.join(__dirname, 'public', filePath);
  if (!filePath.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403).end(); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

(async () => {
  for (const drive of config.drives) {
    await initDrive(drive.device, drive.label);
  }
  setInterval(() => {
    for (const device of drives.keys()) pollLoop(device);
  }, config.pollIntervalMs);

  server.listen(config.port, () => {
    console.log(`autoripper listening on http://localhost:${config.port}${SIMULATE ? '  [SIMULATE MODE]' : ''}`);
  });
})();
