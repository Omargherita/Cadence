# Cadence v2

A seven-day Kanban planner and piano practice workspace. React/Vite serves the planner, repertoire, PDF/MusicXML/image scores, improvement points, MIDI/MP3 takes, teacher consultations, and weekly report inbox. Fastify owns SQL Server transactions (`mssql`/`tedious`), task history, report leases, media recovery, analysis, and provider adapters.

Requires Node 26+ (with built-in `node:sqlite` for offline cutover import), SQL Server 2022, Python with `analyzer/requirements.txt`, Poppler (`pdfinfo`, `pdftoppm`), and FFmpeg/libsndfile. The existing isolated Python environment is `/home/omar/.local/share/cadence/v2/analyzer-venv`.

```bash
npm ci
npm run typecheck
npm run build                 # clean dist/ and client/dist/, then build server + client
# Live SQL Server tests require CADENCE_DB_* and CADENCE_TEST_DB_ADMIN_* in the environment:
set -a && . ~/.config/cadence/mssql-test.env && set +a
npm test
npm run desktop:package       # assemble release/linux-unpacked/cadence for desktop and E2E checks
npm run test:e2e              # run packaged Electron desktop E2E checks under Xvfb
npx playwright install chromium
npm run test:e2e:web-sw       # run Chromium service-worker retirement check
CADENCE_DATA_DIR=/tmp/cadence-v2-stage CADENCE_PYTHON_BIN=/home/omar/.local/share/cadence/v2/analyzer-venv/bin/python CADENCE_PORT=15007 npm start
```

`CADENCE_DATA_DIR` defaults to `~/.local/share/cadence/v2`; `CADENCE_PYTHON_BIN` defaults to its `analyzer-venv/bin/python`. Environment paths must be absolute. See `.env.example`. For frontend development, run `npm run dev` and `npm run dev -w client` separately; Vite proxies API requests to port 5006. The server's `npm run dev` sets `NODE_ENV=development`, which trusts the Vite dev proxy hosts `localhost:5173`, `127.0.0.1:5173`, and `[::1]:5173` by default. Override these defaults with the comma-separated `CADENCE_ALLOWED_HOSTS`; an explicitly empty value disables them. Production, test, and unset `NODE_ENV` receive no additional allowed hosts by default. Mutations still require a matching Origin when one is supplied.

## SQL Server setup, TLS, and provisioning

Cadence stores all structured state in SQL Server 2022 via `mssql` and `tedious`, with a pinned `sp_getapplock` connection (`cadence_runtime_owner`) paired with the local `.runtime.lock` file lock.

Connection settings (`CADENCE_DB_*`):

| Variable | Default | Notes |
| --- | --- | --- |
| `CADENCE_DB_SERVER` | `127.0.0.1` | Non-empty host or instance address |
| `CADENCE_DB_PORT` | `1433` | Integer `1..65535` |
| `CADENCE_DB_DATABASE` | `cadence` | Target application database |
| `CADENCE_DB_USER` | `cadence` | SQL login/user |
| `CADENCE_DB_PASSWORD` | `""` | Required non-empty at DB open; set in `~/.config/cadence/v2.env` (`chmod 600`) |
| `CADENCE_DB_ENCRYPT` | `true` | `"true"` or `"false"`; TLS is enabled by default |
| `CADENCE_DB_TRUST_SERVER_CERTIFICATE` | `false` | `"true"` or `"false"`; strict certificate verification by default |
| `CADENCE_DB_CONNECTION_TIMEOUT_MS` | `15000` | Positive integer (ms) |
| `CADENCE_DB_REQUEST_TIMEOUT_MS` | `30000` | Positive integer (ms) |

**TLS and local-dev override:** Secure TLS defaults (`CADENCE_DB_ENCRYPT=true`, `CADENCE_DB_TRUST_SERVER_CERTIFICATE=false`) require a trusted server certificate. For local development against a SQL Server instance using a self-signed certificate, set `CADENCE_DB_TRUST_SERVER_CERTIFICATE=true` in `~/.config/cadence/v2.env` (or your test env file); keep `false` when connecting to a server with a trusted CA certificate.

**Application vs. test provisioning:**

- **Application runtime (least privilege):** Provision a dedicated database (default `cadence`) and a dedicated non-admin SQL login/user (default `cadence`) that holds `db_owner` **only** on that database (no `sysadmin`, `dbcreator`, or `master` privileges). Put `CADENCE_DB_PASSWORD` and any overrides in `~/.config/cadence/v2.env` (`chmod 600`).
- **Automated tests (`tests/db-provision.ts`):** Vitest and desktop Playwright E2E suites provision isolated per-test `cadence_test_*` databases and drop them on cleanup. Set `CADENCE_TEST_DB_ADMIN_USER` and `CADENCE_TEST_DB_ADMIN_PASSWORD` (e.g. in `~/.config/cadence/mssql-test.env` with `chmod 600`) for an account permitted to `CREATE DATABASE`, `DROP DATABASE`, and map `CADENCE_DB_USER` as `db_owner` on `cadence_test_*`, alongside the `CADENCE_DB_*` application user settings.

All writes require `/api/v2/` and `X-Cadence-Client-Version: 2`. Week boundaries use Saturday 00:00 Asia/Amman. Future plans freeze at that boundary; day-of progress, additions, cancellation, and reopening remain available. Reports reconstruct history from task events, renew leases every 30 seconds, and fence stale workers by claim token. The report drawer combines provider guidance with attribution and server-computed completed/missed/expected lists.

Pieces require a PDF, MusicXML/MXL, or score image. MIDI Type 2 is rejected with 422 before allocation. Take numbers never recycle. Comparisons require eligible same-format baselines; cross-format context is marked `cross_format_limited` and establishes a new format baseline without applying point mutations. Score coverage and server-owned evidence gates constrain take/teacher feedback. Verified citation claims come only from `server/data/piano-references.json`; other references remain research leads.

Codex login readiness is detected with `codex login status`, Antigravity (`agy`) through available models, and OpenCode through credentials or available model IDs (including built-in free models). OpenCode resolves from `CADENCE_OPENCODE_BIN`, then `~/.opencode/bin/opencode`, then PATH. `CADENCE_CONFIGURED_PROVIDERS` is an optional explicit override (including an empty value to disable all). Capability probes still apply. Visual teacher inspection requires Codex. Provider processes run in isolated directories with process-group timeout termination.

```bash
# Optional real provider integration; uses existing credentials.
CADENCE_RUN_CLI_INTEGRATION=1 npx vitest run tests/providers.test.ts
```

The replacement `/sw.js` retires legacy workers, purges Cache Storage, unregisters itself, and reloads open tabs. HTML is no-store. Legacy `CadenceLocalDb` queues are inspected read-only and exportable, including attached files; dismissing the banner never deletes or replays records.

Automated acceptance checks use isolated `cadence_test_*` SQL Server databases and temporary media roots. Desktop E2E checks launch the packaged Electron app (`release/linux-unpacked/cadence`) with isolated temporary directories, isolated `cadence_test_*` databases, and deterministic provider shims, while `npm run test:e2e:web-sw` verifies legacy service-worker retirement in Chromium; the opt-in CLI test retains real integration capability. PDF/OSMD browser dependencies are loaded on demand. Startup adopts published previews before moving unreferenced media into `media/.orphans/<timestamp>/<relative_path>` for recovery; repeat startups leave quarantine intact. Startup refuses to proceed when the SQL Server schema is uninitialized or empty while durable media exists under `media/`. Restore the matching database snapshot from backup or correct `CADENCE_DATA_DIR` / `CADENCE_DB_*` before restarting.

The v2 layout is `client/` (React), `server/` (Fastify), `shared/` (schemas), `analyzer/` (DSP), and `scripts/` (operations). Production runs from `dist/server/index.js` and `client/dist/`; runtime data stays outside the repository.

## Offline SQLite cutover and fresh-start archive

When migrating an existing SQLite v1/v2 installation (`db/app.db`) to SQL Server:

1. Stop `cadence.service` and close the desktop app so no process holds `.runtime.lock` or modifies `media/`.
2. Provision the empty target SQL Server database and configure `~/.config/cadence/v2.env`.
3. Run the offline importer (which uses Node's built-in `node:sqlite` read-only and validates `integrity_check`, `foreign_key_check`, schema version 1 or 2, and all referenced ready `media/` files before committing into SQL Server in one transaction):

```bash
node dist/server/db/import-sqlite.js --data-dir /home/omar/.local/share/cadence/v2
# Optional override if the legacy SQLite file is elsewhere:
# node dist/server/db/import-sqlite.js --data-dir /home/omar/.local/share/cadence/v2 --sqlite-path /path/to/app.db
```

The target SQL Server database must have no active restore fence and empty application tables. Once imported (and verified with a SQL Server backup), move legacy `db/app.db*` out of `CADENCE_DATA_DIR` into an external archive if you no longer need the old file.

**Fresh-start archive procedure:** If you want a clean SQL Server database instead of importing an existing SQLite/media directory, do not delete `media/` blindly or leave durable files under `CADENCE_DATA_DIR/media/` (startup refuses to initialize an empty database when durable media exists):

1. Stop `cadence.service` and close the desktop app.
2. Archive the legacy `db/` and `media/` directories outside `CADENCE_DATA_DIR` (for example, `mkdir -p ~/.local/share/cadence/archive-sqlite && mv ~/.local/share/cadence/v2/db ~/.local/share/cadence/v2/media ~/.local/share/cadence/archive-sqlite/`).
3. Start Cadence; it initializes the empty SQL Server schema and clean `media/` subtrees while preserving the archived files for rollback or later inspection.

## Linux desktop installation

The desktop build needs the Node version above and the repository's pinned Electron dependencies. Runtime host tools must be executable at `/usr/bin/pdfinfo` and `/usr/bin/pdftoppm` (Poppler), `/usr/bin/ffmpeg` and `/usr/bin/ffprobe` (FFmpeg), and `/usr/bin/flock` (util-linux). Python must have the analyzer dependencies from `analyzer/requirements.txt`, including libsndfile support. The installer checks the resolved Python executable; it does not create a virtual environment or install Python packages.

```bash
npm run desktop:build          # compile server, client, and Electron main/preload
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

For live desktop cutover, `scripts/install-desktop.sh --activate` installs the same files, then explicitly stops and disables `cadence.service`. It leaves `cadence-backup.timer` running. Launch Cadence from the application menu after cutover. Do not launch the desktop against the live data while the server service is running; they share both `.runtime.lock` and the SQL Server `sp_getapplock`. To roll back to the v2 systemd server, fully quit Cadence first, then run:

```bash
systemctl --user enable --now cadence.service
systemctl --user status cadence.service cadence-backup.timer
```

The existing service unit, `v2.env`, data, and backups remain available for this rollback. Keep the checkout and its server build at the paths used by `deploy/systemd/cadence.service`.

Install the units from `deploy/systemd/` into `~/.config/systemd/user/`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now cadence.service cadence-backup.timer`. The service listens on port 5006 and sets explicit OpenCode and Python paths; `CADENCE_DB_PASSWORD` and optional overrides live in `~/.config/cadence/v2.env`.

## Backups, restores, and reconciliation

Back up manually with `CADENCE_DATA_DIR=/home/omar/.local/share/cadence/v2 scripts/backup-db.sh`. The `cadence-backup.service` runs `scripts/backup-db.sh` directly and loads environment overrides (including `CADENCE_DB_*`) from `~/.config/cadence/v2.env`, matching `cadence.service`. The daily `cadence-backup.timer` has `Persistent=true`, so a missed daily backup runs upon system boot when the user timer activates. Backups run online with zero downtime while `cadence.service` or the desktop app retains its runtime lock: `server/db/backup.ts export` reads a transactionally consistent snapshot into `db-snapshot.json` (`cadence-mssql-snapshot-v1`), and `backup-db.sh` copies referenced `ready` media (`sheets/`, `takes/`, `sheet-previews/`). Concurrent backups (and restores) serialize on `.backup.lock`. Each atomically published `cadence-<UTC timestamp>-<unique suffix>/` bundle contains `db-snapshot.json` and a `media/` directory with exactly the durable files referenced as ready in that snapshot; unreferenced files, `.staging-*`, and `.orphans` are excluded. Concurrent media deletion triggers up to three export/copy attempts before failing without publishing an incomplete bundle. The default destination is `~/.local/share/cadence/v2/backups/`; set `CADENCE_BACKUP_DIR` to override it. Both data and backup paths must be absolute and contain no `~`. An uninitialized database is a no-op only when no durable media exists; otherwise the script fails, and backups are refused while `.restore-in-progress` or a `dbo.restore_state.pending_generation` fence is active.

Restore offline with `CADENCE_DATA_DIR=/home/omar/.local/share/cadence/v2 scripts/restore-db.sh <bundle_dir>`. Stop `cadence.service` (or quit the desktop app) first (`systemctl --user stop cadence.service`); `restore-coordinate` acquires the exclusive `.runtime.lock`, `.backup.lock`, and SQL Server `sp_getapplock` (`cadence_runtime_owner`) and refuses immediately while a server owns them. The bundle must be a real directory containing `db-snapshot.json` and `media/`. Restore validates the JSON snapshot, safe referenced ready media paths, and all referenced files before touching live data, stages the restored `media/`, exports the prior live database to a pre-restore `db-snapshot.json`, writes `.restore-in-progress`, and records `pending_generation` in `dbo.restore_state`. Live `media/` (alongside the pre-restore `db-snapshot.json`) moves into `restore-archives/pre-restore-<UTC timestamp>-<unique suffix>/` before staged `media/` takes its place, and SQL Server tables are replaced atomically in a single transaction that advances `dbo.restore_state.generation` and clears `pending_generation`. On failure or `INT`/`TERM`/`HUP`, changes are rolled back before exiting. Restart with `systemctl --user start cadence.service` (or relaunch the desktop app) after a successful restore.

**Interrupted-restore reconciliation:** Both `restore-db.sh` and Cadence startup refuse to proceed while `.restore-in-progress` exists on disk or `dbo.restore_state.pending_generation` is non-null in SQL Server. If a restore was interrupted (for example by `SIGKILL` or power loss), run the reconciler while Cadence is stopped:

```bash
node dist/server/db/backup.js reconcile --data-dir /home/omar/.local/share/cadence/v2
```

`reconcile` inspects the `.restore-in-progress` journal alongside `dbo.restore_state` (`generation` vs. `pending_generation`):
- If the SQL Server transaction committed (`committed`), it verifies committed media, clears `pending_generation` if still set, removes staging and `.restore-in-progress`, and exits `0`.
- If the SQL Server transaction did not commit (`not_committed`), it rolls back `media/` from `restore-archives/pre-restore-*` if needed, clears `pending_generation`, removes staging and `.restore-in-progress`, and exits `0`.
- If invariants cannot be satisfied automatically (`unresolved`), it prints the reason, leaves artifacts intact for manual inspection, and exits `1`.

V1 is preserved at `~/.local/share/cadence/archive-v1/`: `legacy-release/` contains its executable and analyzer environment, `data/` contains the final database/media snapshot, and `systemd/cadence-v1-rollback.service` uses archive paths only. To roll back:

```bash
systemctl --user stop cadence.service cadence-backup.timer
cp ~/.local/share/cadence/archive-v1/systemd/cadence-v1-rollback.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user start cadence-v1-rollback.service
```

V1 then serves port 5006 using its archived data; v2 data remains isolated. To return to v2, stop `cadence-v1-rollback.service` and start `cadence.service cadence-backup.timer`.
