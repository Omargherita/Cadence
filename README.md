# Cadence v2

A seven-day Kanban planner and piano practice workspace. React/Vite serves the planner, repertoire, PDF/MusicXML/image scores, improvement points, MIDI/MP3 takes, teacher consultations, and weekly report inbox. Fastify owns SQLite transactions, task history, report leases, media recovery, analysis, and provider adapters.

Requires Node 26+, Python with `analyzer/requirements.txt`, Poppler (`pdfinfo`, `pdftoppm`), and FFmpeg/libsndfile. The existing isolated Python environment is `/home/omar/.local/share/cadence/v2/analyzer-venv`.

```bash
npm ci
npm run typecheck
npm run build                 # clean dist/ and client/dist/, then build server + client
npm test
npm run desktop:package       # assemble release/linux-unpacked/cadence for desktop and E2E checks
npm run test:e2e              # run packaged Electron desktop E2E checks under Xvfb
npx playwright install chromium
npm run test:e2e:web-sw       # run Chromium service-worker retirement check
CADENCE_DATA_DIR=/tmp/cadence-v2-stage CADENCE_PYTHON_BIN=/home/omar/.local/share/cadence/v2/analyzer-venv/bin/python CADENCE_PORT=15007 npm start
```

`CADENCE_DATA_DIR` defaults to `~/.local/share/cadence/v2`; `CADENCE_PYTHON_BIN` defaults to its `analyzer-venv/bin/python`. Environment paths must be absolute. See `.env.example`. For frontend development, run `npm run dev` and `npm run dev -w client` separately; Vite proxies API requests to port 5006. The server's `npm run dev` sets `NODE_ENV=development`, which trusts the Vite dev proxy hosts `localhost:5173`, `127.0.0.1:5173`, and `[::1]:5173` by default. Override these defaults with the comma-separated `CADENCE_ALLOWED_HOSTS`; an explicitly empty value disables them. Production, test, and unset `NODE_ENV` receive no additional allowed hosts by default. Mutations still require a matching Origin when one is supplied.

All writes require `/api/v2/` and `X-Cadence-Client-Version: 2`. Week boundaries use Saturday 00:00 Asia/Amman. Future plans freeze at that boundary; day-of progress, additions, cancellation, and reopening remain available. Reports reconstruct history from task events, renew leases every 30 seconds, and fence stale workers by claim token. The report drawer combines provider guidance with attribution and server-computed completed/missed/expected lists.

Pieces require a PDF, MusicXML/MXL, or score image. MIDI Type 2 is rejected with 422 before allocation. Take numbers never recycle. Comparisons require eligible same-format baselines; cross-format context is marked `cross_format_limited` and establishes a new format baseline without applying point mutations. Score coverage and server-owned evidence gates constrain take/teacher feedback. Verified citation claims come only from `server/data/piano-references.json`; other references remain research leads.

Codex login readiness is detected with `codex login status`, Antigravity (`agy`) through available models, and OpenCode through credentials or available model IDs (including built-in free models). OpenCode resolves from `CADENCE_OPENCODE_BIN`, then `~/.opencode/bin/opencode`, then PATH. `CADENCE_CONFIGURED_PROVIDERS` is an optional explicit override (including an empty value to disable all). Capability probes still apply. Visual teacher inspection requires Codex. Provider processes run in isolated directories with process-group timeout termination.

```bash
# Optional real provider integration; uses existing credentials.
CADENCE_RUN_CLI_INTEGRATION=1 npx vitest run tests/providers.test.ts
```

The replacement `/sw.js` retires legacy workers, purges Cache Storage, unregisters itself, and reloads open tabs. HTML is no-store. Legacy `CadenceLocalDb` queues are inspected read-only and exportable, including attached files; dismissing the banner never deletes or replays records.

Automated acceptance checks use temporary SQLite/media roots. Desktop E2E checks launch the packaged Electron app (`release/linux-unpacked/cadence`) with isolated temporary directories and deterministic provider shims, while `npm run test:e2e:web-sw` verifies legacy service-worker retirement in Chromium; the opt-in CLI test retains real integration capability. PDF/OSMD browser dependencies are loaded on demand. Startup adopts published previews before moving unreferenced media into `media/.orphans/<timestamp>/<relative_path>` for recovery; repeat startups leave quarantine intact. Startup refuses to create a missing database or reconcile an empty media database when durable media exists. Restore the matching `db/app.db` from backup or correct `CADENCE_DATA_DIR` before restarting.

The v2 layout is `client/` (React), `server/` (Fastify), `shared/` (schemas), `analyzer/` (DSP), and `scripts/` (operations). Production runs from `dist/server/index.js` and `client/dist/`; runtime data stays outside the repository.

## Linux desktop installation

The desktop build needs the Node version above and the repository's pinned Electron dependencies. Runtime host tools must be executable at `/usr/bin/pdfinfo` and `/usr/bin/pdftoppm` (Poppler), `/usr/bin/ffmpeg` and `/usr/bin/ffprobe` (FFmpeg), `/usr/bin/sqlite3`, and `/usr/bin/flock` (util-linux). Python must have the analyzer dependencies from `analyzer/requirements.txt`, including libsndfile support. The installer checks the resolved Python executable; it does not create a virtual environment or install Python packages.

```bash
npm run desktop:build          # compile client/server/Electron and stage native module
npm run desktop:package        # also builds; assembles release/linux-unpacked/cadence
scripts/install-desktop.sh --no-activate
```

The installer defaults to `--no-activate`. It cleanly replaces `~/.local/opt/cadence`, stamps an absolute quoted executable path into `${XDG_DATA_HOME:-$HOME/.local/share}/applications/cadence.desktop`, and installs the SVG and 256px PNG under that data directory's `icons/hicolor/`. Desktop validation and desktop database/icon cache updates run when their tools are installed. This mode installs files; it does not call systemd, check service cutover, or launch Cadence. For an isolated installation, set **all** user directories before invoking it:

```bash
scratch=$(mktemp -d)
HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/config" \
  XDG_DATA_HOME="$scratch/share" XDG_CACHE_HOME="$scratch/cache" \
  CADENCE_DATA_DIR="$scratch/runtime" \
  CADENCE_PYTHON_BIN=/absolute/path/to/analyzer-venv/bin/python \
  scripts/install-desktop.sh --no-activate
rm -rf -- "$scratch"
```

`INSTALL_DIR` may override the executable destination within `$HOME/.local/opt/`; it must not overlap configuration, runtime data, the XDG data directory, or the checkout. User-directory symlinks cannot redirect desktop/icon files outside the selected XDG data root. `--no-activate` uses the actual `HOME` and XDG paths supplied: without isolation it installs into your real user directories.

The installer reads `${XDG_CONFIG_HOME:-$HOME/.config}/cadence/v2.env` as data, using the desktop runtime's quoted-value/backslash syntax, without executing shell code. Inherited `CADENCE_DATA_DIR` and `CADENCE_PYTHON_BIN` take precedence over file values. Both paths must be absolute; the installer expands a leading `~/` against the chosen `HOME` before checking them. Use absolute paths in `v2.env` for the desktop runtime and backup jobs as well: neither expands `~`. The default data directory remains `~/.local/share/cadence/v2`, and Python defaults to its `analyzer-venv/bin/python`. Installation preserves `v2.env`, the data directory, and `cadence-backup.timer`; it neither migrates data nor rewrites service units.

For the later **Batch 15 live cutover only**, `scripts/install-desktop.sh --activate` installs the same files, then explicitly stops and disables `cadence.service`. It leaves `cadence-backup.timer` running. Launch Cadence from the application menu after cutover. Do not launch the desktop against the live data while the server service is running; they share the runtime lock. To roll back to the existing v2 server, fully quit Cadence first, then run:

```bash
systemctl --user enable --now cadence.service
systemctl --user status cadence.service cadence-backup.timer
```

The existing service unit, `v2.env`, data, and backups remain available for this rollback. Keep the checkout and its server build at the paths used by `deploy/systemd/cadence.service`.

Install the units from `deploy/systemd/` into `~/.config/systemd/user/`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now cadence.service cadence-backup.timer`. The service listens on port 5006 and sets explicit OpenCode and Python paths; optional overrides live in `~/.config/cadence/v2.env`.

Back up manually with `CADENCE_DATA_DIR=/home/omar/.local/share/cadence/v2 scripts/backup-db.sh`. The `cadence-backup.service` runs `scripts/backup-db.sh` directly and loads optional environment overrides from `~/.config/cadence/v2.env`, matching `cadence.service`. The daily `cadence-backup.timer` has `Persistent=true`, so a missed daily backup runs upon system boot when the user timer activates. Backups run online with zero downtime while `cadence.service` retains its runtime lock: SQLite WAL mode and `VACUUM INTO` (with a busy timeout) produce a self-contained snapshot without stopping or restarting `cadence.service`. Concurrent backups serialize on `.backup.lock`. Each atomically published `cadence-<UTC timestamp>-<unique suffix>/` bundle contains `app.db` and a `media/` directory with exactly the durable files referenced as ready in that snapshot. Unreferenced files, `.staging-*`, and `.orphans` are excluded. Publication requires SQLite `integrity_check`, `foreign_key_check`, and verification that every referenced media file exists; concurrent media deletion triggers up to three snapshot/copy attempts before failing without publishing an incomplete bundle. The default destination is `~/.local/share/cadence/v2/backups/`; set `CADENCE_BACKUP_DIR` to override it. Both data and backup paths must be absolute and contain no `~`. A missing database is a no-op only when no durable media exists; otherwise the script reports an error.

Restore offline with `CADENCE_DATA_DIR=/home/omar/.local/share/cadence/v2 scripts/restore-db.sh <bundle_dir>`. Stop `cadence.service` first (`systemctl --user stop cadence.service`); restore takes the same exclusive `.runtime.lock` and refuses immediately while the server owns it. The bundle must be a real directory containing `app.db` and `media/`. Restore verifies SQLite integrity, foreign keys, safe referenced ready media paths, and all referenced files before changing live data, then verifies a staged copy. Existing `db/` (including `app.db-wal` and `app.db-shm`) and `media/` move together into `restore-archives/pre-restore-<UTC timestamp>-<unique suffix>/` before replacement, with rollback if the swap fails. The restored database has no stale `-wal`/`-shm` sidecars. The script flushes the restored state and prints the bundle, target, and archive paths; it also supports an empty data directory. Restart with `systemctl --user start cadence.service` after a successful restore.

Before the first swap rename, restore writes and flushes `.restore-in-progress`, recording the bundle, staging, and archive paths. Both `restore-db.sh` and Cadence startup refuse to proceed while this guard exists, including when an interrupted restore left `db/app.db` present but `media/` absent. During the swap, `INT`, `TERM`, and `HUP` are deferred and cause rollback before commit; rollback uses directory presence to recover moves completed at a signal boundary. The guard is removed and flushed only after the full swap commits or rollback completes successfully. If rollback fails, the guard, `.restore-staging-*`, and archive are retained for manual recovery. After an uncatchable interruption or failed rollback, recover a consistent database and media pair using those recorded paths before removing the guard and restarting or retrying restore.

V1 is preserved at `~/.local/share/cadence/archive-v1/`: `legacy-release/` contains its executable and analyzer environment, `data/` contains the final database/media snapshot, and `systemd/cadence-v1-rollback.service` uses archive paths only. To roll back:

```bash
systemctl --user stop cadence.service cadence-backup.timer
cp ~/.local/share/cadence/archive-v1/systemd/cadence-v1-rollback.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user start cadence-v1-rollback.service
```

V1 then serves port 5006 using its archived data; v2 data remains isolated. To return to v2, stop `cadence-v1-rollback.service` and start `cadence.service cadence-backup.timer`.
