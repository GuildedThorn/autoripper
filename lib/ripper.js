const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

// Full raw stdout+stderr of the ripping tool, written alongside its output.
// Exit-code-0-but-produced-nothing failures are otherwise undiagnosable after
// the fact - the only in-memory trace was a single truncated "last line".
function openLog(outDir, toolName) {
  const stream = fs.createWriteStream(path.join(outDir, 'rip.log'), { flags: 'a' });
  stream.write(`--- ${toolName} started ${new Date().toISOString()} ---\n`);
  return stream;
}

// Rip an audio CD with abcde -> FLAC, into <stagingDir>/CD/<timestamp>/
// abcde handles MusicBrainz lookup + tagging + track splitting itself.
function ripAudioCD(device, stagingDir, onProgress) {
  return new Promise((resolve, reject) => {
    const outDir = path.join(stagingDir, 'CD', `rip-${Date.now()}`);
    ensureDir(outDir);
    const log = openLog(outDir, 'abcde');
    // OUTPUTDIR is set via env so we don't need a persistent abcde.conf edit per rip
    const child = spawn('abcde', ['-d', device, '-o', 'flac', '-N'], {
      cwd: outDir,
      env: { ...process.env, OUTPUTDIR: outDir },
    });
    let lastLine = '';
    child.stdout.on('data', (d) => {
      const text = d.toString();
      log.write(text);
      lastLine = text.trim().split('\n').pop() || lastLine;
      onProgress({ message: lastLine });
    });
    child.stderr.on('data', (d) => {
      const text = d.toString();
      log.write(text);
      lastLine = text.trim().split('\n').pop() || lastLine;
      onProgress({ message: lastLine });
    });
    child.on('error', reject);
    child.on('close', (code) => {
      log.end();
      if (code === 0) resolve({ outDir });
      else reject(new Error(`abcde exited with code ${code}: ${lastLine}`));
    });
  });
}

// Rip a DVD/Blu-ray with makemkvcon -> MKV, into <stagingDir>/<Movie|Bluray>/<timestamp>/
function ripVideoDisc(device, stagingDir, discType, onProgress) {
  return new Promise((resolve, reject) => {
    const folder = discType === 'bluray' ? 'Bluray' : discType === 'dvd' ? 'DVD' : 'Video';
    const outDir = path.join(stagingDir, folder, `rip-${Date.now()}`);
    ensureDir(outDir);
    const log = openLog(outDir, 'makemkvcon');
    // "disc:9999" auto-index doesn't exist; makemkvcon accepts a device path directly via dev:
    const args = ['-r', '--progress=-stdout', 'mkv', `dev:${device}`, 'all', outDir];
    const child = spawn('makemkvcon', args);
    let percent = 0;
    let title = 'Identifying disc...';
    child.stdout.on('data', (d) => {
      log.write(d);
      for (const line of d.toString().split('\n')) {
        if (!line) continue;
        // PRGV:current,total,max  -- overall progress
        const prgv = line.match(/^PRGV:(\d+),(\d+),(\d+)/);
        if (prgv) {
          const [, current, , max] = prgv;
          percent = Math.round((Number(current) / Number(max)) * 100);
        }
        // PRGC / PRGT carry human-readable current operation text
        const prgt = line.match(/^PRGC:"[^"]*","[^"]*","([^"]*)"/) || line.match(/^PRGT:"[^"]*","[^"]*","([^"]*)"/);
        if (prgt) title = prgt[1];
        // CINFO:2,0,"Title" is the disc/title name
        const cinfo = line.match(/^CINFO:2,\d+,"([^"]*)"/);
        if (cinfo) title = cinfo[1];
        onProgress({ percent, message: title });
      }
    });
    let stderrTail = '';
    child.stderr.on('data', (d) => {
      log.write(d);
      stderrTail = d.toString().trim().split('\n').pop() || stderrTail;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      log.end();
      if (code === 0) resolve({ outDir });
      else reject(new Error(`makemkvcon exited with code ${code}: ${stderrTail}`));
    });
  });
}

// Raw sector image for anything that isn't a DVD-Video/Blu-ray-Video or audio
// CD - PS2/PS3/PSP/Wii/Xbox game discs, software installers, data backups.
// ddrescue instead of plain dd because game discs (especially older/worn ones)
// are far more likely to have read errors, and ddrescue retries and maps
// around bad sectors instead of just dying or silently corrupting the image.
function ripDataDisc(device, stagingDir, label, onProgress) {
  return new Promise((resolve, reject) => {
    const outDir = path.join(stagingDir, 'Games', `rip-${Date.now()}`);
    ensureDir(outDir);
    const safeLabel = (label || 'disc').replace(/[/\\?%*:|"<>]/g, '_');
    const isoPath = path.join(outDir, `${safeLabel}.iso`);
    const mapPath = path.join(outDir, `${safeLabel}.map`);
    const log = openLog(outDir, 'ddrescue');

    const child = spawn('ddrescue', ['-b', '2048', '-v', device, isoPath, mapPath]);
    let lastLine = 'Imaging disc...';
    child.stdout.on('data', (d) => {
      log.write(d);
      for (const line of d.toString().split(/\r|\n/)) {
        const m = line.match(/pct rescued:\s+([\d.]+)%/);
        if (m) {
          onProgress({ percent: Math.round(parseFloat(m[1])), message: `Imaging ${safeLabel}... ${m[1]}%` });
        } else if (line.trim()) {
          lastLine = line.trim();
        }
      }
    });
    child.stderr.on('data', (d) => {
      log.write(d);
      lastLine = d.toString().trim().split('\n').pop() || lastLine;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      log.end();
      if (code === 0) resolve({ outDir });
      else reject(new Error(`ddrescue exited with code ${code}: ${lastLine}`));
    });
  });
}

// Fake a rip for UI/plumbing testing when no physical drive is attached.
function ripSimulated(discType, onProgress) {
  return new Promise((resolve) => {
    let percent = 0;
    const iv = setInterval(() => {
      percent += 8 + Math.floor(Math.random() * 10) - 5;
      // keep monotonic-ish
      percent = Math.min(100, Math.max(percent, 0));
      onProgress({ percent, message: `Simulated ${discType} rip...` });
      if (percent >= 100) {
        clearInterval(iv);
        resolve({ outDir: '(simulated)' });
      }
    }, 400);
  });
}

module.exports = { ripAudioCD, ripVideoDisc, ripDataDisc, ripSimulated };
