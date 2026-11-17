#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { echo "Restore failed: $*" >&2; exit 1; }
[[ $# = 1 ]] || fail 'Usage: scripts/restore-db.sh <bundle_dir> (exactly one argument required)'

bundle_input="$1"
# Strip trailing slash/dot components so they cannot disguise a symlink root.
while [[ "${bundle_input}" != / && ( "${bundle_input}" = */ || "${bundle_input}" = */. ) ]]; do
  bundle_input="${bundle_input%/}"
  bundle_input="${bundle_input%/.}"
done
[[ -d "${bundle_input}" && ! -L "${bundle_input}" ]] || fail 'Bundle must be an existing real directory, not a symlink'

: "${CADENCE_DATA_DIR:?CADENCE_DATA_DIR is required and must be non-empty}"
[[ "${CADENCE_DATA_DIR}" = /* && "${CADENCE_DATA_DIR}" != *'~'* ]] || fail 'Absolute CADENCE_DATA_DIR required (no ~)'
[[ ! -L "${CADENCE_DATA_DIR}" ]] || fail 'Unsafe CADENCE_DATA_DIR: symlink'
[[ ! -e "${CADENCE_DATA_DIR}" || -d "${CADENCE_DATA_DIR}" ]] || fail 'CADENCE_DATA_DIR must be a directory'

if [[ -n "${CADENCE_BACKUP_DIR+x}" ]]; then
  [[ -n "${CADENCE_BACKUP_DIR}" && "${CADENCE_BACKUP_DIR}" = /* && "${CADENCE_BACKUP_DIR}" != *'~'* ]] || fail 'Absolute, non-empty CADENCE_BACKUP_DIR required (no ~)'
  [[ ! -L "${CADENCE_BACKUP_DIR}" ]] || fail 'Unsafe CADENCE_BACKUP_DIR: symlink'
fi

mkdir -p -- "${CADENCE_DATA_DIR}"
DATA="$(realpath -- "${CADENCE_DATA_DIR}")"

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
args=(restore-coordinate "${bundle_input}" --data-dir "${DATA}")
if [[ -n "${CADENCE_BACKUP_DIR:-}" ]]; then
  args+=(--backup-dir "${CADENCE_BACKUP_DIR}")
fi

if [[ -f "${REPO_DIR}/dist/server/db/backup.js" ]]; then
  exec node "${REPO_DIR}/dist/server/db/backup.js" "${args[@]}"
else
  exec "${REPO_DIR}/node_modules/.bin/tsx" "${REPO_DIR}/server/db/backup.ts" "${args[@]}"
fi
