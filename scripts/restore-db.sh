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
BUNDLE="$(realpath -- "${bundle_input}")"
: "${CADENCE_DATA_DIR:?CADENCE_DATA_DIR is required and must be non-empty}"
[[ "${CADENCE_DATA_DIR}" = /* && "${CADENCE_DATA_DIR}" != *'~'* ]] || fail 'Absolute CADENCE_DATA_DIR required (no ~)'
mkdir -p -- "${CADENCE_DATA_DIR}"
DATA="$(realpath -- "${CADENCE_DATA_DIR}")"
# Do not truncate or unlink the inode shared with the server's flock holder.
exec 9>>"${DATA}/.runtime.lock"
flock -n 9 || fail 'Runtime lock held; stop cadence.service before restoring'
for name in db media; do
  [[ ! -L "${DATA}/${name}" ]] || fail "Unsafe live ${name}: symlink"
  [[ ! -e "${DATA}/${name}" || -d "${DATA}/${name}" ]] || fail "Live ${name} must be a directory"
done
[[ "${DATA}" != "${BUNDLE}" && "${DATA}" != "${BUNDLE}/"* && "${BUNDLE}" != "${DATA}/db" && "${BUNDLE}" != "${DATA}/db/"* && "${BUNDLE}" != "${DATA}/media" && "${BUNDLE}" != "${DATA}/media/"* ]] || fail 'Bundle overlaps live runtime directories'
[[ -f "${BUNDLE}/app.db" && ! -L "${BUNDLE}/app.db" ]] || fail 'Bundle app.db must be a regular non-symlink file'
[[ -d "${BUNDLE}/media" && ! -L "${BUNDLE}/media" ]] || fail 'Bundle media must be a non-symlink directory'
manifest_sql="SELECT relative_path FROM media_assets WHERE state='ready' UNION SELECT relative_path FROM piece_preview_pages WHERE state='ready'"
validate() {
  local database="$1" media="$2" integrity foreign_keys manifest rel part current
  integrity="$(sqlite3 -batch -bail -readonly "${database}" 'PRAGMA integrity_check;')" || return 1
  [[ "${integrity}" = ok ]] || { echo 'Restore integrity_check failed' >&2; return 1; }
  foreign_keys="$(sqlite3 -batch -bail -readonly "${database}" 'PRAGMA foreign_key_check;')" || return 1
  [[ -z "${foreign_keys}" ]] || { echo 'Restore foreign_key_check failed' >&2; return 1; }
  [[ -z "$(find "${media}" -type l -print -quit)" ]] || { echo 'Unsafe symlink in bundle media' >&2; return 1; }
  # Reject control bytes before parsing the line-delimited manifest (including NUL).
  [[ "$(sqlite3 -batch -bail -readonly "${database}" "WITH RECURSIVE controls(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM controls WHERE n<31) SELECT count(*) FROM (${manifest_sql}) WHERE relative_path IS NULL OR EXISTS (SELECT 1 FROM controls WHERE instr(relative_path,char(n))) OR instr(relative_path,char(127));")" = 0 ]] || { echo 'Unsafe control character in referenced media path' >&2; return 1; }
  manifest="$(sqlite3 -batch -bail -readonly "${database}" "${manifest_sql};")" || return 1
  # An empty manifest has no rows; an empty path is rejected explicitly in SQL.
  [[ "$(sqlite3 -batch -bail -readonly "${database}" "SELECT count(*) FROM (${manifest_sql}) WHERE relative_path='';")" = 0 ]] || { echo 'Unsafe empty media path' >&2; return 1; }
  [[ -n "${manifest}" ]] || return 0
  while IFS= read -r rel; do
    case "${rel}" in sheets/*|takes/*|sheet-previews/*) ;; *) echo "Unsafe referenced media path: ${rel}" >&2; return 1 ;; esac
    [[ "${rel}" != */ && "${rel}" != *//* && "${rel}" != *\\* ]] || { echo 'Unsafe referenced media path' >&2; return 1; }
    local -a parts
    IFS='/' read -r -a parts <<< "${rel}"
    current="${media}"
    for part in "${parts[@]}"; do
      case "${part}" in ''|.|..|.staging-*|.orphans) echo "Unsafe referenced media path: ${rel}" >&2; return 1 ;; esac
      current="${current}/${part}"
      [[ ! -L "${current}" ]] || { echo 'Unsafe symlink in referenced media' >&2; return 1; }
    done
    [[ -f "${current}" ]] || { echo "Missing referenced ready media: ${rel}" >&2; return 1; }
  done <<< "${manifest}"
}
validate "${BUNDLE}/app.db" "${BUNDLE}/media" || fail 'Bundle verification failed'
STAGING=''
ARCHIVE=''
moved_db=false
moved_media=false
installed_db=false
installed_media=false
swapping=false
committed=false
cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ "${swapping}" = true && "${committed}" = false ]]; then
    # Keep recovery copies if rollback itself fails. Never delete the archive.
    if [[ "${installed_db}" = true ]]; then mv -T -- "${DATA}/db" "${STAGING}/db" || status=1; fi
    if [[ "${installed_media}" = true ]]; then mv -T -- "${DATA}/media" "${STAGING}/media" || status=1; fi
    if [[ "${moved_db}" = true ]]; then mv -T -- "${ARCHIVE}/db" "${DATA}/db" || status=1; fi
    if [[ "${moved_media}" = true ]]; then mv -T -- "${ARCHIVE}/media" "${DATA}/media" || status=1; fi
    echo "Restore swap failed; prior state rollback attempted (archive: ${ARCHIVE:-none})" >&2
  fi
  [[ -z "${STAGING}" ]] || rm -rf -- "${STAGING}"
  exit "${status}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
STAGING="$(mktemp -d "${DATA}/.restore-staging-XXXXXXXX")"
mkdir -- "${STAGING}/db" "${STAGING}/media"
cp -p -- "${BUNDLE}/app.db" "${STAGING}/db/app.db"
# GNU tar preserves modes/timestamps and does not dereference symlinks. Bundle
# validation rejects all symlinks; exclude abandoned staging/quarantine anywhere.
tar -C "${BUNDLE}/media" --exclude='.staging-*' --exclude='.orphans' -cf - . | tar -C "${STAGING}/media" -xpf -
mkdir -p -- "${STAGING}/media/sheets" "${STAGING}/media/takes" "${STAGING}/media/sheet-previews"
validate "${STAGING}/db/app.db" "${STAGING}/media" || fail 'Staged verification failed'
rm -f -- "${STAGING}/db/app.db-wal" "${STAGING}/db/app.db-shm"
sync -f "${STAGING}"
if [[ -e "${DATA}/db" || -e "${DATA}/media" ]]; then
  [[ ! -L "${DATA}/restore-archives" ]] || fail 'Unsafe restore-archives: symlink'
  mkdir -p -- "${DATA}/restore-archives"
  ARCHIVE="$(mktemp -d "${DATA}/restore-archives/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")"
fi
swapping=true
if [[ -e "${DATA}/db" ]]; then mv -T -- "${DATA}/db" "${ARCHIVE}/db"; moved_db=true; fi
if [[ -e "${DATA}/media" ]]; then mv -T -- "${DATA}/media" "${ARCHIVE}/media"; moved_media=true; fi
mv -T -- "${STAGING}/db" "${DATA}/db"; installed_db=true
mv -T -- "${STAGING}/media" "${DATA}/media"; installed_media=true
sync -f "${DATA}"
committed=true
printf 'Restored bundle: %s\nTarget data directory: %s\n' "${BUNDLE}" "${DATA}"
[[ -z "${ARCHIVE}" ]] || printf 'Pre-restore archive: %s\n' "${ARCHIVE}"
