"""
deepseek_browser.py -- ask DeepSeek through the real chat.deepseek.com page in
a saved, logged-in Edge profile (the "web way", like clinemin's deepseek-web-v2),
so no userToken has to be copied by hand.

    python lib/deepseek_browser.py login      # one-time: sign in in the window
    python lib/deepseek_browser.py test       # one small question, headless
    python lib/deepseek_browser.py ask < prompt.txt

From code:
    with DeepSeekBrowser() as ds:
        text = ds.ask(prompt)      # raises NotLoggedIn / RateLimited
"""

import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import paste_attach as pa  # noqa: E402  (long documents as a pasted file)
import cline_profiles as cp  # noqa: E402  (clinemin's saved profiles, ports, browser)

PROFILE, PORT = cp.resolve("deepseek")   # clinemin deepseek-web-v2 profile
LOCK = pathlib.Path(str(PROFILE) + ".runbatch.lock")  # one run at a time
VENV_PY = os.environ.get("RUNBATCH_PYTHON", sys.executable)  # a python with playwright
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/153.0.0.0 Safari/537.36 Edg/153.0.0.0")
# Keep a covered / background chat window painting and its timers running
# (2026-12-02: with two runs open, a covered Kimi window never showed its input
# box). Same flags as clinemin's provider launch (commit bd59fe406).
KEEP_AWAKE = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding",
              "--disable-backgrounding-occluded-windows",
              "--disable-features=CalculateNativeWinOcclusion"]
URL = "https://chat.deepseek.com/"
COMPOSER = "textarea"
# Visible window by default (user 2026-11-25: headless may be what gets the
# accounts logged out / noticed). WEB_LLM_HEADLESS=1, or no screen, -> headless.
HEADLESS = os.environ.get("WEB_LLM_HEADLESS") == "1" or (
    not cp.WINDOWS and sys.platform != "darwin" and not os.environ.get("DISPLAY"))


# Login checks ask an ordinary question, never "reply with exactly ..." (user
# 2026-11-17: robotic test prompts could get the account flagged).
MAX_PROMPT = 15000
TEST_QUESTIONS = [
    "In one or two sentences, why do bond prices fall when interest rates rise?",
    "What is the difference between revenue and profit, briefly?",
    "Briefly, what does a central bank do when inflation is too high?",
    "In a sentence or two, what is a dividend?",
    "Why do companies issue new shares? Keep it short.",
]


class NotLoggedIn(Exception):
    pass


class RateLimited(Exception):
    pass


def parse_sse(body):
    """Answer text from a chat/completion SSE body (reasoning dropped)."""
    text, thinking, event, hints = [], False, None, []

    def frag(f):
        nonlocal thinking
        t = str((f or {}).get("type", "")).upper()
        if t == "THINK":
            thinking = True
        elif t in ("ANSWER", "RESPONSE"):
            thinking = False
        if isinstance(f, dict) and isinstance(f.get("content"), str):
            emit(f["content"])

    def emit(s):
        s = s.replace("FINISHED", "")
        if s and not thinking:
            text.append(s)

    for line in body.splitlines():
        s = line.strip()
        if s.startswith("event:"):
            event = s[6:].strip()
            continue
        if not s.startswith("data:"):
            continue
        payload = s[5:].strip()
        if not payload or payload == "[DONE]":
            event = None
            continue
        try:
            j = json.loads(payload)
        except ValueError:
            event = None
            continue
        if event == "hint":
            if j.get("type") == "error":
                hints.append(payload)
        elif isinstance(j, dict):
            p, v = j.get("p"), j.get("v")
            if isinstance(v, dict) and isinstance(v.get("response"), dict):
                r = v["response"]
                if r.get("thinking_enabled") is True:
                    thinking = True
                elif r.get("thinking_enabled") is False:
                    thinking = False
                for f in r.get("fragments") or []:
                    frag(f)
            if p == "response/fragments":
                for f in (v if isinstance(v, list) else [v]):
                    frag(f)
            if isinstance(v, str):
                emit(v)
        event = None
    return "".join(text), hints


def _file_statuses(value, out):
    """Every {"id": "file-...", "status": ...} anywhere in a file API reply."""
    if isinstance(value, list):
        for v in value:
            _file_statuses(v, out)
    elif isinstance(value, dict):
        if str(value.get("id", "")).startswith("file-") and isinstance(value.get("status"), str):
            out[value["id"]] = value["status"]
        for v in value.values():
            _file_statuses(v, out)


def _ask_once(prompt, timeout, temporary=False):
    env = {**os.environ, "WEB_LLM_TEMPORARY": "1" if temporary else "0"}
    p = subprocess.Popen([VENV_PY, os.path.abspath(__file__), "ask"], env=env,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf-8", **cp.popen_group())
    try:
        out, err = p.communicate(prompt, timeout=timeout)
    except subprocess.TimeoutExpired:
        cp.kill_tree(p)
        p.communicate()
        return 1, "", f"deepseek: browser timeout (>{timeout}s), killed"
    return p.returncode, out, err[-300:]


# Waits before each retry. The page sometimes stalls on load or answers "too
# frequent"; a fresh browser a little later almost always works.
RETRY_WAITS = (20, 60, 120)


def ask_subprocess(prompt, timeout=900, temporary=False):
    """Run one `ask` in its own process group; on timeout kill the whole group
    (python + Edge). A stalled page, rate limit or empty reply is retried up to
    3 more times with a fresh browser; logged out (exit 2) is not. Returns
    (exit code, stdout, stderr tail). Usable from a python without playwright."""
    refusal = pa.plan("deepseek", prompt, MAX_PROMPT)[2]
    if refusal:                      # never sendable: do not retry it
        return 1, "", refusal
    code, out, err = _ask_once(prompt, timeout, temporary)
    for wait in RETRY_WAITS:
        if (code == 0 and out.strip()) or code == 2:
            break
        print(f"deepseek web: attempt failed (exit {code}: {err.strip()[-120:]}), "
              f"retrying in {wait}s", file=sys.stderr, flush=True)
        time.sleep(wait if code != 3 else wait * 2)
        code, out, err = _ask_once(prompt, timeout, temporary)
    return code, out, err


class DeepSeekBrowser:
    """A plain Edge (no Playwright automation flags, navigator.webdriver stays
    false) on PROFILE with a debug port; Playwright only attaches over CDP.
    The whole Edge process group is killed on exit."""

    def __init__(self, headless=None):
        self.headless = HEADLESS if headless is None else headless

    def __enter__(self):
        from playwright.sync_api import sync_playwright
        self.lock = cp.FileLock(LOCK).__enter__()
        self.proc, self.own_tab = None, False
        if not cp.running(PROFILE, PORT):        # clinemin's browser not open: start one
            PROFILE.mkdir(parents=True, exist_ok=True)
            args = [cp.find_browser(), f"--user-data-dir={PROFILE}", f"--remote-debugging-port={PORT}",
                    "--no-first-run", "--no-default-browser-check", "--window-size=1300,900"] + KEEP_AWAKE
            if self.headless:
                args += ["--headless=new", f"--user-agent={UA}"]
            self.proc = subprocess.Popen(args + ["about:blank"], stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL, **cp.popen_group())
        self.pw = sync_playwright().start()
        try:
            for _ in range(40):
                try:
                    self.browser = self.pw.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
                    break
                except Exception:
                    time.sleep(0.5)
            else:
                raise RuntimeError("browser debug port did not come up")
            self.ctx = self.browser.contexts[0]
            if self.proc is None:                 # clinemin's browser: our own tab
                self.page, self.own_tab = self.ctx.new_page(), True
            else:
                self.page = self.ctx.pages[0] if self.ctx.pages else self.ctx.new_page()
        except Exception:
            self.__exit__()
            raise
        return self

    def __exit__(self, *exc):
        try:
            if self.own_tab:
                try:
                    self.page.close()
                except Exception:
                    pass
            self.pw.stop()
        finally:
            cp.kill_tree(self.proc)               # only a browser this run started
            self.lock.__exit__()

    def delete_chat(self):
        """'Anonymous' for DeepSeek, which has no temporary chat (2026-12-02):
        delete the conversation on this page, as the signed-in user, so it does
        not stay in the account's history. True when DeepSeek confirmed."""
        sid = self.page.url.rstrip("/").split("/")[-1]
        if "/chat/s/" not in self.page.url:
            return False
        try:
            code, body = self.page.evaluate("""async (sid) => {
              let tok = localStorage.getItem('userToken'); try { tok = JSON.parse(tok).value || tok } catch (e) {}
              const r = await fetch('/api/v0/chat_session/delete', {method: 'POST',
                headers: {'content-type': 'application/json', 'authorization': 'Bearer ' + tok},
                body: JSON.stringify({chat_session_id: sid})});
              return [r.status, await r.text()];
            }""", sid)
            return code == 200 and '"code":0' in body
        except Exception:
            return False

    def _new_chat(self):
        for attempt in range(3):           # the page sometimes stalls: reload it
            try:
                self.page.goto(URL, wait_until="domcontentloaded", timeout=60000)
                self.page.wait_for_selector(COMPOSER, timeout=45000)
                return
            except Exception:
                if "sign_in" in self.page.url or "login" in self.page.url:
                    raise NotLoggedIn("DeepSeek web profile is logged out -- run: deepseek_browser.py login")
                if attempt == 2:
                    raise
                time.sleep(5)

    def _attach(self, text, timeout_s=90):
        """Paste `text` so chat.deepseek.com turns it into an attached .txt
        (file/upload_file, then file/fetch_files until it is parsed). Returns
        once every pasted file reports SUCCESS."""
        resps = []
        hook = lambda r: resps.append(r) if re.search(r"/api/v0/file/(upload_file|fetch_files)", r.url) else None
        self.page.on("response", hook)
        try:
            if not self.page.evaluate(pa.PASTE_JS, [COMPOSER, text]):
                raise RuntimeError("paste was not taken as a file")
            statuses, seen, end = {}, 0, time.time() + timeout_s
            while time.time() < end:
                time.sleep(0.5)
                for r in resps[seen:]:
                    try:
                        _file_statuses(r.json(), statuses)
                    except Exception:
                        pass        # unreadable: wait for the next poll
                seen = len(resps)
                vals = list(statuses.values())
                if any(re.search("fail|error", v, re.I) for v in vals):
                    raise RuntimeError(f"pasted file could not be read ({vals})")
                if vals and all(v == "SUCCESS" for v in vals):
                    return
            raise RuntimeError(f"pasted file not ready within {timeout_s}s")
        finally:
            self.page.remove_listener("response", hook)

    def ask(self, prompt, timeout_s=600, cont=False):
        """cont: send into the chat already open (session mode, runbatch-style)."""
        typed, body, _ = pa.plan("deepseek", prompt, MAX_PROMPT)
        if not cont:
            self._new_chat()
        box = self.page.locator(COMPOSER).first
        if body:
            self._attach(body)
        box.fill(typed)
        time.sleep(1)
        with self.page.expect_response(lambda r: "chat/completion" in r.url,
                                       timeout=timeout_s * 1000) as info:
            box.press("Enter")
        r = info.value
        if r.status in (401, 403):
            raise NotLoggedIn(f"completion HTTP {r.status}")
        if r.status == 429:
            raise RateLimited("HTTP 429")
        text, hints = parse_sse(r.text())
        if not text.strip():
            if any("rate_limit" in h for h in hints):
                raise RateLimited("Messages too frequent")
            raise RuntimeError("empty reply " + " | ".join(hints)[:300])
        return text


def logged_in(page):
    """Composer visible and no Log in form (a stale userToken alone means nothing)."""
    try:
        return page.locator(COMPOSER).count() > 0 and \
            page.get_by_role("button", name="Log in").count() == 0
    except Exception:
        return False


def login():
    """Open DeepSeek in a plain window; the user signs up / in and closes the
    window when done. Then check the saved session headless."""
    with DeepSeekBrowser(headless=False) as ds:
        ds.page.goto(URL)
        print("sign in to DeepSeek in the window, then CLOSE the window -- waiting up to 30 min",
              flush=True)
        for _ in range(360):
            time.sleep(5)
            if (ds.proc is not None and ds.proc.poll() is not None) or not ds.browser.is_connected() or not ds.ctx.pages:
                break
    with DeepSeekBrowser() as ds:
        ds.page.goto(URL, wait_until="domcontentloaded")
        time.sleep(10)
        ok = logged_in(ds.page)
    print("logged in, saved" if ok else "not logged in yet", flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    # ask: prompt on stdin, answer on stdout; exit 0 ok, 1 error, 2 logged out,
    # 3 rate limited (same codes as deepseek_web.mjs)
    cmd = sys.argv[1] if len(sys.argv) > 1 else "test"
    if cmd == "login":
        sys.exit(login())
    if cmd == "session":
        # stdin JSON {"prompts": [...], "gap": s, "timeout": s}; one JSON line
        # {"i", "reply"} per answer as it comes (same protocol as web_llm.py session)
        job = json.loads(sys.stdin.read())
        for pr in job["prompts"]:
            if pa.plan("deepseek", pr, MAX_PROMPT)[2]:
                print("deepseek: a session message is too long", file=sys.stderr)
                sys.exit(1)
        try:
            with DeepSeekBrowser() as ds:
                for i, pr in enumerate(job["prompts"]):
                    if i:
                        time.sleep(job.get("gap", 20))
                    r = ds.ask(pr, timeout_s=job.get("timeout", 600), cont=i > 0)
                    print(json.dumps({"i": i, "reply": r}, ensure_ascii=False), flush=True)
                if os.environ.get("WEB_LLM_TEMPORARY") == "1" and not ds.delete_chat():
                    print("deepseek: chat not deleted", file=sys.stderr)
        except NotLoggedIn as exc:
            print(f"deepseek: {exc}", file=sys.stderr)
            sys.exit(2)
        except RateLimited as exc:
            print(f"deepseek: {exc}", file=sys.stderr)
            sys.exit(3)
        except Exception as exc:
            print(f"deepseek: {type(exc).__name__}: {exc}", file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    import random
    prompt = sys.stdin.read() if cmd == "ask" else random.choice(TEST_QUESTIONS)
    # User rule 2026-11-17: never send the account too long messages.
    refusal = pa.plan("deepseek", prompt, MAX_PROMPT)[2]
    if refusal:
        print(f"deepseek: {refusal}", file=sys.stderr)
        sys.exit(1)
    try:
        with DeepSeekBrowser() as ds:
            print(ds.ask(prompt))
            if os.environ.get("WEB_LLM_TEMPORARY") == "1":
                ds.delete_chat()
    except NotLoggedIn as exc:
        print(f"deepseek: {exc}", file=sys.stderr)
        sys.exit(2)
    except RateLimited as exc:
        print(f"deepseek: {exc}", file=sys.stderr)
        sys.exit(3)
    except Exception as exc:
        print(f"deepseek: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
