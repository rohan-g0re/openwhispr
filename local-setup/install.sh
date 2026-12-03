#!/bin/sh
# Deploy owtray and/or owminutes from this repo for the current user.
#
#   ./install.sh              # both tools
#   ./install.sh owtray       # one tool
#   ./install.sh owminutes
#
# Copies the source files to ~/.local/share/<tool>/, writes the LaunchAgent plist to
# ~/Library/LaunchAgents/ and (re)loads the agent. Safe to run again: data files
# (state.json, config.json, PAUSED, md/, archive-md/, logs) are never touched, and an
# agent is only reloaded when its plist changed or it is not loaded. Never uses sudo.
set -eu

if [ "$(id -u)" -eq 0 ]; then
  echo "Run this as your normal user, not root." >&2
  exit 1
fi
if [ "$(uname -s)" != "Darwin" ]; then
  echo "macOS only." >&2
  exit 1
fi
PY=/usr/bin/python3
if [ ! -x "$PY" ]; then
  echo "$PY not found (install the Xcode Command Line Tools: xcode-select --install)." >&2
  exit 1
fi

HERE=$(cd "$(dirname "$0")" && pwd)
UID_NUM=$(id -u)
SHARE="$HOME/.local/share"
AGENTS="$HOME/Library/LaunchAgents"

TOOLS=${*:-"owtray owminutes"}

# copy_file SRC DEST MODE: atomic replace (a running job keeps its already-loaded copy)
copy_file() {
  tmp="$2.install-tmp.$$"
  cp "$1" "$tmp"
  chmod "$3" "$tmp"
  mv -f "$tmp" "$2"
}

loaded() {
  launchctl print "gui/$UID_NUM/$1" >/dev/null 2>&1
}

# deploy_agent LABEL TOOL_DIR: regenerate the plist, reload only if needed
deploy_agent() {
  label=$1
  dir=$2
  plist="$AGENTS/$label.plist"
  old=""
  [ -f "$plist" ] && old=$(cat "$plist")
  "$PY" -I "$dir/make_plist.py" >/dev/null
  new=$(cat "$plist")
  if loaded "$label" && [ "$old" = "$new" ]; then
    echo "  agent $label: loaded, plist unchanged"
    return 0
  fi
  if loaded "$label"; then
    if [ "$label" = "com.owminutes.agent" ] && pgrep -f "owminutes.py run" >/dev/null 2>&1; then
      echo "  agent $label: plist changed, but a run is in progress; not reloading now." >&2
      echo "  Run ./install.sh owminutes again in a few minutes." >&2
      return 0
    fi
    launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
    sleep 1
  fi
  launchctl bootstrap "gui/$UID_NUM" "$plist"
  echo "  agent $label: loaded"
}

for tool in $TOOLS; do
  case "$tool" in
    owtray)
      echo "owtray -> $SHARE/owtray"
      mkdir -p "$SHARE/owtray"
      copy_file "$HERE/owtray/owtray_inject.py" "$SHARE/owtray/owtray_inject.py" 644
      copy_file "$HERE/owtray/owtray_payload.js" "$SHARE/owtray/owtray_payload.js" 644
      copy_file "$HERE/owtray/make_plist.py" "$SHARE/owtray/make_plist.py" 644
      copy_file "$HERE/owtray/README.md" "$SHARE/owtray/README.md" 644
      deploy_agent com.owtray.agent "$SHARE/owtray"
      ;;
    owminutes)
      echo "owminutes -> $SHARE/owminutes"
      mkdir -p "$SHARE/owminutes"
      chmod 700 "$SHARE/owminutes"
      copy_file "$HERE/owminutes/owminutes.py" "$SHARE/owminutes/owminutes.py" 755
      copy_file "$HERE/owminutes/make_plist.py" "$SHARE/owminutes/make_plist.py" 644
      copy_file "$HERE/owminutes/README.md" "$SHARE/owminutes/README.md" 644
      deploy_agent com.owminutes.agent "$SHARE/owminutes"
      ;;
    *)
      echo "unknown tool: $tool (use owtray and/or owminutes)" >&2
      exit 2
      ;;
  esac
done

echo
echo "Check:"
echo "  $PY -I $SHARE/owtray/owtray_inject.py status"
echo "  $PY -I $SHARE/owminutes/owminutes.py status"
if ! command -v claude >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/claude" ]; then
  echo
  echo "Note: the claude CLI was not found; owminutes needs Claude Code installed and signed in." >&2
fi
