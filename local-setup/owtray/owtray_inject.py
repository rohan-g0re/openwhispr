#!/usr/bin/python3 -I
"""owtray injector: adds hidden Start/Stop meeting recording to OpenWhispr's tray.

Runs as a per-user LaunchAgent (com.owtray.agent). Each run:
  1. finds the running OpenWhispr main process (no app files are modified),
  2. skips if this exact process (pid + start time) was already injected,
  3. checks the app version and that nothing else holds the inspector port,
  4. sends SIGUSR1 so the main process opens its Node inspector on 127.0.0.1:9229
     (Electron's EnableNodeCliInspectArguments fuse is on in this build),
  5. runs owtray_payload.js in the main process via the Chrome DevTools Protocol,
  6. closes the inspector again from inside the app and verifies the port is closed.

Stdlib only (system Python 3.9). Never uses sudo. Never reads cli-bridge.json.
Usage:
  owtray_inject.py run           # what the LaunchAgent runs (inject if needed)
  owtray_inject.py run --force   # inject even if the state file says done
  owtray_inject.py status        # print state + whether the inspector port is open
  owtray_inject.py call <expr>   # dev: evaluate a JS expression on the owtray API
  owtray_inject.py uninject      # remove the tray changes from the running app
"""
import base64
import hashlib
import json
import os
import plistlib
import re
import signal
import socket
import struct
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "owtray.log")
STATE = os.path.join(HERE, "state.json")
PAYLOAD = os.path.join(HERE, "owtray_payload.js")
PAUSE_FILE = os.path.join(HERE, "PAUSED")
CONFIG = os.path.join(HERE, "config.json")

INSPECT_HOST = "127.0.0.1"
INSPECT_PORT = 9229
APP_EXEC_SUFFIX = ".app/Contents/MacOS/OpenWhispr"
BUNDLE_ID = "com.gizmolabs.openwhispr"
# Versions whose internals were read and live-tested. Others are attempted only
# if config.json allows it; the payload's own structural checks still apply.
TESTED_VERSIONS = {"1.12.2"}
MIN_UPTIME_S = 25          # let the app finish starting before touching it
LOG_MAX_BYTES = 512 * 1024


# ---------------------------------------------------------------- logging
def log(msg, **kv):
    line = time.strftime("%Y-%m-%d %H:%M:%S") + " [inject] " + msg
    if kv:
        line += " " + json.dumps(kv, sort_keys=True, default=str)
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > LOG_MAX_BYTES:
            os.replace(LOG, LOG + ".1")
        with open(LOG, "a") as f:
            f.write(line + "\n")
    except OSError:
        pass
    if sys.stdout.isatty():
        print(line)


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2, sort_keys=True)
    os.replace(tmp, path)


# ---------------------------------------------------------------- process discovery
def find_main_process():
    """Return (pid, start_string, exec_path) of the OpenWhispr main process, or None."""
    out = subprocess.run(["/bin/ps", "-axww", "-o", "pid=,etime=,command="],
                         capture_output=True, text=True).stdout
    found = []
    for line in out.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3:
            continue
        pid, etime, cmd = parts
        exe = cmd.split(" --", 1)[0].strip()
        if exe.endswith(APP_EXEC_SUFFIX) and "--type=" not in cmd and "Helper" not in exe:
            found.append((int(pid), etime, exe))
    if not found:
        return None
    if len(found) > 1:
        log("more than one OpenWhispr main process; using the oldest", procs=found)
        found.sort(key=lambda p: etime_seconds(p[1]), reverse=True)
    pid, etime, exe = found[0]
    lstart = subprocess.run(["/bin/ps", "-o", "lstart=", "-p", str(pid)],
                            capture_output=True, text=True).stdout.strip()
    return pid, lstart, exe, etime_seconds(etime)


def etime_seconds(etime):
    # [[dd-]hh:]mm:ss
    days = 0
    if "-" in etime:
        d, etime = etime.split("-", 1)
        days = int(d)
    nums = [int(x) for x in etime.split(":")]
    while len(nums) < 3:
        nums.insert(0, 0)
    h, m, s = nums
    return days * 86400 + h * 3600 + m * 60 + s


def bundle_info(exe):
    contents = exe[: -len("/MacOS/OpenWhispr")]
    with open(os.path.join(contents, "Info.plist"), "rb") as f:
        info = plistlib.load(f)
    return info.get("CFBundleShortVersionString"), info.get("CFBundleIdentifier")


def port_open(port=INSPECT_PORT):
    s = socket.socket()
    s.settimeout(0.5)
    try:
        s.connect((INSPECT_HOST, port))
        return True
    except OSError:
        return False
    finally:
        s.close()


def port_owner(port=INSPECT_PORT):
    out = subprocess.run(["/usr/sbin/lsof", "-nP", "-iTCP:%d" % port, "-sTCP:LISTEN", "-Fp"],
                         capture_output=True, text=True).stdout
    pids = [int(l[1:]) for l in out.splitlines() if l.startswith("p")]
    return pids


# ---------------------------------------------------------------- minimal websocket + CDP
class WS:
    def __init__(self, url, timeout=10):
        assert url.startswith("ws://")
        hostport, path = url[5:].split("/", 1)
        host, port = hostport.split(":")
        if host not in ("127.0.0.1", "localhost"):
            raise RuntimeError("refusing non-loopback inspector url")
        self.sock = socket.create_connection((host, int(port)), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        req = ("GET /%s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n") % (path, hostport, key)
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("websocket handshake: connection closed")
            buf += chunk
        head, self.rest = buf.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise RuntimeError("websocket handshake failed: %r" % head[:80])
        expect = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
        if expect not in head:
            raise RuntimeError("websocket accept mismatch")

    def _recv_exact(self, n):
        while len(self.rest) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("websocket closed")
            self.rest += chunk
        out, self.rest = self.rest[:n], self.rest[n:]
        return out

    def send_frame(self, payload, opcode=1):
        if isinstance(payload, str):
            payload = payload.encode()
        hdr = bytes([0x80 | opcode])
        n = len(payload)
        if n < 126:
            hdr += bytes([0x80 | n])
        elif n < 65536:
            hdr += bytes([0x80 | 126]) + struct.pack(">H", n)
        else:
            hdr += bytes([0x80 | 127]) + struct.pack(">Q", n)
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(hdr + mask + masked)

    def recv_message(self):
        data = b""
        while True:
            b1, b2 = self._recv_exact(2)
            fin, opcode = b1 & 0x80, b1 & 0x0F
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._recv_exact(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._recv_exact(8))[0]
            if b2 & 0x80:
                m = self._recv_exact(4)
                body = bytes(b ^ m[i % 4] for i, b in enumerate(self._recv_exact(n)))
            else:
                body = self._recv_exact(n)
            if opcode == 9:
                self.send_frame(body, 10)
                continue
            if opcode == 8:
                raise RuntimeError("websocket closed by peer")
            if opcode in (0, 1, 2):
                data += body
                if fin:
                    return data.decode("utf-8", "replace")

    def close(self):
        try:
            self.send_frame(b"\x03\xe8", 8)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class CDP:
    def __init__(self, ws):
        self.ws = ws
        self.next_id = 0

    def call(self, method, params=None, timeout=20):
        self.next_id += 1
        mid = self.next_id
        self.ws.send_frame(json.dumps({"id": mid, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while time.time() < deadline:
            msg = json.loads(self.ws.recv_message())
            if msg.get("id") == mid:
                if "error" in msg:
                    raise RuntimeError("%s failed: %s" % (method, msg["error"]))
                return msg.get("result", {})
        raise RuntimeError("%s timed out" % method)

    def evaluate(self, expr, await_promise=False, by_value=True):
        r = self.call("Runtime.evaluate", {"expression": expr, "returnByValue": by_value,
                                            "awaitPromise": await_promise})
        if r.get("exceptionDetails"):
            raise RuntimeError("evaluate threw: %s" % describe_exc(r["exceptionDetails"]))
        return r["result"]

    def call_on(self, object_id, fn_source, args=None, await_promise=False):
        r = self.call("Runtime.callFunctionOn", {
            "objectId": object_id, "functionDeclaration": fn_source,
            "arguments": [{"value": a} for a in (args or [])],
            "returnByValue": True, "awaitPromise": await_promise}, timeout=40)
        if r.get("exceptionDetails"):
            raise RuntimeError("callFunctionOn threw: %s" % describe_exc(r["exceptionDetails"]))
        return r["result"].get("value")


def describe_exc(d):
    ex = d.get("exception") or {}
    return ex.get("description") or d.get("text") or str(d)[:300]


def open_inspector(pid, timeout=8):
    """SIGUSR1 the app, wait for 127.0.0.1:9229 to be owned by that pid, return ws url."""
    os.kill(pid, signal.SIGUSR1)
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.25)
        if port_open() and pid in port_owner():
            break
    else:
        raise RuntimeError("inspector did not open on %s:%d after SIGUSR1" % (INSPECT_HOST, INSPECT_PORT))
    with urllib.request.urlopen("http://%s:%d/json/list" % (INSPECT_HOST, INSPECT_PORT), timeout=3) as r:
        targets = json.load(r)
    if not targets:
        raise RuntimeError("inspector lists no targets")
    return targets[0]["webSocketDebuggerUrl"]


def close_inspector(cdp, pid):
    """Ask the app to close its inspector, drop our socket, verify the port closed."""
    try:
        cdp.evaluate("setTimeout(() => { try { process.mainModule.require('inspector').close(); } "
                     "catch (e) {} }, 300); 'scheduled'")
    except Exception as e:  # noqa: BLE001
        log("close_inspector: evaluate failed", error=str(e))
    cdp.ws.close()
    for _ in range(40):
        time.sleep(0.25)
        if not port_open():
            return True
    return False


def with_app(fn):
    """Open the inspector on the running app, run fn(cdp, info), always close it again."""
    proc = find_main_process()
    if not proc:
        raise RuntimeError("OpenWhispr is not running")
    pid, lstart, exe, uptime = proc
    if port_open():
        raise RuntimeError("port %d already open (owner pids %s); not touching it" % (INSPECT_PORT, port_owner()))
    url = open_inspector(pid)
    cdp = CDP(WS(url))
    try:
        return fn(cdp, {"pid": pid, "lstart": lstart, "exe": exe, "uptime": uptime})
    finally:
        closed = close_inspector(cdp, pid)
        log("inspector closed" if closed else "WARNING: inspector port still open after close()",
            pid=pid)


# ---------------------------------------------------------------- payload delivery
def payload_version():
    """PAYLOAD_VERSION of the payload on disk, so an updated payload is re-injected."""
    try:
        with open(PAYLOAD) as f:
            m = re.search(r"const PAYLOAD_VERSION = (\d+);", f.read())
        return int(m.group(1)) if m else None
    except OSError:
        return None


def tray_instances(cdp):
    proto = cdp.evaluate("process.mainModule.require('./src/helpers/tray').prototype", by_value=False)
    arr = cdp.call("Runtime.queryObjects", {"prototypeObjectId": proto["objectId"]})["objects"]
    return arr["objectId"]


def run_payload(cdp, op, extra=None):
    with open(PAYLOAD) as f:
        src = f.read()
    arr_id = tray_instances(cdp)
    cfg = {"op": op, "logPath": LOG, "testedVersions": sorted(TESTED_VERSIONS),
           "allowUntested": bool(load_json(CONFIG, {}).get("allowUntestedVersions", False))}
    if extra:
        cfg.update(extra)
    return cdp.call_on(arr_id, src, [cfg], await_promise=True)


# ---------------------------------------------------------------- commands
def cmd_run(force=False):
    if os.path.exists(PAUSE_FILE):
        return 0
    proc = find_main_process()
    if not proc:
        return 0
    pid, lstart, exe, uptime = proc
    key = "%d|%s" % (pid, lstart)
    state = load_json(STATE, {})
    if not force and state.get("injectedKey") == key and (
            state.get("refused") or state.get("payloadVersion") == payload_version()):
        return 0
    if uptime < MIN_UPTIME_S:
        return 0
    try:
        version, bundle_id = bundle_info(exe)
    except Exception as e:  # noqa: BLE001
        log("cannot read app Info.plist; not injecting", error=str(e))
        return 1
    if bundle_id != BUNDLE_ID:
        log("unexpected bundle id; not injecting", bundle_id=bundle_id)
        return 1
    allow_untested = bool(load_json(CONFIG, {}).get("allowUntestedVersions", False))
    if version not in TESTED_VERSIONS and not allow_untested:
        if state.get("skippedKey") != key:
            log("app version not tested with owtray; not injecting (set allowUntestedVersions "
                "in config.json to try anyway)", version=version, pid=pid)
            state["skippedKey"] = key
            save_json(STATE, state)
        return 0
    # Back off after repeated failures on the same process: 3 tries, then every 30 min.
    fails = state.get("failures", {})
    if fails.get("key") == key and fails.get("count", 0) >= 3 and time.time() - fails.get("last", 0) < 1800:
        return 0
    if port_open():
        log("inspector port already in use; not injecting", owners=port_owner())
        return 1
    log("injecting", pid=pid, version=version, uptime_s=uptime)
    try:
        result = with_app(lambda cdp, info: run_payload(cdp, "install", {"expectVersion": version}))
    except Exception as e:  # noqa: BLE001
        log("inject failed", error=str(e))
        c = fails.get("count", 0) + 1 if fails.get("key") == key else 1
        state["failures"] = {"key": key, "count": c, "last": time.time()}
        save_json(STATE, state)
        return 1
    log("payload result", result=result)
    if isinstance(result, dict) and result.get("ok"):
        state.update({"injectedKey": key, "injectedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
                      "version": version, "payloadVersion": result.get("payloadVersion")})
        state.pop("failures", None)
        state.pop("refused", None)
    elif isinstance(result, dict) and result.get("retry"):
        pass  # app not ready yet; try next tick
    else:
        # Structural check failed: the payload changed nothing. Do not retry this process.
        state.update({"injectedKey": key, "refused": result,
                      "injectedAt": time.strftime("%Y-%m-%d %H:%M:%S")})
    save_json(STATE, state)
    return 0


def cmd_simple(op, extra=None):
    result = with_app(lambda cdp, info: run_payload(cdp, op, extra))
    print(json.dumps(result, indent=2, default=str))
    if op == "uninstall":
        state = load_json(STATE, {})
        state.pop("injectedKey", None)
        save_json(STATE, state)
    return 0


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "run"
    if cmd == "run":
        return cmd_run(force="--force" in argv)
    if cmd == "status":
        proc = find_main_process()
        print(json.dumps({"app": proc, "state": load_json(STATE, {}), "paused": os.path.exists(PAUSE_FILE),
                          "inspectorPortOpen": port_open()}, indent=2, default=str))
        return 0
    if cmd == "uninject":
        return cmd_simple("uninstall")
    if cmd == "info":
        return cmd_simple("info")
    if cmd == "call":
        return cmd_simple("call", {"expr": argv[2]})
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
