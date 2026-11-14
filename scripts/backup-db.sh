#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${CADENCE_DATA_DIR:?CADENCE_DATA_DIR must point to the isolated v2 runtime}"
[[ "${CADENCE_DATA_DIR}" = /* && "${CADENCE_DATA_DIR}" != *'~'* ]] || { echo 'Absolute CADENCE_DATA_DIR required' >&2; exit 1; }
DB_FILE="${CADENCE_DATA_DIR}/db/app.db"
BACKUP_DIR="${CADENCE_BACKUP_DIR-${CADENCE_DATA_DIR}/backups}"
[[ "${BACKUP_DIR}" = /* && "${BACKUP_DIR}" != *'~'* ]] || { echo 'Absolute, non-empty CADENCE_BACKUP_DIR required (no ~)' >&2; exit 1; }
MEDIA_DIR="${CADENCE_DATA_DIR}/media"
mkdir -p "${BACKUP_DIR}"
# This lock serializes backups only; the live server retains its runtime lock.
exec 9>"${BACKUP_DIR}/.backup.lock"
flock -w 60 9
[[ ! -L "${MEDIA_DIR}" ]] || { echo 'Unsafe media directory: symlink' >&2; exit 1; }
if [[ ! -f "${DB_FILE}" ]]; then
  for subtree in sheets takes sheet-previews; do
    if [[ -e "${MEDIA_DIR}/${subtree}" || -L "${MEDIA_DIR}/${subtree}" ]]; then
      durable="$(find "${MEDIA_DIR}/${subtree}" -name '.staging-*' -prune -o \( -type f -o -type l \) -print -quit)"
      [[ -z "${durable}" ]] || { echo "Missing database ${DB_FILE} while durable media exists: ${durable}" >&2; exit 1; }
    fi
  done
  echo "No v2 database or durable media at ${CADENCE_DATA_DIR}; nothing to back up"
  exit 0
fi
STAGING_DIR=''
trap '[[ -z "${STAGING_DIR}" ]] || rm -rf -- "${STAGING_DIR}"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
manifest_sql="SELECT relative_path FROM media_assets WHERE state='ready' UNION SELECT relative_path FROM piece_preview_pages WHERE state='ready'"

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

for attempt in 1 2 3; do
  STAGING_DIR="$(mktemp -d "${BACKUP_DIR}/.staging-cadence-XXXXXXXX")"
  mkdir "${STAGING_DIR}/media"
  escaped="${STAGING_DIR//\'/\'\'}"
  # VACUUM INTO reads a consistent online snapshot, including committed WAL data.
  sqlite3 -batch -bail "${DB_FILE}" "PRAGMA busy_timeout = 5000; VACUUM INTO '${escaped}/app.db';" >/dev/null
  integrity="$(sqlite3 -batch -bail "${STAGING_DIR}/app.db" 'PRAGMA integrity_check;')"
  [[ "${integrity}" = ok ]] || { echo 'Backup integrity_check failed' >&2; exit 1; }
  foreign_keys="$(sqlite3 -batch -bail "${STAGING_DIR}/app.db" 'PRAGMA foreign_key_check;')"
  [[ -z "${foreign_keys}" ]] || { echo 'Backup foreign_key_check failed' >&2; exit 1; }
  # Line-delimited manifests cannot represent these characters safely.
  [[ "$(sqlite3 -batch -bail "${STAGING_DIR}/app.db" "SELECT count(*) FROM (${manifest_sql}) WHERE instr(relative_path,char(10)) OR instr(relative_path,char(13)) OR instr(relative_path,char(0));")" = 0 ]] || { echo 'Unsafe control character in referenced media path' >&2; exit 1; }
  sqlite3 -batch -bail "${STAGING_DIR}/app.db" "${manifest_sql};" > "${STAGING_DIR}/.manifest"
  complete=true
  while IFS= read -r rel; do
    validate_path "${rel}" || { echo "Unsafe referenced media: ${rel}" >&2; exit 1; }
    source="${MEDIA_DIR}/${rel}"
    target="${STAGING_DIR}/media/${rel}"
    mkdir -p -- "$(dirname "${target}")"
    if [[ ! -f "${source}" ]] || ! cp -p -- "${source}" "${target}"; then
      echo "Referenced ready media missing or unavailable (attempt ${attempt}): ${rel}" >&2
      complete=false
      break
    fi
    validate_path "${rel}" || exit 1
    [[ -f "${target}" && ! -L "${target}" ]] || { complete=false; break; }
  done < "${STAGING_DIR}/.manifest"
  if [[ "${complete}" = true ]]; then
    # Recheck the entire snapshot manifest before publication.
    while IFS= read -r rel; do
      [[ -f "${STAGING_DIR}/media/${rel}" && ! -L "${STAGING_DIR}/media/${rel}" ]] || { echo "Incomplete staged media: ${rel}" >&2; exit 1; }
    done < "${STAGING_DIR}/.manifest"
    rm -- "${STAGING_DIR}/.manifest"
    suffix="${STAGING_DIR##*.staging-cadence-}"
    bundle="${BACKUP_DIR}/cadence-$(date -u +%Y%m%dT%H%M%SZ)-${suffix}"
    # Flush the completed bundle before its same-filesystem atomic publication.
    sync -f "${STAGING_DIR}"
    mv -T -- "${STAGING_DIR}" "${bundle}"
    STAGING_DIR=''
    sync -f "${BACKUP_DIR}"
    echo "Published backup bundle: ${bundle}"
    exit 0
  fi
  rm -rf -- "${STAGING_DIR}"
  STAGING_DIR=''
  if [[ "${attempt}" -lt 3 ]]; then sleep 0.2; fi
done
echo 'Backup failed after 3 attempts: referenced ready media unavailable; no bundle published' >&2
exit 1
