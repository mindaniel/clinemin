"""
web_llm.py -- ChatGPT and Gemini through their real web pages in saved,
logged-in Edge profiles (same "web way" as deepseek_browser.py and clinemin's
chatgpt-web / gemini-web), used as backups when DeepSeek fails.

    python lib/web_llm.py login chatgpt|gemini   # one-time: sign in, then close the window
    python lib/web_llm.py test  chatgpt|gemini   # one small question, headless
    python lib/web_llm.py ask   chatgpt|gemini < prompt.txt
    python lib/web_llm.py status [name ...]      # signed in? opens each page, sends nothing
    python lib/web_llm.py any < prompt.txt       # ORDERS["main"]: ChatGPT, Gemini, DeepSeek, ...
    python lib/web_llm.py export gemini <chat URL> [out.md]   # whole chat as markdown, sends nothing

From code (works from a python without playwright):
    import web_llm
    who, code, out, err = web_llm.ask_any(prompt)   # who = provider that answered

Exit codes match deepseek_browser: 0 ok, 1 error, 2 logged out, 3 rate limited.
The reply is read from the page (DOM), not the network, and the Edge process
group is killed after every question.
"""

import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import paste_attach as pa  # noqa: E402  (long documents as a pasted file)
import cline_profiles as cp  # noqa: E402  (clinemin's saved profiles, ports, browser)
VENV_PY = os.environ.get("RUNBATCH_PYTHON", sys.executable)  # a python with playwright
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
      "Chrome/153.0.0.0 Safari/537.36 Edg/153.0.0.0")
# Keep a covered / background chat window painting and its timers running
# (2026-12-02: with two runs open, a covered Kimi window never showed its input
# box). Same flags as clinemin's provider launch (commit bd59fe406).
KEEP_AWAKE = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding",
              "--disable-backgrounding-occluded-windows",
              "--disable-features=CalculateNativeWinOcclusion"]
HOME = pathlib.Path.home()
# Visible window by default (user 2026-11-25: headless may be what gets the
# accounts logged out / noticed). WEB_LLM_HEADLESS=1, or no screen, -> headless.
HEADLESS = os.environ.get("WEB_LLM_HEADLESS") == "1" or (
    not cp.WINDOWS and sys.platform != "darwin" and not os.environ.get("DISPLAY"))

PROVIDERS = {
    "chatgpt": dict(
        url="https://chatgpt.com/",
        # 2026 UI: ProseMirror div; older UI had #prompt-textarea
        composer='#prompt-textarea, .ProseMirror[contenteditable="true"], '
                 'div[contenteditable="true"][role="textbox"]',
        # 2026 UI has no author-role attribute any more
        reply='[data-markdown-text-style="assistant-message"], '
              '[data-message-author-role="assistant"] .markdown',
        code="[data-chatgpt-copy-code], pre",
        busy='button[data-testid="stop-button"], button[aria-label*="Stop" i]',
        logged_out='button[data-testid="login-button"], a[href*="auth/login"]',
        query='[data-message-author-role="user"], [class~="group/user-message"]',   # export only (live DOM 2026-12-05)
    ),
    "gemini": dict(
        url="https://gemini.google.com/app",
        composer='.ql-editor[contenteditable="true"], '
                 '[contenteditable="true"][role="textbox"]',
        reply="model-response message-content",
        query="user-query-content, .query-text",                         # export only
        code="code-block",
        busy='button[aria-label*="Stop" i]',
        logged_out='a[href*="accounts.google.com/ServiceLogin"], '
                   'a[aria-label="Sign in"], button:has-text("Sign in")',
    ),
    # Short daily summaries only (small chat/message limits). Selectors set after
    # first login from the live DOM; generic fallbacks first.
    "kimi": dict(
        url="https://www.kimi.ai/",   # 2026-12-02: kimi.com is the mainland-China site now
        composer='.chat-input-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea',
        reply=".segment-assistant .markdown, .chat-content-item-assistant .markdown",
        code="pre",
        busy='.send-button-container.stop, button[aria-label*="Stop" i]',
        logged_out='.login-button, button:has-text("Log In"), button:has-text("Log in")',
    ),
    "grok": dict(
        url="https://grok.com/",
        composer='textarea, [contenteditable="true"]',
        # 2026-12-02: .response-content-markdown is gone
        reply='[data-testid="assistant-message"] [data-response-markdown="true"]',
        code="pre",
        busy='[data-testid="chat-transcript-scroller"][aria-busy="true"], button[aria-label*="Stop" i]',
        logged_out='a[href*="sign-in"], a:has-text("Sign in"), button:has-text("Sign in")',
    ),
    "claude": dict(
        url="https://claude.ai/new",
        composer='div[contenteditable="true"].ProseMirror, div[contenteditable="true"]',
        # 2026-12-02: data-perf-reply-text is gone; the whole assistant message
        reply='[data-testid="assistant-message"]',
        code="pre",
        busy='[data-testid="assistant-message"][data-is-streaming="true"], button[aria-label*="Stop" i]',
        logged_out='a[href*="/login"], button:has-text("Continue with Google")',
    ),
    # Microsoft 365 Copilot (free, 2026-12-02). Composer from clinemin's
    # copilot-web; reply/send read from the live page after first login.
    "copilot": dict(
        url="https://copilot.com/chat",
        composer='#m365-chat-editor-target-element, [contenteditable="true"][aria-label*="Copilot" i]',
        reply='[data-testid="markdown-reply"]',
        send='button[aria-label="Send"]',     # Enter does not send on Copilot
        code="pre",
        busy='button[aria-label*="Stop" i]',
        logged_out='a[href*="login.microsoftonline"], button:has-text("Sign in")',
    ),
    "qwen": dict(
        url="https://chat.qwen.ai/",
        composer='textarea#chat-input, textarea',
        reply=".response-message-content.phase-answer .custom-qwen-markdown",
        code="pre",
        busy='button[aria-label*="Stop" i], .stop-button',
        # not a[href*="/auth"]: the temporary-chat page has such a link while signed in
        logged_out='button:has-text("Log in"), button:has-text("Sign in")',
    ),
}

# Temporary (incognito) chats, user 2026-12-02: news prompts can be sensitive,
# so they stay out of the accounts' history. Same methods as clinemin's
# temporary-chat.ts (checked against the live sites, Nov 2026). DeepSeek and
# Kimi have no such mode: a normal chat is used.
TEMP_URL = {"chatgpt": "https://chatgpt.com/?temporary-chat=true",
            "claude": "https://claude.ai/new?incognito"}
# Qwen: its temporary-chat page shows a Log in button while signed in and then
# hangs (2026-12-02) -- user: Qwen uses a normal chat, like Kimi and DeepSeek.
TEMP_BUTTON = {"gemini": ("turn on temporary chat|temporary chat|bật cuộc trò chuyện tạm thời|trò chuyện tạm thời",
                          "turn off temporary|exit temporary|tắt cuộc trò chuyện tạm thời"),
               "grok": ("switch to private chat", "exit private chat"),
               "copilot": ("^temporary chat$", "exit temporary chat|turn off temporary")}
TEMP_SCRIPT = r"""([on, off]) => {
  const label = (el) => ((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')).trim();
  const ron = new RegExp(on, 'i'), roff = new RegExp(off, 'i');
  const buttons = [...document.querySelectorAll('button')];
  if (buttons.some((x) => roff.test(label(x)) || (ron.test(label(x)) && x.getAttribute('aria-pressed') === 'true'))) return true;
  const btn = buttons.find((x) => ron.test(label(x)));
  if (!btn) return false;
  btn.click();
  return true;
}"""

# Gemini / ChatGPT answer with a short notice when the free allowance is spent
LIMIT_RE = re.compile(r"(reached|hit) (your|the) [\w .-]{0,40}limit|limit (resets|will reset)"
                      r"|usage limit|too many requests|You've reached", re.I)
# the site's own failure notice in place of an answer
ERROR_RE = re.compile(r"encountering an error|Something went wrong|An error occurred|"
                      r"Network error|try again later", re.I)
# reply text with code blocks fenced (the UI shows a language label + Copy button)
READ_REPLY = r"""(el, codeSel) => {
  let text = el.innerText;
  for (const block of el.querySelectorAll(codeSel)) {
    const code = block.querySelector('code') || block.querySelector('pre') || block;
    const shown = block.innerText;
    const body = (block.getAttribute("data-chatgpt-copy-code") ?? code.innerText).replace(/\n$/, '');
    const at = text.indexOf(shown);
    if (at >= 0) text = text.slice(0, at) + '\n```\n' + body + '\n```\n' + text.slice(at + shown.length);
  }
  return text.replace(/\n{3,}/g, '\n\n');
}"""
DISMISS = r"""() => {
  // Pop-ups: proper dialogs AND promo overlays built from plain divs (Qwen's
  // ad on opening, 2026-12-02). Press their "not now" / close button; never
  // inside the chat page itself (the box holding the composer).
  const word = /^(close|no thanks|not now|dismiss|maybe later|later|skip|stay logged out|got it|đóng|để sau|bỏ qua|không, cảm ơn|×|✕)$/i;
  const label = (x) => ((x.getAttribute('aria-label') || '') + ' ' + (x.innerText || '')).trim();
  const boxes = new Set(document.querySelectorAll('mat-dialog-container,[role="dialog"],[role="alertdialog"],[aria-modal="true"],[class*="modal" i],[class*="popup" i],[class*="dialog" i]'));
  for (const el of document.querySelectorAll('body > div, body > div > div')) {
    const st = getComputedStyle(el);
    if (st.position === 'fixed' && el.offsetWidth > 200 && el.offsetHeight > 100) boxes.add(el);
  }
  let n = 0;
  for (const d of boxes) {
    if (!d.offsetWidth && !d.offsetHeight) continue;
    if (d.querySelector('[contenteditable="true"], textarea')) continue;
    const bs = [...d.querySelectorAll('button,a,[role="button"]')];
    const cls = (x) => String(x.className && x.className.baseVal !== undefined ? x.className.baseVal : x.className);
    const b = bs.find(x => word.test(label(x))) ||
              bs.find(x => /close|dismiss|đóng/i.test(x.getAttribute('aria-label') || '') || /close/i.test(cls(x)));
    if (b) { b.click(); n++; }
  }
  return n;
}"""


# Whole-conversation export (user 2026-12-05, from their Gemini console script):
# scroll the chat to the top until no older turns load, then every question and
# answer in page order as markdown. A reply that came in after ask() stopped
# waiting (slow stream) is still on the page, so the export recovers it.
EXPORT = r"""async ([qSel, aSel, delay, maxScrolls]) => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const nodes = () => [
    ...[...document.querySelectorAll(aSel)].map(n => ({role: "answer", node: n})),
    ...(qSel ? [...document.querySelectorAll(qSel)] : []).map(n => ({role: "question", node: n})),
  ];
  // the chat's own scroll box (Gemini: infinite-scroller), else the window
  const scrollers = () => {
    const first = nodes()[0]?.node;
    const out = [];
    for (let el = first && first.parentElement; el; el = el.parentElement) {
      const st = getComputedStyle(el);
      if (el.scrollHeight > el.clientHeight + 50 && /(auto|scroll)/.test(st.overflowY)) out.push(el);
    }
    return out.length ? out : [document.scrollingElement || document.body];
  };
  let last = "", stable = 0;
  for (let i = 0; i < maxScrolls && stable < 3; i++) {
    for (const el of scrollers()) el.scrollTop = 0;
    window.scrollTo(0, 0);
    await sleep(delay);
    const key = nodes().length + ":" + scrollers().map(e => e.scrollHeight).join(",");
    stable = key === last ? stable + 1 : 0;
    last = key;
  }

  function md(root) {
    const out = [];
    const walk = (node, depth) => {
      if (node.nodeType === Node.TEXT_NODE) { out.push(node.nodeValue.replace(/\s+/g, " ")); return; }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName.toUpperCase();
      const kids = () => node.childNodes.forEach(c => walk(c, depth));
      const math = node.getAttribute("data-math") ||
        (node.classList && /katex|math-inline|math-block/.test(node.className) &&
         node.querySelector("[data-math]")?.getAttribute("data-math"));
      if (math) { out.push(`$${math}$`); return; }
      if (["SCRIPT", "STYLE", "BUTTON", "MAT-ICON", "SVG"].includes(tag)) return;
      if (tag === "BR") { out.push("\n"); return; }
      if (tag === "HR") { out.push("\n\n---\n\n"); return; }
      if (/^H[1-6]$/.test(tag)) { out.push("\n\n" + "#".repeat(+tag[1]) + " "); kids(); out.push("\n\n"); return; }
      if (tag === "PRE") { out.push("\n\n```\n" + node.textContent.replace(/\n+$/, "") + "\n```\n\n"); return; }
      if (tag === "CODE") { out.push("`" + node.textContent + "`"); return; }
      if (tag === "B" || tag === "STRONG") { out.push("**"); kids(); out.push("**"); return; }
      if (tag === "I" || tag === "EM") { out.push("*"); kids(); out.push("*"); return; }
      if (tag === "A") { out.push("["); kids(); out.push(`](${node.getAttribute("href") || ""})`); return; }
      if (tag === "BLOCKQUOTE") {
        const at = out.length; kids();
        const inner = out.splice(at).join("").trim();
        out.push("\n\n" + inner.split("\n").map(l => "> " + l).join("\n") + "\n\n"); return;
      }
      if (tag === "UL" || tag === "OL") {
        let i = 1;
        out.push("\n");
        for (const li of node.children) {
          if (li.tagName !== "LI") continue;
          out.push("\n" + "  ".repeat(depth) + (tag === "OL" ? `${i++}. ` : "- "));
          const at = out.length;
          li.childNodes.forEach(c => walk(c, depth + 1));
          out[at] = (out[at] || "").replace(/^\n+/, "");
        }
        out.push("\n"); return;
      }
      if (tag === "TABLE") {
        const rows = [...node.querySelectorAll("tr")].map(tr =>
          "| " + [...tr.children].map(td => td.innerText.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")).join(" | ") + " |");
        if (rows.length) {
          const n = (rows[0].match(/ \| /g) || []).length + 1;
          rows.splice(1, 0, "|" + " --- |".repeat(n));
        }
        out.push("\n\n" + rows.join("\n") + "\n\n"); return;
      }
      if (tag === "P" || tag === "DIV" || tag === "LI") { out.push("\n\n"); kids(); out.push("\n\n"); return; }
      kids();
    };
    walk(root, 0);
    return out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  const all = nodes().sort((a, b) =>
    a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  // a nested match (an answer inside another answer's node) would repeat text
  const top = all.filter(x => !all.some(y => y !== x && y.node.contains(x.node)));
  return top.map(x => ({role: x.role, text: md(x.node)})).filter(x => x.text);
}"""


def export_markdown(turns, site="", url=""):
    """Turns from WebChat.export() as one markdown file: ## Q / ## A1, A2, ..."""
    parts, n = [f"# {site} conversation export" + (f"\n\n{url}" if url else "")], 0
    for t in turns:
        if t["role"] == "question":
            parts.append(f"## Q\n\n{t['text']}")
        else:
            n += 1
            parts.append(f"## A{n}\n\n{t['text']}")
    return "\n\n".join(parts) + "\n"

# Login checks ask an ordinary question, never "reply with exactly ..." (user
# 2026-11-17: robotic test prompts could get the account flagged).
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


def kill_stale(profile):
    """No process killing here: the profile may be clinemin's, open in its own
    browser (that one is attached to instead, see cline_profiles.running)."""
    return


class WebChat:
    """Plain Edge on the provider's profile with a debug port; Playwright only
    attaches over CDP (navigator.webdriver stays false). One browser per
    profile at a time (flock); the Edge process group is killed on exit."""

    def __init__(self, name, headless=None):
        self.name, self.cfg, self.headless = name, PROVIDERS[name], (HEADLESS if headless is None else headless)

    def __enter__(self):
        from playwright.sync_api import sync_playwright
        prof, port = cp.resolve(self.name)
        self.lock = cp.FileLock(str(prof) + ".runbatch.lock").__enter__()
        self.proc, self.own_tab = None, False
        if not cp.running(prof, port):           # clinemin's browser not open: start one
            prof.mkdir(parents=True, exist_ok=True)
            args = [cp.find_browser(), f"--user-data-dir={prof}", f"--remote-debugging-port={port}",
                    "--no-first-run", "--no-default-browser-check", "--window-size=1300,900"] + KEEP_AWAKE
            if self.headless:
                args += ["--headless=new", f"--user-agent={UA}"]
            self.proc = subprocess.Popen(args + ["about:blank"], stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL, **cp.popen_group())
        self.pw = sync_playwright().start()
        try:
            for _ in range(40):
                try:
                    self.browser = self.pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
                    break
                except Exception:
                    time.sleep(0.5)
            else:
                raise RuntimeError("browser debug port did not come up")
            self.ctx = self.browser.contexts[0]
            if self.proc is None:                 # clinemin's browser: work in our own tab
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

    def logged_in(self):
        try:
            return self.page.locator(self.cfg["composer"]).count() > 0 and \
                self.page.locator(self.cfg["logged_out"]).count() == 0
        except Exception:
            return False

    def _open(self, chat=None):
        for attempt in range(3):
            try:
                temp = not chat and os.environ.get("WEB_LLM_TEMPORARY") == "1"
                url = chat or (TEMP_URL.get(self.name, self.cfg["url"]) if temp else self.cfg["url"])
                self.page.goto(url, wait_until="commit", timeout=60000)
                self.page.wait_for_selector(self.cfg["composer"], timeout=45000)
                time.sleep(3)
                self.page.evaluate(DISMISS)
                if temp and self.name in TEMP_BUTTON:
                    self._temporary_button()
                if self.page.locator(self.cfg["logged_out"]).count():
                    raise NotLoggedIn(f"{self.name} web profile is logged out -- "
                                      f"run: web_llm.py login {self.name}")
                return
            except NotLoggedIn:
                raise
            except Exception:
                if "login" in self.page.url or "accounts.google" in self.page.url:
                    raise NotLoggedIn(f"{self.name}: login page -- run: web_llm.py login {self.name}")
                if attempt == 2:
                    raise
                time.sleep(5)

    def _temporary_button(self):
        """Gemini / Grok: press the temporary-chat button on the new-chat page.
        Not found -> stop: a sensitive prompt must not go into a normal chat."""
        for _ in range(5):
            if self.page.evaluate(TEMP_SCRIPT, list(TEMP_BUTTON[self.name])):
                time.sleep(1)
                return
            time.sleep(1)
        raise RuntimeError(f"{self.name}: temporary-chat button not found, not sent")

    def export(self, chat=None, delay_ms=700, max_scrolls=400):
        """Every turn of the chat open on this page (or of `chat`, opened first) as
        [{"role": "question"|"answer", "text": markdown}], oldest first. Older turns
        are loaded by scrolling to the top. A site without a `query` selector gives
        answers only."""
        if chat:
            self._open(chat)
            time.sleep(3)
        return self.page.evaluate(EXPORT, [self.cfg.get("query", ""), self.cfg["reply"],
                                           delay_ms, max_scrolls])

    def _reply(self, i):
        loc = self.page.locator(self.cfg["reply"])
        if loc.count() <= i:
            return None
        return loc.nth(i).evaluate(READ_REPLY, self.cfg["code"]).strip()

    def _attach(self, text, start_s=6, timeout_s=120):
        """ChatGPT: paste `text` so chatgpt.com makes it a "Pasted text" file
        (POST /backend-api/files, PUT of the blob, then process_upload_stream,
        which ends once the file is processed). Returns when it is ready."""
        if self.name != "chatgpt":
            raise RuntimeError(f"{self.name}: no file attach")
        st = {"started": False, "done": False, "fail": None}

        def on_req(r):
            if "/backend-api/files" in r.url:
                st["started"] = True

        def on_done(r):
            if "/backend-api/files/process_upload_stream" in r.url:
                st["done"] = True

        def on_resp(r):
            if "/backend-api/files" in r.url and r.status >= 400:
                st["fail"] = f"HTTP {r.status} from {r.url.split('?')[0]}"
        hooks = (("request", on_req), ("requestfinished", on_done), ("response", on_resp))
        for ev, fn in hooks:
            self.page.on(ev, fn)
        try:
            if not self.page.evaluate(pa.PASTE_JS, [self.cfg["composer"], text]):
                raise RuntimeError("chatgpt: paste not handled by the page")
            end = time.time() + start_s
            while not st["started"] and time.time() < end:
                time.sleep(0.2)
            if not st["started"]:
                raise RuntimeError("chatgpt: paste stayed as text (no upload), not sent")
            end = time.time() + timeout_s
            while not st["done"] and not st["fail"] and time.time() < end:
                time.sleep(0.25)
            if st["fail"]:
                raise RuntimeError(f"chatgpt: pasted file failed ({st['fail']})")
            if not st["done"]:
                raise RuntimeError(f"chatgpt: pasted file not ready within {timeout_s}s")
            time.sleep(1)
        finally:
            for ev, fn in hooks:
                self.page.remove_listener(ev, fn)

    def ask(self, prompt, timeout_s=600, chat=None, cont=False):
        """chat: URL of an earlier conversation to continue (same chat), else a new one.
        cont: send into the chat already open on this page (session mode, so a
        temporary chat -- which cannot be reopened by URL -- carries on).
        After the reply, self.chat_url is the conversation's URL."""
        if not cont:
            self._open(chat)
        before = self.page.locator(self.cfg["reply"]).count()
        if chat:
            # earlier turns render late; count them once the number stops changing,
            # else an old answer would be read as the new one
            for _ in range(15):
                time.sleep(2)
                n = self.page.locator(self.cfg["reply"]).count()
                if n == before and n > 0:
                    break
                before = n
        typed, body, _ = pa.plan(self.name, prompt, prompt_limit(self.name))
        self.page.evaluate(DISMISS)        # pop-ups that came up late (Qwen's ad)
        box = self.page.locator(self.cfg["composer"]).first

        def focus():
            # a pop-up layer over the box (Qwen ad, Copilot overlay) makes a real
            # click fail with "intercepts pointer events": dismiss, then focus in-page
            try:
                box.click(timeout=5000)
            except Exception:
                self.page.evaluate(DISMISS)
                self.page.keyboard.press("Escape")
                box.evaluate("e => { e.scrollIntoView({block: 'center'}); e.focus(); }")
        focus()
        if box.evaluate("e => (e.value ?? e.innerText ?? '').trim().length") > 0:
            # ChatGPT keeps an unsent draft in the composer (a run that failed after
            # typing): it would be sent ahead of this prompt, 2026-12-05
            self.page.keyboard.press("Control+a")
            self.page.keyboard.press("Delete")
            time.sleep(0.5)
        if body:
            self._attach(body)
            focus()
        self.page.keyboard.insert_text(typed)   # one paste-like insert (ProseMirror / Quill)
        time.sleep(1)
        if self.cfg.get("send"):
            btn = self.page.locator(self.cfg["send"]).first
            try:
                btn.click(timeout=5000)
            except Exception:              # an overlay covers it (Copilot): click in the page
                btn.evaluate("b => b.click()")
        else:
            self.page.keyboard.press("Enter")
        end, last, same = time.time() + timeout_s, None, 0
        while time.time() < end:
            time.sleep(2)
            text = self._reply(before)
            busy = self.page.locator(self.cfg["busy"]).count() > 0
            if text and not busy and text == last:
                same += 1
                if same >= 2:          # stable for 3 polls: the Stop button can drop early
                    break
            else:
                same = 0
            last = text
        else:
            raise RuntimeError(f"{self.name}: no finished reply after {timeout_s}s")
        if len(last) < 600 and LIMIT_RE.search(last):
            raise RateLimited(last[:200])
        if len(last) < 200 and ERROR_RE.search(last):
            raise RuntimeError(f"{self.name} page error: {last}")
        self.chat_url = self.page.url
        # Gemini appends its "Yes" quick-reply chip (Vietnamese UI: "Có") to the text
        # Claude starts the message with a screen-reader summary line
        last = re.sub(r"^Claude responded:[^\n]*\n+", "", last)
        return re.sub(r"\n+(Có|Yes)\s*$", "", last)


def login(name):
    """Plain browser window on clinemin's profile WITHOUT a debug port (Google
    refuses sign-in in a driven browser); sign in, close it, then it is checked.
    Signing in through clinemin works the same: the profile is shared."""
    prof, port = cp.resolve(name)
    if cp.running(prof, port):
        print(f"{name}: clinemin has this profile open -- sign in there", flush=True)
        return 1
    with cp.FileLock(str(prof) + ".runbatch.lock"):
        prof.mkdir(parents=True, exist_ok=True)
        print(f"sign in to {name} in the window, then CLOSE the window -- waiting up to 30 min",
              flush=True)
        p = subprocess.Popen([cp.find_browser(), f"--user-data-dir={prof}", "--no-first-run",
                              "--no-default-browser-check", PROVIDERS[name]["url"]],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **cp.popen_group())
        try:
            p.wait(timeout=1800)
        except subprocess.TimeoutExpired:
            cp.kill_tree(p)
        time.sleep(3)
    with WebChat(name) as w:
        try:
            w._open()
            ok = w.logged_in()
        except NotLoggedIn:
            ok = False
    print("logged in, saved" if ok else "not logged in yet", flush=True)
    return 0 if ok else 1


# User rule 2026-11-17: never feed these accounts too long messages.
MAX_PROMPT = 15000
# Kimi / Grok / Claude / Qwen have tighter chat and message limits (user
# 2026-11-18): short daily summaries only.
SHORT_ONLY = {"kimi", "grok", "claude", "qwen", "copilot"}   # copilot: limit not measured yet
SHORT_MAX = 8000
# Order the news scripts try the web backups in after DeepSeek. Only providers
# whose page selectors were checked against the live site are listed.
BACKUP_ORDER = ("chatgpt", "gemini", "claude", "qwen", "grok")


def prompt_limit(name):
    return SHORT_MAX if name in SHORT_ONLY else MAX_PROMPT


def refusal(name, prompt):
    """Why `name` must not get `prompt` (too long, or a document it cannot
    take as a file), else None. A prompt may hold a pa.ATTACH_MARKER line."""
    return pa.plan(name, prompt, prompt_limit(name))[2]


def _ask_once(name, prompt, timeout, chat=None, temporary=False):
    if (why := refusal(name, prompt)):
        return 1, "", why
    env = {**os.environ, "WEB_LLM_TEMPORARY": "1" if temporary else "0"}
    p = subprocess.Popen([VENV_PY, str(HERE / "web_llm.py"), "ask", name] + ([chat] if chat else []),
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf-8", env=env, **cp.popen_group())
    try:
        out, err = p.communicate(prompt, timeout=timeout)
    except subprocess.TimeoutExpired:
        cp.kill_tree(p)
        p.communicate()
        return 1, "", f"{name}: browser timeout (>{timeout}s), killed"
    return p.returncode, out, err[-300:]


def ask_subprocess(name, prompt, timeout=900, retries=(30,), chat=None, temporary=False):
    """One provider in its own process group, retried once on a plain error
    (not on logged out / rate limited). Returns (code, stdout, stderr tail).
    chat: continue that conversation URL; the URL used is in a 'CHAT: ' stderr line
    (see chat_url())."""
    if (why := refusal(name, prompt)):        # never sendable: do not retry it
        return 1, "", why
    code, out, err = _ask_once(name, prompt, timeout, chat, temporary)
    for wait in retries:
        if (code == 0 and out.strip()) or code in (2, 3):
            break
        time.sleep(wait)
        code, out, err = _ask_once(name, prompt, timeout, None, temporary)   # retry in a fresh chat
    return code, out, err


def chat_url(err):
    """Conversation URL reported by `ask` on stderr, or None."""
    m = re.search(r"^CHAT: (\S+)$", err or "", re.M)
    return m.group(1) if m else None


def ask_session(name, prompts, timeout=900, temporary=False, gap=20, log=None, export=None):
    """Send `prompts` one after another into ONE chat on `name` (like clinemin's
    /runbatch: one conversation, not a new chat per message). Returns
    (code, replies, err); replies holds the answers received before a failure.
    A short canned refusal counts as a failure."""
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    for pr in prompts:
        if (why := (pa.plan("deepseek", pr, MAX_PROMPT)[2] if name == "deepseek" else refusal(name, pr))):
            return 1, [], why
    env = {**os.environ, "WEB_LLM_TEMPORARY": "1" if temporary else "0"}
    script = [str(HERE / "deepseek_browser.py"), "session"] if name == "deepseek" else \
             [str(HERE / "web_llm.py"), "session", name]
    p = subprocess.Popen([VENV_PY] + script,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf-8", env=env, **cp.popen_group())
    total = timeout * len(prompts) + gap * len(prompts) + 120
    try:
        job = {"prompts": prompts, "gap": gap, "timeout": timeout}
        if export and name != "deepseek":
            job["export"] = str(export)
        out, err = p.communicate(json.dumps(job), timeout=total)
    except subprocess.TimeoutExpired:
        cp.kill_tree(p)
        out, err = p.communicate()
        err = (err or "") + f"\n{name}: session timeout (>{total}s), killed"
        p.returncode = 1
    replies = []
    for line in (out or "").splitlines():
        try:
            replies.append(json.loads(line)["reply"])
        except Exception:
            pass
    code = p.returncode
    for i, r in enumerate(replies):
        if refused(r):
            return 1, replies[:i], f"{name}: refused at message {i + 1}: {r.strip()[:120]}"
    if code == 0 and len(replies) < len(prompts):
        code = 1
    return code, replies, (err or "")[-300:]


def ask_session_job(job, prompts, timeout=900, first=None, log=None, temporary=None, gap=20):
    """ask_session down ORDERS[job] (DeepSeek: chat deleted after, when temporary). A site
    that fails part-way is dropped and the WHOLE session restarts on the next
    site, since later messages lean on the earlier ones. Returns (who, code, replies, err)."""
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    if temporary is None:
        temporary = job == "news"
    # DeepSeek has no temporary chat: when temporary, its chat is deleted afterwards
    order = list(ORDERS.get(job, ORDERS["main"]))
    if first in order:
        order.remove(first)
        order.insert(0, first)
    res = (None, 1, [], "no site could take every message")
    for name in order:
        if any(refusal(name, pr) for pr in prompts):
            continue
        code, replies, err = ask_session(name, prompts, timeout, temporary, gap, log)
        if code == 0:
            return name, 0, replies, err
        log(f"web_llm: {name} session failed after {len(replies)}/{len(prompts)} "
            f"(exit {code}: {err.strip()[-120:]}), trying next")
        res = (name, code, replies, err)
        if code == 3:
            continue
    return res


# Which site leads each job (user 2026-11-30: DeepSeek web keeps logging out).
#   main: SP500 + VN analysis (SP5000 news.py/brief.py, ...)  -> ChatGPT first
#   news: VN news digest + project research (news_ai.py, project_research.py) -> Gemini first
# The rest are fallbacks, in order; DeepSeek stays in as a late one.
ORDERS = {
    "main": ("chatgpt", "gemini", "deepseek", "claude", "copilot", "qwen", "grok", "kimi"),
    "news": ("gemini", "chatgpt", "deepseek", "claude", "copilot", "qwen", "grok", "kimi"),
}


# A site's canned refusal ("Là một mô hình ngôn ngữ, tôi không được thiết kế
# để trợ giúp về điều đó" -- Gemini, news digest 2026-12-02) came back as the
# answer and was sent to Telegram. A SHORT reply like this is a failure: the
# next site gets the same prompt.
REFUSAL = re.compile(
    r"mô hình ngôn ngữ|không (?:thể|được thiết kế để) (?:giúp|trợ giúp|hỗ trợ)|"
    r"I(?:'m| am) (?:just |only )?a language model|I can(?:'|no)t (?:help|assist) with|"
    r"I'm not able to help|not able to help with that", re.I)


def refused(out):
    return len(out.strip()) < 400 and bool(REFUSAL.search(out))


def ask_job(job, prompt, timeout=900, first=None, log=None, temporary=None):
    """Ask down ORDERS[job] until one answers. `first` moves that site to the
    front (to spread a big job over two accounts). Returns (who, code, out, err)
    of the answer, or of the last failure. Sites that must not take the prompt
    (too long for them) are skipped, not tried. temporary: incognito chats
    where the site has them; default on for the "news" job."""
    if temporary is None:
        temporary = job == "news"
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    order = list(ORDERS.get(job, ORDERS["main"]))
    if first in order:
        order.remove(first)
        order.insert(0, first)
    res = (None, 1, "", f"no site could take a {len(prompt):,}-char prompt")
    for name in order:
        if name == "deepseek":
            sys.path.insert(0, str(HERE))
            import deepseek_browser
            code, out, err = deepseek_browser.ask_subprocess(prompt, timeout=timeout, temporary=temporary)
        else:
            if refusal(name, prompt):
                continue
            code, out, err = ask_subprocess(name, prompt, timeout, temporary=temporary)
        if code == 0 and out.strip() and not refused(out):
            return name, code, out, err
        if code == 0 and out.strip():
            code, err = 1, f"{name}: refused: {out.strip()[:120]}"
        log(f"web_llm: {name} failed (exit {code}: {err.strip()[-120:]}), trying next")
        res = (name, code, out, err)
    return res


def ask_any(prompt, timeout=900, order=ORDERS["main"]):
    """First provider that answers. Returns (provider, code, stdout, stderr)."""
    res = None
    for name in order:
        if name == "deepseek":
            sys.path.insert(0, str(HERE))
            import deepseek_browser
            code, out, err = deepseek_browser.ask_subprocess(prompt, timeout=timeout, temporary=temporary)
        else:
            code, out, err = ask_subprocess(name, prompt, timeout)
        if code == 0 and out.strip():
            return name, code, out, err
        print(f"web_llm: {name} failed (exit {code}: {err.strip()[-120:]}), trying next",
              file=sys.stderr, flush=True)
        res = (name, code, out, err)
    return res


def status(names=None):
    """Open each site's new-chat page in turn and report signed in or not.
    Sends nothing. Returns {name: "ok" | "logged out" | "error: ..."}."""
    out = {}
    for name in names or PROVIDERS:
        try:
            with WebChat(name) as w:
                w._open()
                out[name] = "ok"
        except NotLoggedIn:
            out[name] = "logged out"
        except Exception as e:
            out[name] = f"error: {type(e).__name__}: {str(e)[:80]}"
        print(f"{name:8} {out[name]}", flush=True)
    return out


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    name = sys.argv[2] if len(sys.argv) > 2 else ""
    if cmd == "status":                 # web_llm.py status [name ...]: no message sent
        sys.exit(0 if all(v == "ok" for v in status(sys.argv[2:] or None).values()) else 1)
    if cmd == "any":
        who, code, out, err = ask_any(sys.stdin.read())
        print(f"[{who}]", file=sys.stderr)
        sys.stdout.write(out)
        sys.exit(code)
    if cmd == "session" and name in PROVIDERS:
        # stdin JSON {"prompts": [...], "gap": s, "timeout": s}; one JSON line
        # {"i", "reply"} per answer on stdout as it comes; same exit codes as ask
        # "export": path -> the whole chat is saved there (.json turns + .md) at the
        # end, also when a message failed, so a reply that came late is not lost
        job = json.loads(sys.stdin.read())
        try:
            with WebChat(name) as w:
                try:
                    for i, pr in enumerate(job["prompts"]):
                        if i:
                            time.sleep(job.get("gap", 20))
                        r = w.ask(pr, timeout_s=job.get("timeout", 600), cont=i > 0)
                        print(json.dumps({"i": i, "reply": r}, ensure_ascii=False), flush=True)
                    print(f"CHAT: {w.chat_url}", file=sys.stderr)
                finally:
                    if job.get("export"):
                        try:
                            turns = w.export()
                            out = pathlib.Path(job["export"])
                            out.parent.mkdir(parents=True, exist_ok=True)
                            out.write_text(json.dumps(turns, ensure_ascii=False, indent=1), encoding="utf-8")
                            out.with_suffix(".md").write_text(
                                export_markdown(turns, name, w.page.url), encoding="utf-8")
                        except Exception as e:
                            print(f"export failed: {type(e).__name__}: {e}", file=sys.stderr)
        except NotLoggedIn as e:
            print(e, file=sys.stderr)
            sys.exit(2)
        except RateLimited as e:
            print(f"rate limited: {e}", file=sys.stderr)
            sys.exit(3)
        except Exception as e:
            print(f"{name}: {type(e).__name__}: {e}", file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    if cmd == "export" and name in PROVIDERS and len(sys.argv) > 3:
        # web_llm.py export gemini <chat URL> [out.md]: sends nothing
        try:
            with WebChat(name) as w:
                turns = w.export(sys.argv[3])
                text = export_markdown(turns, name, sys.argv[3])
        except NotLoggedIn as e:
            print(e, file=sys.stderr)
            sys.exit(2)
        if len(sys.argv) > 4:
            pathlib.Path(sys.argv[4]).write_text(text, encoding="utf-8")
            print(f"{sum(t['role'] == 'answer' for t in turns)} answers, "
                  f"{sum(t['role'] == 'question' for t in turns)} questions -> {sys.argv[4]}", file=sys.stderr)
        else:
            sys.stdout.write(text)
        sys.exit(0)
    if name not in PROVIDERS or cmd not in ("login", "test", "ask"):
        sys.exit(__doc__)
    if cmd == "login":
        sys.exit(login(name))
    import random
    prompt = random.choice(TEST_QUESTIONS) if cmd == "test" else sys.stdin.read()
    if (why := refusal(name, prompt)):   # also enforced here, for callers that loaded an old copy
        print(why, file=sys.stderr)
        sys.exit(1)
    try:
        with WebChat(name) as w:
            sys.stdout.write(w.ask(prompt, chat=sys.argv[3] if len(sys.argv) > 3 else None))
            print(f"CHAT: {w.chat_url}", file=sys.stderr)
    except NotLoggedIn as e:
        print(e, file=sys.stderr)
        sys.exit(2)
    except RateLimited as e:
        print(f"rate limited: {e}", file=sys.stderr)
        sys.exit(3)
    except Exception as e:
        print(f"{name}: {e}", file=sys.stderr)
        sys.exit(1)
