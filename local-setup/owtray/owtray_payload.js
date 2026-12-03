// owtray payload. Runs inside OpenWhispr's main process via Runtime.callFunctionOn,
// with `this` = array of live TrayManager instances and one argument `cfg`.
// Ops: install | uninstall | info | call. It changes nothing unless every check passes.
async function owtrayPayload(cfg) {
  const PAYLOAD_VERSION = 1;
  const KEY = Symbol.for("owtray");
  const HIDDEN = Symbol.for("owtray.hiddenStart");
  const req = (m) => process.mainModule.require(m);
  const fs = req("fs");
  const path = req("path");
  const { app, Notification } = req("electron");
  const prev = globalThis[KEY];
  const logPath = cfg.logPath || (prev && prev.logPath);

  const pad = (n) => String(n).padStart(2, "0");
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  const log = (msg, extra) => {
    if (!logPath) return;
    try {
      fs.appendFileSync(logPath, `${stamp()} [payload] ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`);
    } catch (_) {}
  };
  const safe = (v) => {
    try { return JSON.parse(JSON.stringify(v === undefined ? null : v)); } catch (_) { return String(v); }
  };

  // ------------------------------------------------------------------ ops that need no install
  if (cfg.op === "uninstall") {
    if (prev && typeof prev.uninstall === "function") { prev.uninstall("requested"); return { ok: true, removed: true }; }
    return { ok: true, removed: false };
  }
  if (cfg.op === "info") {
    const tm = this[0];
    const wm = tm && tm.windowManager;
    const eng = wm && wm.meetingDetectionEngine;
    const { BrowserWindow } = req("electron");
    let template = null;
    try { template = tm.buildContextMenuTemplate().map((i) => (i.label || i.type) + (i.enabled === false ? " (disabled)" : "")); } catch (e) { template = String(e); }
    return safe({
      installed: !!prev, payloadVersion: prev && prev.payloadVersion, appVersion: app.getVersion(),
      trayManagers: this.length, recording: !!(eng && eng._recordingSession),
      recordingNoteId: eng && eng._recordingSession ? eng._recordingSession.noteId : null,
      pendingStart: !!(prev && prev.pendingStart), pendingStop: !!(prev && prev.pendingStop),
      windows: BrowserWindow.getAllWindows().map((w) => ({ id: w.id, title: w.getTitle(), visible: w.isVisible(), focused: w.isFocused() })),
      template,
    });
  }
  if (cfg.op === "call") {
    if (!prev) return { ok: false, why: "not installed" };
    const f = new Function("S", "return (async () => (" + cfg.expr + "))()");
    return { ok: true, value: safe(await f(prev)) };
  }
  if (cfg.op !== "install") return { ok: false, why: "unknown op " + cfg.op };

  // ------------------------------------------------------------------ install: checks first
  const version = app.getVersion();
  const tested = (cfg.testedVersions || []).includes(version);
  if (!tested && !cfg.allowUntested) {
    log("refused: untested app version", { version });
    return { ok: false, refused: "untested-version", version };
  }
  if (this.length === 0) return { ok: false, retry: true, why: "no TrayManager yet" };
  if (this.length !== 1) { log("refused: TrayManager count", { n: this.length }); return { ok: false, refused: "tray-manager-count", n: this.length }; }
  const tm = this[0];
  if (!tm.tray) return { ok: false, retry: true, why: "tray not created yet" };
  const wm = tm.windowManager;
  const eng = wm && wm.meetingDetectionEngine;
  if (!wm || !eng) return { ok: false, retry: true, why: "windowManager/meetingDetectionEngine not ready" };

  if (prev) {
    if (prev.payloadVersion === PAYLOAD_VERSION && prev.tm === tm && prev.active) {
      return { ok: true, already: true, payloadVersion: PAYLOAD_VERSION };
    }
    try { prev.uninstall("replaced by payload v" + PAYLOAD_VERSION); } catch (e) { log("previous uninstall threw", { error: String(e) }); }
  }

  const need = [
    [tm, ["buildContextMenuTemplate", "updateTrayMenu"]],
    [wm, ["startManualMeeting", "showControlPanel", "createControlPanelWindow", "snapControlPanelToMeetingMode",
          "restoreControlPanelFromMeetingMode", "_clearControlPanelVisibilityTimer", "isMeetingInputAllowed",
          "queueMeetingNoteNavigation", "getMeetingRecordingRefusal"]],
    [eng, ["beginRecordingSession", "endRecordingSession", "stop", "startManualMeeting"]],
  ];
  const missing = [];
  for (const [obj, names] of need) for (const n of names) if (typeof obj[n] !== "function") missing.push(n);
  const sessDesc = Object.getOwnPropertyDescriptor(eng, "_recordingSession");
  if (!sessDesc || !("value" in sessDesc) || !sessDesc.configurable) missing.push("_recordingSession(data property)");
  let i18nMain = null;
  try { i18nMain = req("./src/helpers/i18nMain").i18nMain; } catch (e) { missing.push("i18nMain"); }
  let startLabel = null;
  if (i18nMain) {
    startLabel = i18nMain.t("app.commandMenu.startMeetingRecording");
    try {
      const tmpl = Object.getPrototypeOf(tm).buildContextMenuTemplate.call(tm);
      const hits = tmpl.filter((i) => i && i.label === startLabel && typeof i.click === "function");
      if (hits.length !== 1) missing.push("tray item '" + startLabel + "' (found " + hits.length + ")");
    } catch (e) { missing.push("template build: " + e.message); }
  }
  let assetsDir = null;
  try { assetsDir = path.join(app.getAppPath(), "src", "dist", "assets"); fs.readdirSync(assetsDir); } catch (e) { missing.push("assets dir"); }
  if (missing.length) {
    log("refused: app internals differ from what owtray was built for; nothing changed", { version, missing });
    return { ok: false, refused: "structure", missing };
  }

  // ------------------------------------------------------------------ state
  const S = {
    payloadVersion: PAYLOAD_VERSION, version, logPath, tm, wm, eng, active: true,
    pendingStart: null, pendingStop: null, hiddenUntil: 0, snapSkipped: false,
    restores: [], timers: new Set(), warned: new Set(), log,
  };
  const timer = (fn, ms) => {
    const t = setTimeout(() => { S.timers.delete(t); try { fn(); } catch (e) { log("timer error", { error: String(e) }); } }, ms);
    if (t.unref) t.unref();
    S.timers.add(t);
    return t;
  };
  const sleep = (ms) => new Promise((r) => timer(r, ms));
  const waitFor = async (pred, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (pred()) return true; } catch (_) {} await sleep(250); }
    try { return !!pred(); } catch (_) { return false; }
  };
  const refresh = () => { try { tm.updateTrayMenu(); } catch (e) { log("updateTrayMenu threw", { error: String(e) }); } };
  const refreshSoon = () => setImmediate(refresh);
  const notify = (body) => {
    try { if (Notification.isSupported()) new Notification({ title: "OpenWhispr", body, silent: true }).show(); } catch (_) {}
  };
  const override = (obj, name, make) => {
    const own = Object.prototype.hasOwnProperty.call(obj, name);
    const orig = obj[name];
    obj[name] = make(orig);
    S.restores.push(() => { if (own) obj[name] = orig; else delete obj[name]; });
    return orig;
  };
  const chunk = (re) => {
    try { const hits = fs.readdirSync(assetsDir).filter((n) => re.test(n)); return hits.length === 1 ? hits[0] : null; } catch (_) { return null; }
  };

  // ------------------------------------------------------------------ follow recording state
  // Every start/stop path (window button, tray, auto-end, renderer crash, quit)
  // assigns engine._recordingSession, so an accessor sees them all.
  let current = eng._recordingSession;
  Object.defineProperty(eng, "_recordingSession", {
    configurable: true, enumerable: true,
    get() { return current; },
    set(v) {
      const was = !!current;
      current = v;
      if (was === !!v) return;
      if (v) { S.pendingStart = null; S.hiddenUntil = Math.min(S.hiddenUntil, Date.now() + 5000); }
      else S.pendingStop = null;
      log(v ? "recording session began" : "recording session ended", v ? { noteId: v.noteId } : undefined);
      refreshSoon();
    },
  });
  S.restores.push(() => { const v = current; delete eng._recordingSession; eng._recordingSession = v; });

  // ------------------------------------------------------------------ tray item
  override(tm, "buildContextMenuTemplate", (orig) => function () {
    const items = orig.apply(this, arguments);
    if (!S.active) return items;
    try {
      const label = i18nMain.t("app.commandMenu.startMeetingRecording");
      const idx = items.findIndex((i) => i && i.label === label);
      if (idx < 0) {
        if (!S.warned.has("item")) { S.warned.add("item"); log("tray start item not found; menu left unchanged"); }
        return items;
      }
      if (eng._recordingSession) {
        items[idx] = S.pendingStop
          ? { label: "Stopping meeting recording…", enabled: false }
          : { label: "Stop meeting recording", click: () => { S.stop("tray").catch((e) => log("stop threw", { error: String(e) })); } };
      } else if (S.pendingStart) {
        items[idx] = { label: "Starting meeting recording…", enabled: false };
      } else {
        items[idx] = Object.assign({}, items[idx], { click: () => { S.start("tray").catch((e) => log("start threw", { error: String(e) })); } });
      }
      return items;
    } catch (e) {
      log("template override failed; using original menu", { error: String(e) });
      return orig.apply(this, arguments);
    }
  });

  // ------------------------------------------------------------------ keep tray starts hidden
  override(wm, "showControlPanel", (orig) => function (opts) {
    if (opts && opts[HIDDEN]) {
      try { this._clearControlPanelVisibilityTimer(); } catch (_) {}
      log("suppressed showControlPanel for tray start");
      return;
    }
    return orig.apply(this, arguments);
  });
  override(wm, "createControlPanelWindow", (orig) => function (opts) {
    const exists = this.controlPanelWindow && !this.controlPanelWindow.isDestroyed();
    const p = orig.apply(this, arguments);
    // The original creates the window and arms its 10 s "show anyway" timer
    // synchronously; cancelling it here keeps a tray-created panel hidden.
    if (opts && opts[HIDDEN] && !exists) {
      try { this._clearControlPanelVisibilityTimer(); } catch (_) {}
      log("created control panel hidden for tray start");
    }
    return p;
  });
  override(wm, "snapControlPanelToMeetingMode", (orig) => function () {
    if (Date.now() < S.hiddenUntil) {
      S.snapSkipped = true;
      log("suppressed snap-to-meeting-mode (resize + focus) for tray start");
      return;
    }
    S.snapSkipped = false;
    return orig.apply(this, arguments);
  });
  override(wm, "restoreControlPanelFromMeetingMode", (orig) => function () {
    if (S.snapSkipped) { S.snapSkipped = false; log("skipped meeting-mode restore (its snap was suppressed)"); return; }
    return orig.apply(this, arguments);
  });

  // ------------------------------------------------------------------ actions
  S.start = async (source) => {
    if (!S.active || eng._recordingSession || S.pendingStart) return { ok: false, why: "busy or recording" };
    let refusal = null;
    try { refusal = wm.getMeetingRecordingRefusal(); } catch (_) {}
    if (refusal) { log("start refused by policy", { refusal: safe(refusal) }); refresh(); return { ok: false, why: "policy" }; }
    const token = {};
    S.pendingStart = token;
    S.hiddenUntil = Date.now() + 60000;
    refresh();
    log("hidden start requested", { source });
    let result = { ok: false };
    try {
      const opts = { startSource: "tray", activate: false, [HIDDEN]: true };
      const cp = wm.controlPanelWindow;
      if (!cp || cp.isDestroyed()) await wm.createControlPanelWindow(opts);
      if (!wm.isMeetingInputAllowed() && !(await waitFor(() => wm.isMeetingInputAllowed(), 30000))) {
        log("start abandoned: app not ready for meeting input (onboarding gate)");
        notify("Meeting recording did not start: OpenWhispr is not ready. Open it to check.");
        return (result = { ok: false, why: "not ready" });
      }
      await wm.startManualMeeting(opts);
      if (await waitFor(() => !!eng._recordingSession, 30000)) {
        result = { ok: true, noteId: eng._recordingSession.noteId };
        log("hidden start: recording live", { noteId: result.noteId });
      } else {
        log("hidden start: no recording after 30 s");
        notify("Meeting recording did not start. Open OpenWhispr to check.");
        result = { ok: false, why: "no session after 30 s" };
      }
    } catch (e) {
      log("hidden start failed", { error: String(e && e.stack || e) });
      notify("Meeting recording did not start. Open OpenWhispr to check.");
      result = { ok: false, why: String(e) };
    } finally {
      if (S.pendingStart === token) S.pendingStart = null;
      S.hiddenUntil = Math.min(S.hiddenUntil, Date.now() + 5000);
      refresh();
    }
    return result;
  };

  // Same call as the note editor's Stop button: the meeting store's stop
  // function with no arguments (reason "user"), run in the renderer that owns
  // the recording.
  const STOP_JS = `async (CHUNK) => {
    try {
      if (!CHUNK) return { ok: false, why: "meeting store chunk not found" };
      const m = await import(new URL("assets/" + CHUNK, location.href).href);
      const vals = Object.values(m);
      const store = vals.find((v) => { try { const s = v && typeof v.getState === "function" && v.getState();
        return s && "isRecording" in s && "recordingNoteId" in s && "segments" in s; } catch (_) { return false; } });
      const stops = vals.filter((v) => typeof v === "function" && /^async function \\w*\\(\\w+,\\w+=\`user\`\\)/.test(String(v))
        && String(v).includes("cancelActiveStart") && String(v).includes("meetingTranscriptionStop"));
      if (!store) return { ok: false, why: "meeting store not found" };
      if (stops.length !== 1) return { ok: false, why: "stop function candidates: " + stops.length };
      const st = store.getState();
      if (!st.isRecording) return { ok: false, why: "renderer store not recording" };
      stops[0]().catch((e) => console.warn("owtray: stop failed", e));
      return { ok: true, noteId: st.recordingNoteId };
    } catch (e) { return { ok: false, why: String(e && e.message || e) }; }
  }`;

  S.stop = async (source) => {
    const sess = eng._recordingSession;
    if (!sess) { refresh(); return { ok: false, why: "no recording" }; }
    if (S.pendingStop) return { ok: false, why: "stop already pending" };
    const token = {};
    S.pendingStop = token;
    refresh();
    timer(() => { if (S.pendingStop === token) { S.pendingStop = null; log("stop still pending after 45 s; label reset"); refresh(); } }, 45000);
    log("stop requested", { source, noteId: sess.noteId });
    const wc = sess.ownerWebContents;
    let res = null;
    try {
      if (!wc || wc.isDestroyed()) throw new Error("owner renderer gone");
      const name = chunk(/^versionedIntro-[\w-]+\.js$/);
      res = await Promise.race([
        wc.executeJavaScript("(" + STOP_JS + ")(" + JSON.stringify(name) + ")", true),
        new Promise((r) => timer(() => r({ ok: false, why: "renderer timeout" }), 8000)),
      ]);
    } catch (e) { res = { ok: false, why: String(e && e.message || e) }; }
    if (res && res.ok) { log("stop sent via in-app Stop path", res); return { ok: true, via: "store-stop", noteId: res.noteId }; }
    log("in-app Stop path unavailable; falling back to the app's auto-end stop", { why: res && res.why });
    try {
      if (!wc || wc.isDestroyed()) throw new Error("owner renderer gone");
      wc.send("meeting-auto-end-requested", { sessionId: sess.sessionId, reason: "tray" });
      return { ok: true, via: "auto-end-fallback" };
    } catch (e) {
      log("stop failed", { error: String(e) });
      if (S.pendingStop === token) S.pendingStop = null;
      refresh();
      notify("Could not stop the meeting recording from the menu bar. Open OpenWhispr and press Stop.");
      return { ok: false, why: String(e) };
    }
  };

  S.uninstall = (why) => {
    S.active = false;
    for (const t of S.timers) clearTimeout(t);
    S.timers.clear();
    for (const r of S.restores.reverse()) { try { r(); } catch (e) { log("restore step threw", { error: String(e) }); } }
    S.restores = [];
    if (globalThis[KEY] === S) delete globalThis[KEY];
    log("uninstalled", { why });
    refresh();
  };

  globalThis[KEY] = S;
  refresh();
  log("installed", { payloadVersion: PAYLOAD_VERSION, version, recording: !!eng._recordingSession });
  return { ok: true, payloadVersion: PAYLOAD_VERSION, version, recording: !!eng._recordingSession };
}
