#!/usr/bin/env bash
set -euo pipefail

fail() { echo "install-desktop: $*" >&2; exit 1; }
activate=false
case "${1:---no-activate}" in
  --no-activate) ;;
  --activate) activate=true ;;
  *) fail 'Usage: scripts/install-desktop.sh [--no-activate|--activate]' ;;
esac
[[ $# -le 1 ]] || fail 'Expected at most one flag'

absolute() {
  local value="$1"
  if [[ "$value" == '~/'* ]]; then value="${HOME}/${value:2}"; fi
  [[ "$value" == /* && "$value" != *'~'* && "$value" != *$'\n'* && "$value" != *$'\r'* && "$value" != *$'\t'* ]] || fail "Absolute path required: $value"
  printf '%s' "$value"
}
[[ "${HOME:-}" == /* && "$HOME" != *'~'* ]] || fail 'Absolute HOME required (no ~)'
config_home="$(absolute "${XDG_CONFIG_HOME:-$HOME/.config}")"
data_home="$(absolute "${XDG_DATA_HOME:-$HOME/.local/share}")"
repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"

# Match parseDesktopRuntimeEnv: no shell evaluation, expansion, export directives,
# or inline comments. Quotes may span lines; unquoted backslashes escape the next
# character; double quotes only escape ", backslash, $, backtick and newline.
file_data='' file_python='' has_data=false has_python=false
parse_env() {
  local text='' line key value quote c next closed i=0 start length
  while IFS= read -r line; do
    text+="$line"$'\n'
  done < "$1"
  text+="$line"
  text="${text//$'\r\n'/$'\n'}"
  length=${#text}
  while (( i < length )); do
    while [[ "${text:i:1}" == ' ' || "${text:i:1}" == $'\t' || "${text:i:1}" == $'\n' ]]; do i=$((i+1)); done
    start=$i
    while (( i < length )) && [[ "${text:i:1}" != '=' && "${text:i:1}" != $'\n' ]]; do i=$((i+1)); done
    key="${text:start:i-start}"
    key="${key#"${key%%[![:space:]]*}"}"
    key="${key%"${key##*[![:space:]]}"}"
    if [[ "${text:i:1}" != '=' || ! "$key" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
      while (( i < length )) && [[ "${text:i:1}" != $'\n' ]]; do i=$((i+1)); done
      continue
    fi
    i=$((i+1))
    while [[ "${text:i:1}" == ' ' || "${text:i:1}" == $'\t' ]]; do i=$((i+1)); done
    quote='' closed=true value=''
    c="${text:i:1}"
    if [[ "$c" == "'" || "$c" == '"' ]]; then quote="$c"; closed=false; i=$((i+1)); fi
    while (( i < length )); do
      c="${text:i:1}"; i=$((i+1))
      if [[ -n "$quote" && "$c" == "$quote" ]]; then closed=true; break; fi
      if [[ -z "$quote" && "$c" == $'\n' ]]; then break; fi
      if [[ "$c" == '\' && "$quote" != "'" ]] && (( i < length )); then
        next="${text:i:1}"
        if [[ "$next" == $'\n' ]]; then i=$((i+1)); continue; fi
        if [[ -z "$quote" || "$next" == '"' || "$next" == '\' || "$next" == '$' || "$next" == '`' ]]; then
          value+="$next"; i=$((i+1)); continue
        fi
      fi
      value+="$c"
    done
    "$closed" || fail "Unterminated quote in desktop environment: $key"
    if [[ -n "$quote" ]]; then
      while (( i < length )) && [[ "${text:i:1}" != $'\n' ]]; do i=$((i+1)); done
    else
      value="${value%"${value##*[![:space:]]}"}"
    fi
    case "$key" in
      CADENCE_DATA_DIR) file_data="$value"; has_data=true ;;
      CADENCE_PYTHON_BIN) file_python="$value"; has_python=true ;;
    esac
  done
}
config_file="$config_home/cadence/v2.env"
if [[ -e "$config_file" ]]; then parse_env "$config_file"; fi
if [[ ${CADENCE_DATA_DIR+x} ]]; then resolved_data="$CADENCE_DATA_DIR"
elif "$has_data"; then resolved_data="$file_data"
else resolved_data="$HOME/.local/share/cadence/v2"; fi
resolved_data="$(absolute "$resolved_data")"
if [[ ${CADENCE_PYTHON_BIN+x} ]]; then resolved_python="$CADENCE_PYTHON_BIN"
elif "$has_python"; then resolved_python="$file_python"
else resolved_python="$resolved_data/analyzer-venv/bin/python"; fi
resolved_python="$(absolute "$resolved_python")"
for binary in /usr/bin/pdfinfo /usr/bin/pdftoppm /usr/bin/ffmpeg /usr/bin/ffprobe /usr/bin/sqlite3 /usr/bin/flock "$resolved_python"; do
  [[ -f "$binary" && -x "$binary" ]] || fail "Required executable missing: $binary"
done
source_dir="$repo_dir/release/linux-unpacked"
[[ -f "$source_dir/cadence" && -x "$source_dir/cadence" ]] || fail 'Run npm run desktop:package first (release/linux-unpacked/cadence missing)'

# Resolve destinations before writing: symlinked user directories must not route
# installation outside the chosen HOME / XDG_DATA_HOME. Never replace runtime data.
home_real="$(realpath -m -- "$HOME")"
data_real="$(realpath -m -- "$data_home")"
install_dir="$(absolute "${INSTALL_DIR:-$HOME/.local/opt/cadence}")"
install_dir="$(realpath -m -- "$install_dir")"
[[ "$install_dir" == "$home_real/.local/opt/"* ]] || fail 'INSTALL_DIR must be below HOME/.local/opt/'
for protected in "$resolved_data" "$config_home" "$data_home" "$repo_dir"; do
  protected="$(realpath -m -- "$protected")"
  [[ "$protected/" != "$install_dir/"* && "$install_dir/" != "$protected/"* ]] || fail "INSTALL_DIR overlaps protected path: $protected"
done
applications="$data_home/applications"
icons="$data_home/icons/hicolor"
for target in "$applications/cadence.desktop" "$icons/scalable/apps/cadence.svg" "$icons/256x256/apps/cadence.png" "$applications/mimeinfo.cache" "$icons/icon-theme.cache"; do
  [[ ! -L "$target" ]] || fail "Refusing symlink destination: $target"
  [[ "$(realpath -m -- "$target")" == "$data_real/"* ]] || fail "Destination escapes XDG_DATA_HOME: $target"
done

stage='' old=''
cleanup() {
  [[ -z "$stage" ]] || rm -rf -- "$stage"
  if [[ -n "$old" && -d "$old/previous" && ! -e "$install_dir" ]]; then mv -- "$old/previous" "$install_dir"; fi
  [[ -z "$old" ]] || rm -rf -- "$old"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p -- "$(dirname -- "$install_dir")"
stage="$(mktemp -d "$(dirname -- "$install_dir")/.cadence-install-XXXXXXXX")"
cp -a -- "$source_dir/." "$stage/"
# Desktop Exec uses its own quoting rules. Escape twice for backslashes (desktop
# string parsing followed by Exec parsing), and double % to prevent field codes.
exec_path="$install_dir/cadence"
exec_path="${exec_path//\\/\\\\\\\\}"
exec_path="${exec_path//\"/\\\\\"}"
exec_path="${exec_path//\$/\\\\\$}"
exec_path="${exec_path//\`/\\\\\`}"
exec_path="${exec_path//%/%%}"
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" == 'Exec=@CADENCE_EXEC@' ]]; then printf 'Exec="%s"\n' "$exec_path"
  else printf '%s\n' "$line"; fi
done < "$repo_dir/deploy/desktop/cadence.desktop" > "$stage/cadence.desktop"
if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$stage/cadence.desktop"; fi
old="$(mktemp -d "$(dirname -- "$install_dir")/.cadence-previous-XXXXXXXX")"
if [[ -e "$install_dir" ]]; then mv -- "$install_dir" "$old/previous"; fi
mv -- "$stage" "$install_dir"
stage=''
mkdir -p -- "$applications" "$icons/scalable/apps" "$icons/256x256/apps"
install -m 0644 -- "$install_dir/cadence.desktop" "$applications/cadence.desktop"
install -m 0644 -- "$repo_dir/deploy/desktop/cadence.svg" "$icons/scalable/apps/cadence.svg"
install -m 0644 -- "$repo_dir/deploy/desktop/cadence-256.png" "$icons/256x256/apps/cadence.png"
if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$applications/cadence.desktop"; fi
if command -v update-desktop-database >/dev/null; then update-desktop-database "$applications"; fi
if command -v gtk-update-icon-cache >/dev/null; then gtk-update-icon-cache --force --ignore-theme-index "$icons" || true; fi
printf 'Installed %s\nDesktop entry: %s\nRuntime data (preserved): %s\nPython: %s\n' "$install_dir/cadence" "$applications/cadence.desktop" "$resolved_data" "$resolved_python"
if "$activate"; then
  # Explicit live cutover only. The backup timer is independent and stays enabled.
  systemctl --user disable --now cadence.service
  echo 'cadence.service stopped and disabled. Launch Cadence from the application menu.'
fi
