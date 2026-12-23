# autoripper

Drop a disc in a drive, walk away. autoripper watches your optical drives,
identifies whatever you insert, rips it with the right tool, verifies the
output, and ejects. Progress is streamed to a web UI in real time.

No npm dependencies — plain Node.js on the built-in `http` module.

## What it does

| Disc | Detection | Tool | Output |
|---|---|---|---|
| Audio CD | `cdparanoia -Q` TOC | `abcde` | FLAC per track, MusicBrainz tagging |
| DVD-Video / Blu-ray | udev media flags + `VIDEO_TS`/`BDMV` check | `makemkvcon` (MakeMKV) | MKV |
| Data / game disc (PS2/PS3/PSP/Wii/Xbox, installers, backups) | mounted + folder check | `ddrescue` | ISO + rescue map |

Rips land in `<stagingDir>/<CD|DVD|Bluray|Games>/rip-<timestamp>/`, each
with a full `rip.log` of the tool's raw output.

Guarantees worth knowing about:

- **Exit code 0 is not trust.** A rip is only marked done if the output
  directory actually contains ≥1 MB of data. Empty rips keep the disc in the
  drive instead of ejecting it, so nothing is lost silently.
- **Game discs get `ddrescue`, not `dd`** — worn discs are common and
  ddrescue retries and maps around bad sectors.
- **Hot-plug friendly.** Drives that aren't present at startup are retried
  by the poll loop; no restart needed when you plug one in.
- **Automount race handling.** If the desktop already mounted the disc,
  autoripper reuses that mount and doesn't unmount it out from under you.

## Requirements

- Node.js (any recent version, zero dependencies)
- External tools, installed per your distro:
  - `abcde` + `cdparanoia` + `flac` (audio CD)
  - `makemkvcon` from MakeMKV (DVD/Blu-ray video)
  - `ddrescue` (data/game discs)
  - `udevadm`, `blockdev`, `udisksctl`, `eject` (system tools, usually present)
- The user running the server needs read access to the drive devices and
  permission to run `eject`/`udisksctl`.

## Run

```sh
node server.js
# autoripper listening on http://localhost:7878
```

Open `http://localhost:7878` for the live status board.

## Configuration

`config.json`:

```json
{
  "port": 7878,
  "pollIntervalMs": 3000,
  "stagingDir": "/home/thorn/media-staging",
  "drives": [
    { "device": "/dev/sr0", "label": "Drive 1" }
  ],
  "audio": { "outputFormat": "flac" },
  "video": { "minTitleLengthSeconds": 300, "ripAllTitles": false },
  "simulate": false
}
```

Add more drives by adding entries to `drives` — one entry per device path.

## Simulate mode

No physical drive? Test the whole UI/plumbing with fake discs:

```sh
AUTORIPPER_SIMULATE=1 node server.js   # or set "simulate": true in config.json
```

Then trigger fake inserts/ejects:

```sh
curl -X POST 'http://localhost:7878/api/simulate/insert?device=/dev/sr0'
curl -X POST 'http://localhost:7878/api/simulate/eject?device=/dev/sr0'
```

## How it works

1. `server.js` polls each configured drive (`blockdev --getsize64`) every
   `pollIntervalMs`.
2. New disc → `lib/drive.js` identifies it: audio TOC via `cdparanoia`,
   media format via udev, then verifies actual content by briefly mounting
   and looking for `VIDEO_TS`/`BDMV` (so a PS2 disc is a data disc, not a
   "DVD video"). MakeMKV is the last-resort identifier for anything udev
   misclassifies.
3. `lib/ripper.js` runs the matching ripper, streaming progress to the web
   UI over SSE (`/events`), and logs everything to `rip.log`.
4. Output verified → disc ejected → UI goes idle after a grace period.

State per drive: `idle | identifying | ripping | done | error`. An active rip
is never interrupted by the poll loop.

## Layout

```
server.js        HTTP server, SSE, drive monitor loop
lib/drive.js     capability query, disc presence, disc identification
lib/ripper.js    abcde / makemkvcon / ddrescue wrappers + simulated rip
public/index.html  live status board
config.json      drives, staging dir, port, simulate
```