"""
cline_profiles.py -- use clinemin's own saved browser profiles from Python, so
runbatch.py signs in nowhere new: a site you are logged into in clinemin is
logged in here too.

Mirrors sdk/packages/llms/src/providers/vendors/tool-pipeline/browser-profiles.ts
and browser-path.ts:
  profile dir   ~/.cline/<provider>/profile                    (profile "default")
                ~/.cline/<provider>/profiles/<name>/profile    (named profiles)
  debug port    stock port + session shift + portOffset * 10   (portOffset from
                ~/.cline/browser-profiles.json; session shift as clinemin's
                sessionPortShift: (Windows session id - 1) * 1000 for id > 1,
                (RDP sessions only; the console keeps stock ports),
                override with CLINE_BROWSER_SESSION_PORT_SHIFT)
  browser       Chrome, Edge, Brave, Chromium (first found), or RUNBATCH_BROWSER

Profile: RUNBATCH_PROFILE, else the profile clinemin has active.

If clinemin already has that profile's browser open (its DevToolsActivePort
answers), the scripts attach to it and work in a NEW TAB they close afterwards,
instead of starting a second browser on the same profile.
"""
import json
import os
import pathlib
import subprocess
import sys
import urllib.request

HOME = pathlib.Path.home()
CLINE = HOME / ".cline"
PORT_STEP, SESSION_PORT_STEP = 10, 1000
WINDOWS = sys.platform == "win32"

# short name -> (clinemin provider id, stock debug port); WEB_PROVIDER_BROWSERS
PROVIDERS = {
    "deepseek": ("deepseek-web-v2", 9222),
    "qwen": ("qwen-web", 9223),
    "chatgpt": ("chatgpt-web", 9224),
    "claude": ("claude-web", 9225),
    "gemini": ("gemini-web", 9226),
    "kimi": ("kimi-web", 9227),
    "grok": ("grok-web", 9228),
    "copilot": ("copilot-web", 9229),
}


def _store():
    f = os.environ.get("CLINE_BROWSER_PROFILES_FILE") or str(CLINE / "browser-profiles.json")
    try:
        return json.load(open(f, encoding="utf-8"))
    except Exception:
        return {}


def profile_name():
    return os.environ.get("RUNBATCH_PROFILE") or _store().get("active") or "default"


def _session_shift():
    v = os.environ.get("CLINE_BROWSER_SESSION_PORT_SHIFT", "").strip()
    if v:
        return int(v) if v.isdigit() else 0
    if not WINDOWS:
        return 0
    try:
        out = subprocess.run(["tasklist", "/FI", f"PID eq {os.getpid()}", "/FO", "CSV", "/NH"],
                             capture_output=True, text=True, timeout=5).stdout
        fields = out.strip().split('","')
        sid = int(fields[3])
        # The console keeps stock ports whatever its id (it is often not 1).
        if fields[2].lower() == "console":
            return 0
        return ((sid - 1) % 50) * SESSION_PORT_STEP if sid > 1 else 0
    except Exception:
        return 0


def resolve(short):
    """(profile_dir, debug_port) of clinemin's profile for this site."""
    provider, port = PROVIDERS[short]
    name = profile_name()
    base = CLINE / provider
    if name == "default":
        return base / "profile", port + _session_shift()
    entry = next((p for p in _store().get("profiles", []) if p.get("name") == name), {})
    return (base / "profiles" / name / "profile",
            port + _session_shift() + int(entry.get("portOffset", 0)) * PORT_STEP)


def find_browser():
    env = os.environ.get("RUNBATCH_BROWSER")
    if env:
        return env
    roots = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
    win = lambda v, p, exe: [os.path.join(r, v, p, "Application", exe) for r in roots if r]
    for path in (win("Google", "Chrome", "chrome.exe")
                 + ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                    "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"]
                 + win("Microsoft", "Edge", "msedge.exe")
                 + ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                    "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"]
                 + win("BraveSoftware", "Brave-Browser", "brave.exe")
                 + ["/usr/bin/brave-browser", "/usr/bin/chromium", "/usr/bin/chromium-browser"]):
        if os.path.exists(path):
            return path
    raise RuntimeError("no Chrome/Edge/Brave/Chromium found -- set RUNBATCH_BROWSER")


def running(profile_dir, port):
    """True if a browser already serves this profile on `port` (clinemin's)."""
    try:
        p = (pathlib.Path(profile_dir) / "DevToolsActivePort").read_text().split()[0]
        if int(p) != port:
            return False
        urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=2).read()
        return True
    except Exception:
        return False


# --- process helpers that work on Windows too ---------------------------------

def popen_group():
    """Popen kwargs that put the child in its own process group."""
    return ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if WINDOWS
            else {"start_new_session": True})


def kill_tree(proc):
    if proc is None or proc.poll() is not None:
        return
    try:
        if WINDOWS:
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, timeout=20)
        else:
            import signal
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=10)
            except Exception:
                os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        pass


class FileLock:
    """One run per profile at a time (flock on POSIX, msvcrt on Windows)."""

    def __init__(self, path):
        self.path = str(path)

    def __enter__(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        self.f = open(self.path, "a+")
        if WINDOWS:
            import msvcrt
            import time
            while True:
                try:
                    self.f.seek(0)
                    msvcrt.locking(self.f.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    time.sleep(1)
        else:
            import fcntl
            fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        try:
            if WINDOWS:
                import msvcrt
                self.f.seek(0)
                msvcrt.locking(self.f.fileno(), msvcrt.LK_UNLCK, 1)
        except Exception:
            pass
        self.f.close()
