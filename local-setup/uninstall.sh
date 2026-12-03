#!/bin/sh
# Remove owtray and/or owminutes for the current user.
#
#   ./uninstall.sh                    # both tools; keeps their data (state, config, md/, logs)
#   ./uninstall.sh owtray             # one tool
#   ./uninstall.sh --purge [tools]    # also delete ~/.local/share/<tool> entirely
#
# Minutes already written to the output folder and summaries already pushed into
# OpenWhispr notes are never deleted. OpenWhispr itself is not touched. Never uses sudo.
set -eu

if [ "$(id -u)" -eq 0 ]; then
  echo "Run this as your normal user, not root." >&2
  exit 1
fi

PURGE=0
if [ "${1:-}" = "--purge" ]; then
  PURGE=1
  shift
fi
TOOLS=${*:-"owtray owminutes"}
UID_NUM=$(id -u)
SHARE="$HOME/.local/share"
AGENTS="$HOME/Library/LaunchAgents"
PY=/usr/bin/python3

remove_agent() {
  launchctl bootout "gui/$UID_NUM/$1" 2>/dev/null || true
  rm -f "$AGENTS/$1.plist"
  echo "  agent $1: removed"
}

for tool in $TOOLS; do
  case "$tool" in
    owtray)
      echo "owtray"
      remove_agent com.owtray.agent
      if [ -f "$SHARE/owtray/owtray_inject.py" ] && pgrep -x OpenWhispr >/dev/null 2>&1; then
        # Undo the in-memory tray change in the running app (quitting the app does the same).
        "$PY" -I "$SHARE/owtray/owtray_inject.py" uninject >/dev/null 2>&1 \
          && echo "  removed from the running app" \
          || echo "  could not reach the running app; quit and reopen OpenWhispr to restore its tray menu"
      fi
      if [ "$PURGE" -eq 1 ]; then
        rm -rf "$SHARE/owtray"
        echo "  deleted $SHARE/owtray"
      else
        rm -f "$SHARE/owtray/owtray_inject.py" "$SHARE/owtray/owtray_payload.js" \
              "$SHARE/owtray/make_plist.py" "$SHARE/owtray/README.md"
        echo "  removed program files; data kept in $SHARE/owtray (--purge deletes it)"
      fi
      ;;
    owminutes)
      echo "owminutes"
      remove_agent com.owminutes.agent
      if [ "$PURGE" -eq 1 ]; then
        rm -rf "$SHARE/owminutes"
        echo "  deleted $SHARE/owminutes"
      else
        rm -f "$SHARE/owminutes/owminutes.py" "$SHARE/owminutes/make_plist.py" "$SHARE/owminutes/README.md"
        echo "  removed program files; data kept in $SHARE/owminutes (--purge deletes it)"
      fi
      ;;
    *)
      echo "unknown tool: $tool (use owtray and/or owminutes)" >&2
      exit 2
      ;;
  esac
done
