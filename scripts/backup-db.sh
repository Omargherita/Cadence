#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${CADENCE_DATA_DIR:?CADENCE_DATA_DIR must point to the isolated v2 runtime}"
[[ "${CADENCE_DATA_DIR}" = /* && "${CADENCE_DATA_DIR}" != *'~'* ]] || { echo 'Absolute CADENCE_DATA_DIR required' >&2; exit 1; }
[[ ! -L "${CADENCE_DATA_DIR}" ]] || { echo 'Unsafe CADENCE_DATA_DIR: symlink' >&2; exit 1; }
[[ ! -e "${CADENCE_DATA_DIR}" || -d "${CADENCE_DATA_DIR}" ]] || { echo 'CADENCE_DATA_DIR must be a directory' >&2; exit 1; }

BACKUP_DIR="${CADENCE_BACKUP_DIR-${CADENCE_DATA_DIR}/backups}"
[[ -n "${BACKUP_DIR}" && "${BACKUP_DIR}" = /* && "${BACKUP_DIR}" != *'~'* ]] || { echo 'Absolute, non-empty CADENCE_BACKUP_DIR required (no ~)' >&2; exit 1; }
[[ ! -L "${BACKUP_DIR}" ]] || { echo 'Unsafe CADENCE_BACKUP_DIR: symlink' >&2; exit 1; }
[[ ! -e "${BACKUP_DIR}" || -d "${BACKUP_DIR}" ]] || { echo 'CADENCE_BACKUP_DIR must be a directory' >&2; exit 1; }

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
run_backup_cli() {
  if [[ -f "${REPO_DIR}/dist/server/db/backup.js" ]]; then
    node "${REPO_DIR}/dist/server/db/backup.js" "$@"
  else
    "${REPO_DIR}/node_modules/.bin/tsx" "${REPO_DIR}/server/db/backup.ts" "$@"
  fi
}

mkdir -p -- "${CADENCE_DATA_DIR}" "${BACKUP_DIR}"
DATA="$(realpath -- "${CADENCE_DATA_DIR}")"
BACKUP_REAL="$(realpath -- "${BACKUP_DIR}")"
MEDIA_DIR="${DATA}/media"

[[ ! -L "${DATA}/.backup.lock" ]] || { echo 'Unsafe data backup lock: symlink' >&2; exit 1; }
[[ ! -L "${BACKUP_REAL}/.backup.lock" ]] || { echo 'Unsafe backup lock: symlink' >&2; exit 1; }

# Serialize against both restore-coordinate (${DATA}/.backup.lock) and concurrent backups.
exec 10>>"${DATA}/.backup.lock"
flock -w 60 10
if [[ "${BACKUP_REAL}" != "${DATA}" ]]; then
  exec 9>>"${BACKUP_REAL}/.backup.lock"
  flock -w 60 9
fi

[[ ! -L "${MEDIA_DIR}" ]] || { echo 'Unsafe media directory: symlink' >&2; exit 1; }
[[ ! -e "${DATA}/.restore-in-progress" && ! -L "${DATA}/.restore-in-progress" ]] || {
  echo 'Incomplete restore detected: .restore-in-progress exists; refusing backup' >&2
  exit 1
}

status_json="$(run_backup_cli status --data-dir "${DATA}")"
read -r db_state has_durable_media pending_gen < <(
  STATUS_JSON="${status_json}" node -e '
    const s = JSON.parse(process.env.STATUS_JSON);
    process.stdout.write(`${s.state} ${Boolean(s.hasDurableMedia)} ${s.pendingGeneration ?? "null"}\n`);
  '
)

if [[ "${db_state}" = "uninitialized" ]]; then
  if [[ "${has_durable_media}" = "true" ]]; then
    echo "Missing database schema while durable media exists under ${MEDIA_DIR}" >&2
    exit 1
  fi
  echo "No v2 database or durable media at ${CADENCE_DATA_DIR}; nothing to back up"
  exit 0
fi

if [[ "${pending_gen}" != "null" ]]; then
  echo "Database restore fence active (pending_generation=${pending_gen}); refusing backup" >&2
  exit 1
fi

STAGING_DIR=''
trap '[[ -z "${STAGING_DIR}" ]] || rm -rf -- "${STAGING_DIR}"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# Reject ambiguous paths and symlinks in every source component, including parents.
validate_path() {
  local rel="$1" part current="${MEDIA_DIR}"
  case "${rel}" in
    sheets/*|takes/*|sheet-previews/*) ;;
    *) echo "Unsafe referenced media path: ${rel}" >&2; return 1 ;;
  esac
  [[ "${rel}" != */ && "${rel}" != *//* && "${rel}" != *\\* ]] || return 1
  local -a parts
  IFS='/' read -r -a parts <<< "${rel}"
  [[ ! -L "${current}" ]] || return 1
  for part in "${parts[@]}"; do
    case "${part}" in
      ''|.|..|.staging-*|.orphans) echo "Unsafe referenced media path: ${rel}" >&2; return 1 ;;
    esac
    current="${current}/${part}"
    [[ ! -L "${current}" ]] || { echo "Symlink in referenced media path: ${rel}" >&2; return 1; }
  done
}

last_failure="referenced ready media unavailable"
for attempt in 1 2 3; do
  STAGING_DIR="$(mktemp -d "${BACKUP_REAL}/.staging-cadence-XXXXXXXX")"
  mkdir "${STAGING_DIR}/media"
  complete=true

  if ! run_backup_cli export "${STAGING_DIR}/db-snapshot.json" >/dev/null; then
    echo "Database snapshot export failed (attempt ${attempt})" >&2
    last_failure="database snapshot export failed"
    complete=false
  fi

  if [[ "${complete}" = true ]]; then
    manifest_rc=0
    node -e '
      const fs = require("node:fs");
      const snap = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const paths = new Set();
      for (const r of snap.tables?.media_assets ?? []) {
        if (r.state === "ready" && typeof r.relative_path === "string") paths.add(r.relative_path);
      }
      for (const r of snap.tables?.piece_preview_pages ?? []) {
        if (r.state === "ready" && typeof r.relative_path === "string") paths.add(r.relative_path);
      }
      for (const p of [...paths].sort()) {
        if (/[\x00-\x1f\x7f]/.test(p)) {
          process.stderr.write(`Unsafe control character in referenced media path: ${JSON.stringify(p)}\n`);
          process.exit(2);
        }
        process.stdout.write(p + "\n");
      }
    ' "${STAGING_DIR}/db-snapshot.json" > "${STAGING_DIR}/.manifest" || manifest_rc=$?
    if [[ "${manifest_rc}" -eq 2 ]]; then
      exit 1
    elif [[ "${manifest_rc}" -ne 0 ]]; then
      echo "Manifest extraction failed (attempt ${attempt})" >&2
      last_failure="manifest extraction failed"
      complete=false
    fi
  fi

  if [[ "${complete}" = true ]]; then
    while IFS= read -r rel; do
      validate_path "${rel}" || { echo "Unsafe referenced media: ${rel}" >&2; exit 1; }
      source="${MEDIA_DIR}/${rel}"
      target="${STAGING_DIR}/media/${rel}"
      if ! mkdir -p -- "$(dirname "${target}")" || [[ ! -f "${source}" ]] || ! cp -p -- "${source}" "${target}"; then
        echo "Referenced ready media missing or unavailable (attempt ${attempt}): ${rel}" >&2
        last_failure="referenced ready media unavailable"
        complete=false
        break
      fi
      validate_path "${rel}" || exit 1
      if [[ ! -f "${target}" || -L "${target}" ]]; then
        echo "Staged media missing or symlink after copy (attempt ${attempt}): ${rel}" >&2
        last_failure="staged media verification failed"
        complete=false
        break
      fi
    done < "${STAGING_DIR}/.manifest"
  fi

  if [[ "${complete}" = true ]]; then
    # Recheck the entire snapshot manifest before publication.
    while IFS= read -r rel; do
      if [[ ! -f "${STAGING_DIR}/media/${rel}" || -L "${STAGING_DIR}/media/${rel}" ]]; then
        echo "Incomplete staged media (attempt ${attempt}): ${rel}" >&2
        last_failure="incomplete staged media"
        complete=false
        break
      fi
    done < "${STAGING_DIR}/.manifest"
  fi

  if [[ "${complete}" = true ]]; then
    rm -- "${STAGING_DIR}/.manifest"
    suffix="${STAGING_DIR##*.staging-cadence-}"
    bundle="${BACKUP_REAL}/cadence-$(date -u +%Y%m%dT%H%M%SZ)-${suffix}"
    # Flush the completed bundle before its same-filesystem atomic publication.
    sync -f "${STAGING_DIR}"
    mv -T -- "${STAGING_DIR}" "${bundle}"
    STAGING_DIR=''
    sync -f "${BACKUP_REAL}"
    echo "Published backup bundle: ${bundle}"
    exit 0
  fi

  rm -rf -- "${STAGING_DIR}"
  STAGING_DIR=''
  if [[ "${attempt}" -lt 3 ]]; then sleep 0.2; fi
done

echo "Backup failed after 3 attempts: ${last_failure}; no bundle published" >&2
exit 1
