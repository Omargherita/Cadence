#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${CADENCE_DATA_DIR:?CADENCE_DATA_DIR must point to the isolated v2 runtime}"
[[ "${CADENCE_DATA_DIR}" = /* && "${CADENCE_DATA_DIR}" != *'~'* ]] || { echo 'Absolute CADENCE_DATA_DIR required' >&2; exit 1; }
DB_FILE="${CADENCE_DATA_DIR}/db/app.db"
BACKUP_DIR="${CADENCE_DATA_DIR}/backups"
[[ -f "${DB_FILE}" ]] || { echo "No v2 database at ${DB_FILE}"; exit 0; }
mkdir -p "${BACKUP_DIR}"
exec 9>"${BACKUP_DIR}/.backup.lock"
flock -w 60 9
STAGING_FILE="$(mktemp "${BACKUP_DIR}/.backup-XXXXXXXX.db")"
trap 'rm -f "${STAGING_FILE}"' EXIT
sqlite3 "${DB_FILE}" ".backup '${STAGING_FILE//\'/\'\'}'"
[[ "$(sqlite3 "${STAGING_FILE}" 'PRAGMA integrity_check;')" = ok ]]
mv "${STAGING_FILE}" "${BACKUP_DIR}/cadence-$(date -u +%Y%m%dT%H%M%S)-$(basename "${STAGING_FILE}").db"
if [[ -d "${CADENCE_DATA_DIR}/media" ]]; then
 mkdir -p "${BACKUP_DIR}/media"
 cp -a "${CADENCE_DATA_DIR}/media/." "${BACKUP_DIR}/media/"
fi
