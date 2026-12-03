#!/usr/bin/env python3
"""Write ~/Library/LaunchAgents/com.owminutes.agent.plist. Extra args are appended to `owminutes.py run` (tests only).

If NODE_EXTRA_CA_CERTS is set in the environment this runs in (or "extra_ca_certs" in
~/.local/share/owminutes/config.json) and names an existing file, it is passed to the job,
for networks that inspect TLS with their own root CA.
"""
import json, os, plistlib, sys
from pathlib import Path
H = Path.home()
B = H / ".local/share/owminutes"
DB = H / "Library/Application Support/open-whispr/transcriptions.db"
env = {"PATH": "%s/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin" % H, "HOME": str(H),
       "LANG": "en_US.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"}
ca = os.environ.get("NODE_EXTRA_CA_CERTS", "")
if not ca:
    try:
        ca = str(json.loads((B / "config.json").read_text()).get("extra_ca_certs") or "")
    except (OSError, ValueError, AttributeError):
        ca = ""
if ca and Path(ca).expanduser().is_file():
    env["NODE_EXTRA_CA_CERTS"] = str(Path(ca).expanduser())
pl = {
    "Label": "com.owminutes.agent",
    "ProgramArguments": ["/usr/bin/python3", "-I", str(B / "owminutes.py"), "run"] + sys.argv[1:],
    "WorkingDirectory": str(B / "empty-cwd"),
    "EnvironmentVariables": env,
    "WatchPaths": [str(DB), str(DB) + "-wal"],
    "StartInterval": 120,   # idle runs are cheap (no network); minutes ~90-210 s after a meeting ends
    "ThrottleInterval": 60,
    "RunAtLoad": True,
    "ProcessType": "Background",
    "LowPriorityIO": True,
    "Nice": 5,
    "StandardOutPath": str(B / "owminutes.launchd.log"),
    "StandardErrorPath": str(B / "owminutes.launchd.log"),
}
out = H / "Library/LaunchAgents/com.owminutes.agent.plist"
(B / "empty-cwd").mkdir(parents=True, exist_ok=True)
out.parent.mkdir(parents=True, exist_ok=True)
with open(out, "wb") as f:
    plistlib.dump(pl, f)
os.chmod(out, 0o644)
print(out)
