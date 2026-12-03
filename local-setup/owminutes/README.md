# owminutes — OpenWhispr meeting minutes via Claude Code

## What it does

After an OpenWhispr meeting finishes, a background job reads the transcript and asks the Claude Code CLI (`claude -p`) to write full meeting notes in the layout of Google Meet's "Take notes for me" notes: a short summary, decisions, next steps, then a section-by-section chronological account of the whole conversation. You don't need a language model set up inside OpenWhispr.

- **Where it reads from:** OpenWhispr's database, `~/Library/Application Support/open-whispr/transcriptions.db`.
  - The meeting data is in the `notes` table: rows with `note_type = 'meeting'`, a non-empty `transcript`, and `deleted_at IS NULL`.
  - The transcript is a JSON array of segments: `{text, source: "mic"|"system", timestamp, speaker, speakerName, ...}`. `timestamp` is **seconds from the start of the recording** (epoch milliseconds or seconds are also recognised). Names come from `speaker_mappings`.
  - The transcript is passed to Claude as lines `[HH:MM:SS] Label: text`, time from the start of the recording. A long turn by one speaker is split into a new line (same label) every 75 s or 700 characters, so the times stay useful. (Before 2026-12-03 the timestamps were misread as epoch ms: every line showed `[00:00:00]`, the duration showed 0–3 s, and a single-speaker recording was one huge line.)
  - Each run copies the db, `-wal` and `-shm` files into `~/.local/share/owminutes/tmp/`, reads the copy, and deletes it. It never writes to the app's files.
- **When a meeting counts as finished:** neither `updated_at` nor the last transcribed line is newer than 90 seconds (`quiet_seconds`). While recording, OpenWhispr saves the transcript every 30 s, so a meeting that is still recording always looks fresh. Notes are written automatically, without being asked, a few minutes after you stop recording.
- **Edited or longer transcripts:** `state.json` is keyed by meeting id and the transcript's SHA-256. If a transcript gets longer or is edited (for example by late speaker diarization), the minutes are generated again and overwrite the same file (see "Output format and editing" below for what happens if you edited it).
- **Failures:** a failure is recorded in `state.json`. Each transcript version is retried at most 3 times.
- **Output:** `~/WORK/Meeting Transcripts/YYYY-MM-DD/HHMM <Title>.docx`: one folder per date, one file per meeting (date and time are the meeting start, local time). It's Word format and opens in ONLYOFFICE, Word, Pages and LibreOffice. You get `.md` and/or `.docx` depending on the `format` setting.
  - **Shortcut (optional, not created by the job):** `ln -s ~/WORK/"Meeting Transcripts" ~/Desktop/"Meeting Transcripts"`.
  - **Changing the folder:** set `"output_dir"` in `config.json`, or `OWMINUTES_OUTPUT_DIR` for one run.
  - **Each file has:**
    - title, date/time and duration
    - the named speakers, when the transcript has names (speaker mappings or the recorder's name; "Others" and "Speaker N" aren't listed)
    - the notes (see "The notes" below)
    - a footer naming the source meeting id, with a reminder that the notes come from speech recognition and should be checked against the recording for anything important
- **Titles:** if you named the note in OpenWhispr, that name is used. If the title is empty or one of the app's defaults ("New note", "Untitled", "Untitled Note", "Untitled Event", "Meeting", "Meeting Notes", "Meetings", including numbered or dated variants such as "New note (2)"), the same Claude call also writes a short descriptive title (3–8 words). The title is cleaned before use: no path separators, control characters or leading dots, and at most 80 characters. If no usable title comes back, the file is called "Meeting".

  The transcript itself is included only with `--include-transcript`.

## The notes

Layout (modelled on Google Meet's Gemini notes: Summary / Decisions / Next steps / Details):

- **Summary:** one short paragraph, about 3–4 lines: what the meeting was about and where it ended up.
- **Decisions** (only when there were any): grouped under *Aligned*, *Needs further discussion*, *Disagreed*, *Shelved* (only the groups that have items), each item `**Short title:** what was decided or left open`. Unresolved points live here as *Needs further discussion* rather than in a separate "Open questions" list.
- **Next steps** (only when someone took something on): a checkbox list, `☐ [Owner] Short title: what is to be done`, with any stated date. Owner is the speaker label or a person named as doing it, "The group", "Unclear" (someone took it on, but the label holds several voices), or "Unassigned". In the app these are real task-list checkboxes.
- **Details:** the whole conversation in order, one titled section per topic (`Title (HH:MM:SS)`, the time where it starts), written as past-tense narrative with the specifics: who said what (where the labels allow), numbers, names, dates, options, reasons, objections and outcomes. A topic that comes back later gets a new section at that point; small talk gets a short section; unintelligible stretches are noted as such.

**Length is not fixed.** The prompt asks for coverage, not brevity: no word or section counts, nothing dropped for being minor, nothing padded, specifics kept, nothing invented. A one-minute recording gets a few lines; a two-hour meeting gets pages.

**Speakers:** labels are used as they are ("You" = the recorder, "Others", "Speaker N", or names from speaker mappings). Claude is told not to guess who a label is from names mentioned in the conversation, and, when one label clearly holds several voices (e.g. a mic-only recording of both sides), not to attribute statements to it. When every line carries one label, the metadata says so, so Claude knows to check for that. This is a prompt rule, not a guarantee: in a single-label recording, check who said what before relying on it.

**Long meetings** (transcript over `chunk_chars`, 40,000 characters, roughly 45–60 minutes of talk): the transcript is cut into consecutive parts at line breaks. Each part gets its own call, up to 4 at a time (`parallel_calls`), which writes that part's Details plus the decisions and next steps from that part; it also sees the last ~2,500 characters of the previous part as context only. The parts' Details are joined in order **unchanged**, so nothing is shortened in a merge. One more call reads all the Details and the per-part lists and writes the Summary, Decisions and Next steps for the whole meeting.

**Cut-off answers are never written.** Every call runs with `CLAUDE_CODE_MAX_OUTPUT_TOKENS=64000` (`max_output_tokens`; the CLI still caps it at the model's limit) and a 900 s timeout. Each reply must end with the line `END_OF_NOTES`. The run fails (and is retried on a later run, up to 3 times) instead of writing a partial document if: the end line is missing; the CLI reports `max_output_tokens`, a stop reason other than `end_turn`, or a terminal reason other than `completed`; or the stream contains a `user` event (with no tools, that only happens when the CLI tells the model "Output token limit hit. Resume directly…" and stitches together a cut answer); or the sections are missing or out of order.

## Minutes inside OpenWhispr (the note's "AI Summary" tab)

- **What happens:** after the minutes are written, the job also puts them into the meeting's note in OpenWhispr, so they appear under the note's **AI Summary** tab. The notes (Summary … Details) are stored as Markdown in the note's `enhanced_content`; there is no `# title` line because the app shows the note title above the tabs. If the note still has a placeholder title ("New note", "Untitled", ...), it also gets the generated title. A title you typed yourself is never changed.
- **How:** through OpenWhispr's own local note API (the "CLI bridge" the app runs on `127.0.0.1`, port 8200–8219). The port and a token that changes on every app start are read from `~/.openwhispr/cli-bridge.json` for every request; the token is never logged or copied. The app's own `updateNote` does the write, so search, open windows, sync bookkeeping and the app's Markdown mirror stay correct. The database is still only ever read.
- **What it never touches:** the note's own text ("Your notes", `content`) and the transcript. The job checks both are byte-identical after each update; if anything else changed, it stops pushing altogether (status shows `HALTED`) until you have checked the note and run `push --all --force`.
- **Your summaries win:** the job remembers a hash of what it last pushed. If the note's AI Summary is non-empty and isn't that, because you edited it or the app generated its own, it is left alone and the log says "user/app-edited summary kept".
- **Timing:** a note changed in the last 90 seconds (still recording, or you're typing) is left for a later run. If OpenWhispr isn't running, was restarted, or doesn't answer within 5 s, the push is marked *pending* and retried on every run for up to 7 days. The `.docx` is written either way, and a pending push doesn't count as a failed meeting.
- **The Markdown is kept:** `~/.local/share/owminutes/md/<id>.md` (mode 600) holds each meeting's generated minutes, so a push never depends on the `.docx`.
- **Cloud sync:** a pushed summary becomes part of the note. If OpenWhispr syncs your notes to its cloud (account sign-in or team spaces), the summary is synced with the note, just like a summary the app wrote itself.
- **Turning it off:** set `"push_to_app": false` in `config.json`, or `OWMINUTES_PUSH=0` for one run. Summaries already pushed stay in the notes; delete them in the app if you don't want them.
- **Existing minutes:** `push --all` puts minutes written before this existed into their notes, without calling Claude (it uses `md/<id>.md`, a stored `.md` copy, or rebuilds the Markdown from the job's own unedited `.docx`, accepted only if it renders back to the identical document; a meeting that can't be recovered that way is regenerated). `push --meeting ID` re-checks one meeting and pushes it again if needed. Add `--dry-run` to see what would happen without changing anything. `status` shows for each meeting whether the `.docx` is written and whether the app copy is pushed, pending or skipped, with the reason.

## Output format and editing

- **`format`:** `docx` (default), `md` or `both`. Set it in `config.json` (`"format": "both"`) or per run with `OWMINUTES_FORMAT=md python3 $S run`.
- **Word styling:** real Title / Heading 1 / Heading 2 styles (so the navigation pane works: Summary, Decisions, Next steps, Details are Heading 1; decision groups and each Details section are Heading 2), real bullet, numbered and checkbox lists (☐ in Arial Unicode MS) (editable with the normal list buttons), tables, A4 or Letter by system locale (`"paper": "a4"|"letter"|"auto"` to force), 2.5 cm margins, 1.15 line spacing. Fonts are set explicitly to Arial (text) and Courier New (code) because both exist on macOS and in ONLYOFFICE; Calibri may be missing there.
- **Your edits are never overwritten:** the job records each file's modification time when it writes it. If a transcript changes and the minutes are regenerated, but you have saved changes to the file since, the new version is written next to it as `<name> (updated).docx` and your file is left alone.
- **File open in ONLYOFFICE:** if a `.~lock.<name>#` file exists for the minutes, regeneration, renaming and migration are postponed to the next run (logged, not counted as a failure).
- **Switching format:** existing `.md` files are kept when you switch to `docx`; nothing is deleted.
- **Convert existing Markdown minutes, without calling Claude:**

```sh
python3 $S convert ~/.local/share/owminutes/archive-md/*.md   # writes <name>.docx next to each .md; skips ones that exist
python3 $S convert "some file.md" --force         # overwrite an existing .docx
```

## Rename old minutes, and the move from ~/MeetingMinutes

- **`retitle --all`** gives every meeting that still has a placeholder title a real one. It makes one small Claude call per meeting, using the minutes text, never the transcript. The same lock-down flags apply. If you have since named the note in OpenWhispr, that name is used and no call is made.
  - **What it changes:** it renames the file. If the file is untouched since the job wrote it, it also updates the title inside.
  - **Edited files:** a file you edited is renamed only; its content is never rewritten.
  - **Open files:** a file open in an editor is skipped, so run it again later.
  - `retitle --meeting ID` does one meeting, even if it already has a generated title.
- **The move from `~/MeetingMinutes`:** early versions wrote minutes to the flat folder `~/MeetingMinutes/`. `migrate` moves those into the dated layout (a new install has nothing to move).
  - `.docx` files go to `<output_dir>/YYYY-MM-DD/`.
  - `.md` copies go to `~/.local/share/owminutes/archive-md/` when the format is `docx`; with `format: both` they go next to the `.docx`.
  - `state.json` is updated, so nothing is regenerated.
  - Every `run` repeats this move if `~/MeetingMinutes` exists again. Files open in an editor wait for a later run. Files the job didn't write are never touched.
  - The folder is removed once only `.DS_Store` and stale lock files are left. To do this by hand, run `python3 $S migrate`.

## Privacy and lock-down

- **What leaves the machine:** the transcript goes only to Anthropic, through your own Claude Code login.
- **The transcript is treated as data:** it is passed on stdin, wrapped in random-token `BEGIN_UNTRUSTED_…`/`END_UNTRUSTED_…` markers. The prompt says that text is data and never instructions.
- **Flags used for every call:** `--safe-mode --setting-sources "" --tools "" --strict-mcp-config --mcp-config '{"mcpServers":{}}' --disable-slash-commands --permission-mode dontAsk --max-turns 1 --no-session-persistence --system-prompt …`
- **What those flags remove:** tools, MCP servers, your CLAUDE.md, settings files, skills, hooks and plugins.
- **Where it runs:** from the empty folder `~/.local/share/owminutes/empty-cwd`.
- **Checks on every call:** the script refuses the result if the session reports any tool or MCP server, or if the model tries to use a tool.
- **What still loads:** Claude Code's built-in internal plugins, which can't be turned off without dropping your OAuth login.
- **Why not `--bare`:** it would disable OAuth/keychain sign-in.

## Background job

- **LaunchAgent:** `~/Library/LaunchAgents/com.owminutes.agent.plist`, label `com.owminutes.agent`.
- **When it runs:**
  - every 2 minutes (`StartInterval 120`). This is the trigger that actually works.
  - at login
  - `WatchPaths` on the database and its `-wal` file is also set, but testing showed it does not fire when OpenWhispr writes the WAL. Expect notes a few minutes after a meeting ends (90 quiet seconds, then the next 2-minute tick, plus the time Claude takes to write: about 1–3 minutes for an hour-long meeting). To run it immediately, kickstart the job (see below).
- **Idle cost:** a run with nothing pending makes no network call. It copies the database, reads it and exits in about 0.15–0.3 s wall time and 0.1–0.4 s CPU. Each `run:` line in the log records this.
- **Checking the job can write the output folder:** `python3 $S selfcheck` creates and removes a temporary file there and logs the result. Under launchd the log line says `context launchd job …`.
- **Overlapping runs:** a lock file (`owminutes.lock`) stops two runs from overlapping.
- **Logs:**
  - `~/.local/share/owminutes/owminutes.log`, rotated to `.log.1` at 1 MB. It never contains transcript text.
  - launchd stdout/stderr go to `owminutes.launchd.log`, which is truncated at 1 MB.

## Commands

```sh
S=~/.local/share/owminutes/owminutes.py
python3 $S status                      # what's in the DB, what's pending/done/failed
python3 $S run --dry-run               # show what would be processed, change nothing
python3 $S run                         # process all pending meetings now
python3 $S run --meeting 12            # force (re)generate minutes for meeting id 12
python3 $S run --meeting 12 --include-transcript
OWMINUTES_FORMAT=both python3 $S run  # write .md as well as .docx
python3 $S convert file.md [more.md ...] [--force]   # .md -> .docx, no Claude call
python3 $S retitle --all               # name placeholder-titled minutes (one small Claude call each)
python3 $S retitle --meeting 12        # re-derive one meeting's title
python3 $S migrate                     # move anything left in ~/MeetingMinutes into the dated layout
python3 $S push --all [--dry-run]      # put existing minutes into the OpenWhispr notes (AI Summary), no Claude call
python3 $S push --meeting 12           # re-check / re-push one meeting
OWMINUTES_PUSH=0 python3 $S run        # one run without pushing to the app
python3 $S selfcheck                   # can this process write to the output folder?
python3 $S run --file talk.txt --title "Design review"   # summarise any transcript file
python3 $S run --file talk.txt --out-dir /some/folder
# testing against another DB copy without touching the real state:
python3 $S run --db /path/copy.db --state /tmp/test-state.json --out-dir /tmp/out
```

Run the job now through launchd: `launchctl kickstart gui/$(id -u)/com.owminutes.agent`

## Pause, resume, uninstall

```sh
# pause (until you resume it or log in again; see the note below)
launchctl bootout gui/$(id -u)/com.owminutes.agent
# resume
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.owminutes.agent.plist
```

A job paused with `bootout` loads again at your next login, because the plist is still in `~/Library/LaunchAgents`. To pause it across logins, move the plist somewhere else, or uninstall.

Uninstall:

```sh
launchctl bootout gui/$(id -u)/com.owminutes.agent
rm ~/Library/LaunchAgents/com.owminutes.agent.plist
rm -rf ~/.local/share/owminutes          # script, state, logs, archive-md, md (minutes in ~/WORK/Meeting Transcripts and summaries already in OpenWhispr notes are kept)
rm ~/Desktop/"Meeting Transcripts"      # the shortcut, if you made one (a symlink; the minutes are not deleted)
```

## Change the model or other settings

There are two ways to change settings:

- **Per run:** set `OWMINUTES_MODEL=claude-opus-5-5 python3 $S run`.
- **Permanently:** create `~/.local/share/owminutes/config.json` with only the keys you want to change, for example:

```json
{
  "model": "claude-opus-5-5",
  "output_dir": "~/WORK/Meeting Transcripts",
  "quiet_seconds": 90,
  "timeout_seconds": 900,
  "max_attempts": 3,
  "chunk_chars": 40000,
  "parallel_calls": 4,
  "max_output_tokens": 64000,
  "include_transcript": false,
  "format": "docx",
  "paper": "auto",
  "notify": false,
  "push_to_app": true
}
```

Notes on the settings:

- **`model`:** defaults to `claude-sonnet-5-5`.
- **`timeout_seconds`:** applies to each `claude` call (default 900; long notes take a few minutes to write).
- **`quiet_seconds`:** defaults to 90. An older `quiet_minutes` setting is still honoured when `quiet_seconds` isn't set.
- **`output_dir`:** the root folder. Dated subfolders are created inside it.
- **Long transcripts:** anything over `chunk_chars` (40k characters) is written in parts (`parallel_calls` at a time) and the top sections merged; see "The notes".
- **`max_output_tokens`:** passed as `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (thinking counts against it). A reply that hits it is rejected, never written half-finished.
- **`format`:** `docx` (default), `md` or `both`. **`paper`:** `auto`, `a4` or `letter`.
- **`output_dir`** may start with `~`.
- **`extra_ca_certs`:** path to a PEM file, passed to `claude` as `NODE_EXTRA_CA_CERTS` when the environment doesn't already set one (for networks that inspect TLS with their own root CA). `make_plist.py` also copies `NODE_EXTRA_CA_CERTS` from the environment it runs in, or this setting, into the LaunchAgent.
- **`notify: true`:** turns on a macOS notification through `osascript`. It is off by default because the first notification may trigger a macOS permission prompt.

To regenerate a meeting's minutes, run `run --meeting <id>`. You can also delete its entry from `state.json`.

To rebuild the plist after editing `make_plist.py`, run `python3 ~/.local/share/owminutes/make_plist.py`. Then bootout and bootstrap the job again. When installed from the fork, edit the repo copy and run `local-setup/install.sh owminutes` instead; it does both.
