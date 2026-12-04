// owtray payload. Runs inside OpenWhispr's main process via Runtime.callFunctionOn,
// with `this` = array of live TrayManager instances and one argument `cfg`.
// Ops: install | uninstall | info | call. It changes nothing unless every check passes.
async function owtrayPayload(cfg) {
  const PAYLOAD_VERSION = 2;
  const KEY = Symbol.for("owtray");
  const HIDDEN = Symbol.for("owtray.hiddenStart");
  const req = (m) => process.mainModule.require(m);
  const fs = req("fs");
  const path = req("path");
  const { app, Notification } = req("electron");
  const crypto = req("crypto");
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
      popupFeature: !!(prev && prev.popupEnabled), popupOpen: !!(wm && wm.notificationWindow && !wm.notificationWindow.isDestroyed()),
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

  // Popup ("meeting detected" card) internals. Optional: if any is missing the
  // popup is left exactly as the app draws it and only the tray part installs.
  const popupMissing = [];
  for (const n of ["showMeetingNotification", "dismissMeetingNotification", "isMeetingNotificationOwner"])
    if (typeof wm[n] !== "function") popupMissing.push("windowManager." + n);
  if (typeof eng.handleNotificationResponse !== "function") popupMissing.push("engine.handleNotificationResponse");
  if (!("notificationWindow" in wm) || !("_meetingNotificationOwner" in wm)) popupMissing.push("windowManager.notificationWindow/_meetingNotificationOwner");
  if (popupMissing.length) log("popup internals differ; 'Start meeting' button not added (tray part still installs)", { missing: popupMissing });

  // ------------------------------------------------------------------ state
  const S = {
    payloadVersion: PAYLOAD_VERSION, version, logPath, tm, wm, eng, active: true,
    pendingStart: null, pendingStop: null, hiddenUntil: 0, snapSkipped: false,
    popupEnabled: popupMissing.length === 0, popupHidden: null,
    popupNonce: crypto.randomBytes(16).toString("hex"), popupWins: new Map(),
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
    // A popup "Start meeting" click runs the app's own Take notes path, which
    // opens the panel with plain options; while that click is in flight the
    // panel is created or kept hidden exactly as for a tray start.
    if (S.popupHidden && !(opts && opts[HIDDEN])) {
      opts = Object.assign({}, opts, { activate: false, [HIDDEN]: true });
      log("popup start: panel kept hidden");
    }
    const p = orig.call(this, opts);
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

  // ------------------------------------------------------------------ popup: "Start meeting" button
  // Runs in the popup's renderer (main world, where the preload's electronAPI
  // lives). Adds one pill next to "Take notes", styled with that button's own
  // classes, and keeps it there across React re-renders. A click calls the same
  // IPC as Take notes ("start", with the linked note if there is one) plus a
  // per-install token, so main runs the identical start with windows hidden.
  const POPUP_JS = `(NONCE, LABEL) => {
    const K = "__owtrayPopup", ID = "owtray-start-meeting";
    const prev = window[K];
    if (prev && prev.nonce === NONCE) { prev.ensure(); return { ok: true, already: true }; }
    if (prev) { try { prev.teardown(); } catch (_) {} }
    const st = { nonce: NONCE, busy: false, gone: false, obs: null };
    const api = () => window.electronAPI || {};
    const find = () => {
      const card = document.querySelector('[data-meeting-region="card"]');
      const compound = card && card.querySelector(".meeting-folder-compound");
      const take = compound && compound.querySelector(":scope > button");
      return compound && take && compound.parentElement ? { compound, take, row: compound.parentElement } : null;
    };
    const setLabel = (b, t) => { if (b.textContent !== t) b.textContent = t; };
    const ensure = () => {
      if (st.gone) return false;
      const r = find();
      let wrap = document.getElementById(ID);
      if (!r) return false;
      if (!wrap || wrap.parentElement !== r.row || wrap.nextElementSibling !== r.compound) {
        if (wrap) wrap.remove();
        wrap = document.createElement("div");
        wrap.id = ID;
        wrap.className = String(r.compound.className).split(/\\s+/).filter((c) => c && c !== "meeting-folder-compound").join(" ");
        const b = document.createElement("button");
        b.type = "button";
        b.className = r.take.className;
        b.textContent = LABEL;
        b.addEventListener("click", (e) => { e.stopPropagation(); click(b); });
        wrap.appendChild(b);
        r.row.insertBefore(wrap, r.compound);
      }
      const b = wrap.firstElementChild;
      const dis = st.busy || !!r.take.disabled;
      if (b.disabled !== dis) b.disabled = dis;
      return true;
    };
    const click = async (b) => {
      if (st.busy) return;
      st.busy = true; setLabel(b, "Starting…"); ensure();
      let res = null;
      try {
        const data = await api().getMeetingNotificationData();
        if (!data || !data.detectionId) throw new Error("no prompt data");
        const opts = {};
        try {
          const d = await api().getMeetingNotificationDestination();
          if (d && d.success === true && d.value && d.value.existingNote) opts.existingNote = d.value.existingNote;
        } catch (_) {}
        opts.owtrayHidden = NONCE;
        res = await api().meetingNotificationRespond(data.detectionId, "start", opts);
      } catch (e) { res = { success: false, code: String(e && e.message || e) }; }
      if (res && res.success === true) { setLabel(b, "Started"); return; }
      console.warn("owtray: popup start failed", res && res.code);
      setLabel(b, "Failed");
      setTimeout(() => { st.busy = false; setLabel(b, LABEL); if (res && /^POLICY_/.test(String(res.code))) teardown(); else ensure(); }, 2500);
    };
    const teardown = () => {
      st.gone = true;
      if (st.obs) st.obs.disconnect();
      const w = document.getElementById(ID); if (w) w.remove();
      if (window[K] === st) delete window[K];
    };
    st.ensure = ensure; st.teardown = teardown;
    st.obs = new MutationObserver(() => { try { ensure(); } catch (_) {} });
    st.obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    window[K] = st;
    return { ok: true, present: ensure() };
  }`;
  const POPUP_LABEL = "Start meeting";

  const popupRun = (wc, js) => Promise.race([
    wc.executeJavaScript(js, true),
    new Promise((r) => timer(() => r({ ok: false, why: "renderer timeout" }), 5000)),
  ]);
  const popupApply = (win, why) => {
    if (!S.active || !win || win.isDestroyed()) return;
    const owner = wm._meetingNotificationOwner;
    if (owner && owner.window === win && owner.prompt && owner.prompt.recordingRefusal) {
      log("popup: recording refused by policy for this prompt; button not added");
      return;
    }
    const wc = win.webContents;
    popupRun(wc, "(" + POPUP_JS + ")(" + JSON.stringify(S.popupNonce) + "," + JSON.stringify(POPUP_LABEL) + ")")
      .then((r) => {
        if (!r || !r.ok) { log("popup: script did not run; popup unchanged", { why, r: safe(r) }); return; }
        // The card renders after the prompt data arrives; check once it should be up.
        timer(() => {
          if (!S.active || win.isDestroyed()) return;
          popupRun(wc, "!!document.getElementById('owtray-start-meeting')").then((present) => {
            if (present) log("popup: 'Start meeting' button present", { why });
            else log("popup: card layout not found ('Take notes' button / .meeting-folder-compound); popup left unchanged", { why });
          }).catch(() => {});
        }, 2500);
      })
      .catch((e) => log("popup: inject failed; popup unchanged", { why, error: String(e && e.message || e) }));
  };
  const popupAttach = (win) => {
    if (!S.popupEnabled || !S.active || !win || win.isDestroyed() || S.popupWins.has(win)) return;
    const wc = win.webContents;
    const onLoad = () => popupApply(win, "load");
    const onClosed = () => S.popupWins.delete(win);
    wc.on("did-finish-load", onLoad); // also re-applies after a reload
    win.once("closed", onClosed);
    S.popupWins.set(win, { wc, onLoad, onClosed });
    if (!wc.isLoading()) popupApply(win, "existing");
  };

  if (S.popupEnabled) {
    override(wm, "showMeetingNotification", (orig) => function () {
      const p = orig.apply(this, arguments);
      // The original creates its BrowserWindow synchronously before its first await.
      try { popupAttach(this.notificationWindow); } catch (e) { log("popup attach threw", { error: String(e) }); }
      return p;
    });

    override(eng, "handleNotificationResponse", (orig) => function (detectionId, action, options, owner) {
      if (!options || typeof options !== "object" || !("owtrayHidden" in options)) return orig.apply(this, arguments);
      const clean = Object.assign({}, options);
      delete clean.owtrayHidden;
      if (!S.active || options.owtrayHidden !== S.popupNonce || action !== "start") {
        log("popup start ignored (stale token or action)", { action });
        return Promise.resolve({ success: false, code: "INVALID_REQUEST" });
      }
      // Take notes already in flight on this card: join it, nothing to hide.
      if (owner && owner.responsePromise) return orig.call(this, detectionId, action, clean, owner);
      const token = {};
      S.popupHidden = token;
      if (!S.pendingStart) S.pendingStart = token;
      S.hiddenUntil = Date.now() + 60000;
      refresh();
      log("popup start requested (Take notes path, windows hidden)");
      let p;
      try { p = orig.call(this, detectionId, action, clean, owner); } catch (e) { p = Promise.reject(e); }
      return Promise.resolve(p).then((res) => {
        const ok = !!(res && res.success);
        log(ok ? "popup start: note opened hidden; recording starting" : "popup start failed", ok ? undefined : { code: res && res.code });
        if (ok && !eng._recordingSession) {
          waitFor(() => !!eng._recordingSession, 30000).then((live) => {
            if (live) log("popup start: recording live", { noteId: eng._recordingSession.noteId });
            else { log("popup start: no recording after 30 s"); notify("Meeting recording did not start. Open OpenWhispr to check."); }
            if (S.pendingStart === token) { S.pendingStart = null; refresh(); }
          });
        } else if (S.pendingStart === token) S.pendingStart = null;
        if (!ok) S.hiddenUntil = 0;
        return res;
      }, (e) => {
        log("popup start threw", { error: String(e && e.stack || e) });
        if (S.pendingStart === token) S.pendingStart = null;
        S.hiddenUntil = 0;
        return { success: false, code: "START_FAILED" };
      }).finally(() => {
        if (S.popupHidden === token) S.popupHidden = null;
        refresh();
      });
    });

    // A popup already on screen when this payload installs.
    try { popupAttach(wm.notificationWindow); } catch (e) { log("popup attach threw", { error: String(e) }); }
  }

  const popupDetachAll = () => {
    for (const [win, h] of S.popupWins) {
      try { h.wc.removeListener("did-finish-load", h.onLoad); win.removeListener("closed", h.onClosed); } catch (_) {}
      try { if (!win.isDestroyed()) h.wc.executeJavaScript("window.__owtrayPopup && window.__owtrayPopup.teardown(); true", true).catch(() => {}); } catch (_) {}
    }
    S.popupWins.clear();
  };

  S.uninstall = (why) => {
    S.active = false;
    popupDetachAll();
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
