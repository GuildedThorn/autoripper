const { execFile } = require('child_process');
const fs = require('fs');

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000, ...opts }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: stdout || '', stderr: stderr || '', err });
    });
  });
}

// Query the drive's hardware capabilities (does it physically support reading Blu-ray?)
// via udev properties. These are static per-drive, not per-disc.
async function getDriveCapabilities(device) {
  const { code, stdout } = await run('udevadm', ['info', '--query=property', `--name=${device}`]);
  if (code !== 0) {
    return { device, supportsBD: false, supportsDVD: false, supportsCD: false, model: 'unknown', ok: false };
  }
  const props = {};
  for (const line of stdout.split('\n')) {
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    props[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return {
    device,
    supportsBD: props['ID_CDROM_BD'] === '1',
    supportsDVD: props['ID_CDROM_DVD'] === '1',
    supportsCD: props['ID_CDROM_CD'] === '1' || props['ID_CDROM'] === '1',
    model: [props['ID_VENDOR'], props['ID_MODEL']].filter(Boolean).join(' ') || 'unknown drive',
    ok: true,
  };
}

// Is there a disc physically in the tray right now? Works for any disc type
// (audio CD has no filesystem, so blkid alone can't be used for presence).
async function hasDisc(device) {
  const { code } = await run('blockdev', ['--getsize64', device]);
  return code === 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readUdevProps(device) {
  const { stdout } = await run('udevadm', ['info', '--query=property', `--name=${device}`]);
  const props = {};
  for (const line of stdout.split('\n')) {
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    props[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return props;
}

// Once a disc is confirmed present, figure out what kind it is.
// Note: blockdev (used by hasDisc) reports media presence as soon as the kernel
// can read capacity, but udev's cdrom_id probe - which sets ID_CDROM_MEDIA_DVD/BD
// and ID_FS_* - runs asynchronously on the uevent and can lag behind that by a
// couple seconds, especially on a freshly-spun-up drive. Retry instead of trusting
// the first read.
async function identifyDisc(device) {
  // Audio CD check: cdparanoia can read the TOC of an audio disc but not a data disc.
  // Real -Q output looks like:
  //   Table of contents (audio tracks only):
  //   track        length               begin        copy pre ch
  //   ===========================================================
  //     1.    11203 [02:29.28]        0 [00:00.00]    no   no  2
  // i.e. numbered track rows, not the literal string "track <digit>".
  const cdpara = await run('cdparanoia', ['-Q', '-d', device], { timeout: 20000 });
  const combined = cdpara.stderr + cdpara.stdout;
  const trackRows = combined.match(/^\s*\d+\.\s+\d+\s+\[\d+:\d+\.\d+\]/gm) || [];
  if (cdpara.code === 0 && trackRows.length > 0) {
    return { type: 'audio-cd', trackCount: trackRows.length };
  }

  const ATTEMPTS = 6;
  for (let i = 0; i < ATTEMPTS; i++) {
    const props = await readUdevProps(device);
    const label = props['ID_FS_LABEL'] || props['ID_FS_VOLUME_ID'];
    if (props['ID_CDROM_MEDIA_BD'] === '1') return classifyOpticalContent(device, 'bluray', label);
    if (props['ID_CDROM_MEDIA_DVD'] === '1') return classifyOpticalContent(device, 'dvd', label);
    if (props['ID_CDROM_MEDIA_CD'] === '1' || props['ID_CDROM_MEDIA_TRACK_COUNT_DATA'] === '1') {
      return classifyOpticalContent(device, 'cd', label);
    }
    // udev hasn't finished classifying yet (ID_CDROM_MEDIA may be unset or
    // still generic) - wait for the cdrom_id probe to catch up and retry.
    if (i < ATTEMPTS - 1) await sleep(1500);
  }

  // Last resort: ask MakeMKV directly, since it identifies discs independently
  // of udev's classification and is authoritative for anything MakeMKV can rip.
  const mk = await run('makemkvcon', ['-r', 'info', `dev:${device}`], { timeout: 30000 });
  if (mk.code === 0 && /^(CINFO|TINFO|DRV):/m.test(mk.stdout)) {
    const nameMatch = mk.stdout.match(/^CINFO:2,\d+,"([^"]*)"/m);
    return { type: 'video-unclassified', label: nameMatch ? nameMatch[1] : null };
  }

  return { type: 'unknown' };
}

// A DVD-ROM/BD-ROM media flag from udev just means "this is that physical disc
// format" - it says nothing about the content. PS2/PS3/PSP/Wii/Xbox game discs,
// software install discs, and data backups all set ID_CDROM_MEDIA_DVD too. Mount
// briefly and check for the folder structure MakeMKV actually knows how to rip
// (VIDEO_TS for DVD-Video, BDMV for Blu-ray); anything else is a generic data
// disc that needs a raw sector image instead, not a MakeMKV rip.
async function classifyOpticalContent(device, mediaType, label) {
  if (mediaType === 'cd') return { type: 'data-disc', label }; // no video CD support needed here

  // Our own mount attempt can race the desktop session's automount daemon -
  // whichever loses gets AlreadyMounted/nothing back. Retry a few times
  // before falling back to trusting the raw media flag, rather than
  // mis-routing a game disc to MakeMKV off one unlucky race.
  let existing = null;
  let mountPoint = null;
  for (let i = 0; i < 4 && !mountPoint; i++) {
    existing = getExistingMountPoint(device);
    mountPoint = existing || (await mountReadOnly(device));
    if (!mountPoint) await sleep(1000);
  }
  if (!mountPoint) return { type: mediaType, label }; // couldn't verify - fall back to trusting the media flag

  try {
    const entries = fs.readdirSync(mountPoint);
    const upper = entries.map((e) => e.toUpperCase());
    const looksLikeVideo = mediaType === 'bluray' ? upper.includes('BDMV') : upper.includes('VIDEO_TS');
    return looksLikeVideo ? { type: mediaType, label } : { type: 'data-disc', label };
  } catch (e) {
    return { type: mediaType, label };
  } finally {
    // only unmount what we mounted ourselves - a desktop session's automount
    // (or the user) may have already mounted it, and unmounting out from under
    // them would be surprising/rude.
    if (!existing) await unmount(device);
  }
}

// The disc may already be auto-mounted by the desktop session before we get
// to it - in that case a fresh `udisksctl mount` just fails with
// AlreadyMounted, so check /proc/mounts first and reuse that mount point.
function getExistingMountPoint(device) {
  try {
    const mounts = fs.readFileSync('/proc/mounts', 'utf-8');
    for (const line of mounts.split('\n')) {
      const [dev, mountPoint] = line.split(' ');
      if (dev === device) return mountPoint.replace(/\\040/g, ' ');
    }
  } catch (e) { /* fall through */ }
  return null;
}

async function mountReadOnly(device) {
  const { code, stdout } = await run('udisksctl', ['mount', '-b', device], { timeout: 20000 });
  if (code !== 0) return null;
  const m = stdout.match(/at (.+)$/);
  return m ? m[1].trim() : null;
}

async function unmount(device) {
  await run('udisksctl', ['unmount', '-b', device], { timeout: 20000 });
}

async function ejectDisc(device) {
  await run('eject', [device]);
}

module.exports = { getDriveCapabilities, hasDisc, identifyDisc, ejectDisc, run };
