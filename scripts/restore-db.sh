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
[[ ! -e "${DATA}/.restore-in-progress" && ! -L "${DATA}/.restore-in-progress" ]] || fail 'Incomplete restore: .restore-in-progress exists; recover prior state before restoring'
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
swapping=false
committed=0
defer_signals=false
interrupted=0
signal_exit() {
  interrupted="$1"
  if [[ "${defer_signals}" = false ]]; then exit "${interrupted}"; fi
}
cleanup() {
  local status=$? rollback_ok=true name
  trap - EXIT
  # Recovery must finish even if another catchable signal arrives.
  trap '' INT TERM HUP
  if [[ "${swapping}" = true && "${committed}" = 0 ]]; then
    for name in db media; do
      # A missing staged directory means its rename into live data completed,
      # even if a signal ran before the next shell statement.
      if [[ ! -e "${STAGING}/${name}" ]]; then
        if [[ -e "${DATA}/${name}" ]]; then
          mv -T -- "${DATA}/${name}" "${STAGING}/${name}" || rollback_ok=false
        else
          rollback_ok=false
        fi
      fi
      if [[ -n "${ARCHIVE}" && -e "${ARCHIVE}/${name}" ]]; then
        if [[ ! -e "${DATA}/${name}" ]]; then
          mv -T -- "${ARCHIVE}/${name}" "${DATA}/${name}" || rollback_ok=false
        else
          rollback_ok=false
        fi
      fi
    done
    sync -f "${DATA}" || rollback_ok=false
    echo "Restore swap failed; prior state rollback attempted (archive: ${ARCHIVE:-none})" >&2
  fi
  if [[ "${rollback_ok}" = true ]]; then
    if [[ "${swapping}" = true ]]; then
      rm -f -- "${DATA}/.restore-in-progress" && sync -f "${DATA}" || { status=1; rollback_ok=false; }
    fi
    if [[ "${rollback_ok}" = true && -n "${STAGING}" ]]; then rm -rf -- "${STAGING}" || status=1; fi
  else
    status=1
    echo "Rollback failed; retained .restore-in-progress, staging: ${STAGING}, archive: ${ARCHIVE:-none}" >&2
  fi
  exit "${status}"
}
trap cleanup EXIT
trap 'signal_exit 130' INT
trap 'signal_exit 143' TERM
trap 'signal_exit 129' HUP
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
# Persist the recovery fence before any live rename. Defer signals until the
# filesystem state can be inspected by cleanup, including at mv boundaries.
defer_signals=true
swapping=true
printf 'bundle=%s\nstaging=%s\narchive=%s\n' "${BUNDLE}" "${STAGING}" "${ARCHIVE}" > "${DATA}/.restore-in-progress"
sync -f "${DATA}"
[[ ${interrupted} -eq 0 ]] || exit "${interrupted}"
if [[ -e "${DATA}/db" ]]; then mv -T -- "${DATA}/db" "${ARCHIVE}/db"; fi
[[ ${interrupted} -eq 0 ]] || exit "${interrupted}"
if [[ -e "${DATA}/media" ]]; then mv -T -- "${DATA}/media" "${ARCHIVE}/media"; fi
[[ ${interrupted} -eq 0 ]] || exit "${interrupted}"
mv -T -- "${STAGING}/db" "${DATA}/db"
[[ ${interrupted} -eq 0 ]] || exit "${interrupted}"
mv -T -- "${STAGING}/media" "${DATA}/media"
sync -f "${DATA}"
# One builtin checks the pending signal and commits, leaving no trap boundary
# between the check and the assignment.
(( interrupted == 0 && (committed = 1) )) || exit "${interrupted}"
printf 'Restored bundle: %s\nTarget data directory: %s\n' "${BUNDLE}" "${DATA}"
[[ -z "${ARCHIVE}" ]] || printf 'Pre-restore archive: %s\n' "${ARCHIVE}"
