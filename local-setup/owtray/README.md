# owtray

Adds hidden Start/Stop meeting recording to OpenWhispr's menu-bar (tray) menu,
and a **Start meeting** button to the app's "meeting detected" popup, without
editing the app. Nothing in `~/Applications/OpenWhispr.app` is changed.

## What it does

- The tray item **Start meeting recording** starts a meeting recording without
  showing, focusing or un-hiding any OpenWhispr window. If the app was launched
  minimized and has no control panel yet, it creates the panel hidden first.
- While a meeting records, the item reads **Stop meeting recording** and stops it
  through the same function the note editor's Stop button calls. The note is
  saved and the transcript is finalised by the app as usual.
- The label follows the real state, whether the recording was started or stopped
  from the window, the tray or the app's own auto-end.
  - It reads "Starting…" or "Stopping…" while a click is in progress.
- If a tray start fails, macOS shows a notification. The log has details.

### Start meeting button on the meeting-detected popup

When OpenWhispr detects a meeting it shows a small card at the top right with
**Take notes**. owtray adds **Start meeting** next to it, styled with the Take
notes button's own classes.

- **Start meeting** runs the same start as Take notes: the same IPC call, the
  same org-policy check, the same note (the folder chosen in the card's folder
  picker, or the note already linked to the calendar event), the same detection
  context. The difference is that no window is opened, shown, focused or
  un-hidden: the control panel is created or kept hidden as for a tray start. If
  the panel was already open on screen, it stays as it is, not focused, and shows
  the new note behind whatever you are using.
- The card closes once the recording starts. The tray item turns into **Stop
  meeting recording**, as for any other start.
- **Take notes** is unchanged and still opens the note editor.
- The button is not added when the card offers only "Join meeting" (recording
  refused by policy). If a start fails the button shows "Failed" for a moment;
  `owtray.log` says why.

### When a recording ends by itself

OpenWhispr's own auto-end applies to every meeting-note recording, whichever way
it was started (window, tray, popup Take notes or popup Start meeting). It is
armed when the note is a meeting note and system audio is being captured. It
does not depend on which popup or meeting app detected the call. It stops the
recording when:

- the meeting app that held the microphone for at least 30 s releases it and
  the system audio stays quiet for 5 s; or
- otherwise, both microphone and system audio are silent for 60 s (not counted
  while the mic is muted in OpenWhispr); or
- the last running meeting app quits, and both channels are then quiet for 10 s.

If system audio is not captured (for example, the system-audio permission is
missing), auto-end is off and the recording runs until you press Stop.

## How it works

`owtray_inject.py` runs every 30 s from the LaunchAgent `com.owtray.agent`.

- If OpenWhispr is running and that exact process has not been injected, it sends
  SIGUSR1 to the main process. This build's Electron fuses allow it, and it opens
  the Node inspector on 127.0.0.1:9229.
- It then runs `owtray_payload.js` in the app and closes the inspector from inside
  the app.
- For the popup, the payload watches the app's popup window from the main
  process and adds the button with `webContents.executeJavaScript` each time a
  popup loads (and again after a reload). If the card's layout is not what
  owtray expects, the popup is left unchanged and the log says so. If the popup
  functions themselves are missing, only the tray part installs.
- When `owtray_payload.js` gets a new `PAYLOAD_VERSION`, the agent re-injects
  into the running app on its next tick (after `install.sh`).
- The payload checks the app version and every internal it hooks. If anything
  differs, it changes nothing and writes the reason to `owtray.log`.
- Injected changes live only in memory. They vanish when the app quits, and the
  agent re-injects after the next launch, including after an auto-update.

App versions other than 1.12.2 are not injected. To try a newer version anyway,
create `config.json` containing `{"allowUntestedVersions": true}`. The structural
checks still apply.

## Files

| File | Purpose |
|------|---------|
| `owtray_inject.py` | injector (stdlib Python, no sudo) |
| `owtray_payload.js` | code run inside the app |
| `make_plist.py` | writes the LaunchAgent plist (run by `local-setup/install.sh`) |
| `owtray.log` | log (rotates at 512 KB) |
| `state.json` | which app process was injected |
| `launchd.out.log`, `launchd.err.log` | launchd output |
| `~/Library/LaunchAgents/com.owtray.agent.plist` | the agent |

## Commands

```sh
/usr/bin/python3 -I ~/.local/share/owtray/owtray_inject.py status    # state, no app contact
/usr/bin/python3 -I ~/.local/share/owtray/owtray_inject.py info      # what the app's tray shows now
/usr/bin/python3 -I ~/.local/share/owtray/owtray_inject.py uninject  # remove from the running app
```

## Pause

```sh
touch ~/.local/share/owtray/PAUSED                                  # agent stops injecting
/usr/bin/python3 -I ~/.local/share/owtray/owtray_inject.py uninject # optional: undo in the running app now
rm ~/.local/share/owtray/PAUSED                                     # resume
```

Quitting and reopening OpenWhispr while paused also gives the stock tray menu back.

## Uninstall

```sh
launchctl bootout gui/$(id -u)/com.owtray.agent
/usr/bin/python3 -I ~/.local/share/owtray/owtray_inject.py uninject   # or just quit and reopen OpenWhispr
rm ~/Library/LaunchAgents/com.owtray.agent.plist
rm -rf ~/.local/share/owtray
```

## Related app setting (not part of owtray)

On the machine this was built on, meetings were set to use the same local model as
dictation, in the Settings UI: Settings → Speech-to-Text → Note Recording → Local →
Cohere → "Cohere Transcribe 2B" (stored as `meetingLocalTranscriptionProvider=cohere`
and `meetingCohereModel=cohere-transcribe-03-2026`). With a different local model for
meetings (`nvidia`), dictation during a meeting was observed to fail while the local
speech server switched models. owtray does not read or change this setting.
