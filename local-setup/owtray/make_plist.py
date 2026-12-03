#!/usr/bin/env python3
"""Write ~/Library/LaunchAgents/com.owtray.agent.plist for the current user."""
import os, plistlib
from pathlib import Path
H = Path.home()
B = H / ".local/share/owtray"
pl = {
    "Label": "com.owtray.agent",
    "ProgramArguments": ["/usr/bin/python3", "-I", str(B / "owtray_inject.py"), "run"],
    "EnvironmentVariables": {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": str(H),
                             "LANG": "en_US.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"},
    "StartInterval": 30,    # re-inject within ~30 s of an app (re)start; an idle run does nothing
    "RunAtLoad": True,
    "ProcessType": "Background",
    "LowPriorityIO": True,
    "Nice": 5,
    "StandardOutPath": str(B / "launchd.out.log"),
    "StandardErrorPath": str(B / "launchd.err.log"),
}
out = H / "Library/LaunchAgents/com.owtray.agent.plist"
out.parent.mkdir(parents=True, exist_ok=True)
with open(out, "wb") as f:
    plistlib.dump(pl, f)
os.chmod(out, 0o644)
print(out)
