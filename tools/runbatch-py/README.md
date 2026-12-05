# runbatch-py

clinemin's `/runbatch` as a plain Python script: no TUI, no hub. It drives the
web chats through **clinemin's own saved browser profiles**, so a site you are
signed into in clinemin is signed in here too, with nothing new to log into.

```bash
pip install playwright          # the browser itself is your Chrome/Edge, not Playwright's
python runbatch.py "D:\path\to\batches" --prompt "D:\path\to\prompt.txt"
python runbatch.py batches/part03 --prompt prompt.txt --sites deepseek,gemini,qwen --per-chat 6
```

| Option | Meaning |
|---|---|
| `folder` | Folder of `batch_*.txt` files. Batches that already have a `_reply` file are skipped. |
| `--prompt` | The batch prompt (as for `/runbatch`). Its "reply with only: OK" hand-shake is dropped: the rules go in the first message together with the first reports. |
| `--sites` | Rotation order, one chat each turn. Default `deepseek,chatgpt,gemini,copilot,qwen,claude,grok,kimi`. |
| `--per-chat` | Messages per chat before a new chat (default 6). |
| `--gap` / `--rest` | Seconds between messages in a chat (20) / between chats (30). |
| `--no-save-chats` | Don't save each chat to `<folder>/chats/` (saved by default). |
| `--later-pages` | Send only each report's header plus its `--- page N ---` parts and skip reports without them (re-check sets whose first pages had no forecasts). Writes `runbatch_later_pages.jsonl` instead of reply files. |

How it works:

- **One chat takes several messages** (`--per-chat`), as in `/runbatch`, then the next site in the rotation gets the next chat.
- **No message is over the site's limit:** 15K characters for DeepSeek/ChatGPT/Gemini, 8K for the others. Batches are split by report (`=== REPORT <id> | ...` headers) and packed into messages that fit.
- **Every reply line is checked:** it must be JSON, carry a `report_id` that was sent, and have a `forecasts` list. A report without a valid line is sent again (up to 3 times).
- **`<batch>_reply.txt` is written once all of a batch's reports have a valid line,** so `merge_replies.py` works unchanged.
- **Progress lives in `<folder>/runbatch_state.jsonl`:** stop it any time and run it again to carry on.
- **Every chat is saved** at the end of its session, also when a message failed, as `<folder>/chats/<time>_<site>.json` (turns) and `.md` (`## Q` / `## A1` ...). The page is scrolled to the top first, so older turns load as well. If a message ran out of time because its reply streamed in slowly, the reply is taken from the saved chat (message i = answer i, since every session starts a new chat). DeepSeek is not saved this way.
- **Any chat can be exported by hand,** with nothing sent: `python web_llm.py export gemini <chat URL> out.md` (ChatGPT, Gemini; on other sites only the answers).
- **By hand in the browser:** paste `export_chat_console.js` into the DevTools console (F12) on an open Gemini or ChatGPT chat; it downloads `<site>_conversation.md`.
- **A leftover draft in the composer** (ChatGPT keeps unsent text) is cleared before typing, so it is not sent along with the prompt.
- **A site that is logged out is dropped;** one that is rate limited or failing rests 30 minutes.

## Profiles, ports, browser

`cline_profiles.py` mirrors `tool-pipeline/browser-profiles.ts` and `browser-path.ts`:

- **Profile directory:** `~/.cline/<provider>/profile`, or `~/.cline/<provider>/profiles/<name>/profile` for a named profile. The provider is `deepseek-web-v2`, `chatgpt-web`, `gemini-web`, and so on.
- **Debug port:** the stock port (9222 to 9229) plus the Windows session shift plus `portOffset × 10`, taken from `~/.cline/browser-profiles.json`.
- **Which profile:** `RUNBATCH_PROFILE`, otherwise the profile clinemin has active.
- **Browser:** the first of Chrome, Edge, Brave or Chromium that is installed, or `RUNBATCH_BROWSER`.
- **If clinemin already has that profile's browser open,** the script attaches to it and works in a new tab that it closes afterwards. Otherwise it starts the browser and closes it at the end.
- **Sign in** through clinemin as usual, or with `python web_llm.py login <site>` (sites: deepseek uses `python deepseek_browser.py login`).

Other environment variables:

- `RUNBATCH_PYTHON`: the Python that has Playwright, if it isn't this one.
- `WEB_LLM_HEADLESS=1`: run with no visible window.

Files: `runbatch.py` (the loop), `web_llm.py` and `deepseek_browser.py` (page driving, one chat per session), `paste_attach.py` (long text as a pasted file), `cline_profiles.py`, `export_chat_console.js` (chat export from the browser console).
