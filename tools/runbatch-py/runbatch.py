"""runbatch.py -- clinemin's /runbatch in plain Python, through the web chats
signed in in clinemin's own browser profiles (~/.cline/<provider>/profile; see
cline_profiles.py and README.md).

    python3 runbatch.py batches_recheck/part01 --prompt prompt_runbatch.txt
    python3 runbatch.py batches/part03 --prompt prompt_runbatch.txt --sites deepseek,chatgpt --per-chat 6

Like /runbatch: one chat takes several messages in a row (the rules once, then
"next reports"), a new chat every --per-chat messages, and the sites take turns
chat by chat (--sites order, DeepSeek first by default). Unlike clinemin it
never sends a message over the site's limit (15K ChatGPT/Gemini/DeepSeek, 8K
the others; user rule): batches are split by report into messages that fit.

Replies are checked line by line (JSON, report_id of a report that was sent,
"forecasts" a list). A batch's <name>_reply.txt is written once every report
in it has a valid line, so merge_replies.py works unchanged. Progress is kept
in <folder>/runbatch_state.jsonl: stop it any time and run it again to go on.
A site that is logged out is dropped; rate limited or failing, it rests 30 min.
"""
import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # web_llm.py etc. sit next to this file
import web_llm  # noqa: E402

SITES = "deepseek,chatgpt,gemini,copilot,qwen,claude,grok,kimi"
MAX_TRIES = 3
# messages per chat where a site stalls on longer chats (2026-12-02: ChatGPT
# stops answering on the 3rd long message of a chat; 2 work every time)
PER_CHAT_CAP = {"chatgpt": 2, "copilot": 4}   # copilot: 5th message stalls


def rules_text(prompt_file):
    """The batch prompt without its 'reply OK' hand-shake: here the rules go
    in the first message together with the first reports."""
    t = Path(prompt_file).read_text(encoding="utf-8")
    t = t.split("Reply to this message with only")[0].strip()
    return t + "\n\nThe first reports follow. Write the JSON lines for them now."


def reports(batch):
    text = batch.read_text(encoding="utf-8")
    return [(re.match(r"=== REPORT (\S+)", p).group(1), p.strip())
            for p in re.split(r"(?m)^(?==== REPORT )", text)[1:]]


def fit(rep, room):
    """Trim one report to room chars: keep the head and the later (forecast) pages."""
    if len(rep) <= room:
        return rep
    return rep[:2500] + "\n[...]\n" + rep[-(room - 2507):]


def later_pages(rep, head=1200):
    """Header + the '--- page N ---' parts only (the recheck set: pages 1-3
    already gave no forecasts, so only the later pages are new). None when the
    report has no later pages: nothing new to read."""
    m = re.search(r"(?m)^--- page \d+ ---", rep)
    if not m:
        return None
    return rep[:min(head, m.start())].rstrip() + "\n[...]\n" + rep[m.start():]


def parse(reply, want, key="forecasts"):
    """{report_id: one-line JSON} for every JSON object in the reply that names a
    report we sent and carries the `key` list -- one object per line, or spread
    over several lines / inside a code block (Claude pretty-prints)."""
    got, dec, text, i = {}, json.JSONDecoder(), reply or "", 0
    # Claude's page shows typographic quotes: “report_id”: “123” is not JSON
    text = text.replace("\u201c", '"').replace("\u201d", '"')
    while True:
        i = text.find("{", i)
        if i < 0:
            break
        try:
            o, end = dec.raw_decode(text, i)
        except ValueError:
            i += 1
            continue
        if isinstance(o, dict):
            rid = str(o.get("report_id", "")).strip()
            if rid in want and isinstance(o.get(key), list):
                got[rid] = json.dumps(o, ensure_ascii=False)
        i = end
    return got

def limit(site):
    return 15000 if site == "deepseek" else web_llm.prompt_limit(site)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--sites", default=SITES)
    ap.add_argument("--per-chat", type=int, default=6, help="messages per chat before a new one")
    ap.add_argument("--gap", type=int, default=20, help="seconds between messages in a chat")
    ap.add_argument("--rest", type=int, default=30, help="seconds between chats")
    ap.add_argument("--worker", default="0/1",
                    help="i/n: this run takes every n-th batch starting at i, so n runs "
                         "(each with its own --sites) can work in parallel on one folder")
    ap.add_argument("--key", default="forecasts",
                    help="list field every reply line must carry (default forecasts)")
    ap.add_argument("--temporary", action="store_true",
                    help="anonymous chats: temporary chat where the site has one; DeepSeek's "
                         "chat is deleted afterwards; Kimi has no such mode (normal chat)")
    ap.add_argument("--later-pages", action="store_true",
                    help="send only the header + '--- page N ---' parts; skip reports without them "
                         "(recheck set). Their batches get no reply file; merge only what came back.")
    ap.add_argument("--no-save-chats", action="store_true",
                    help="do not save each chat to <folder>/chats/ (saved by default; a reply "
                         "that came in after its wait ran out is taken from the saved chat)")
    a = ap.parse_args()

    folder = Path(a.folder)
    state = folder / "runbatch_state.jsonl"
    rules = rules_text(a.prompt)
    sites = [s.strip() for s in a.sites.split(",") if s.strip()]
    done, tries, off = {}, {}, {}
    if state.exists():
        for line in state.read_text(encoding="utf-8").splitlines():
            o = json.loads(line)
            done[o["rid"]] = o
    batches = sorted(b for b in folder.glob("batch_*.txt") if "_reply" not in b.name)
    wi, wn = (int(x) for x in a.worker.split("/"))
    batches = batches[wi::wn]
    replied = lambda b: bool(list(folder.glob(b.stem + "_reply*.txt")))
    todo = [(b, rid, rep) for b in batches if not replied(b)
            for rid, rep in reports(b) if rid not in done]
    skipped = set()
    if a.later_pages:
        slim = [(b, rid, later_pages(rep)) for b, rid, rep in todo]
        skipped = {rid for _, rid, rep in slim if rep is None}
        todo = [t for t in slim if t[2] is not None]
        print(f"--later-pages: {len(skipped)} reports have no later pages, skipped", flush=True)
    print(f"{len(todo)} reports to do in {sum(not replied(b) for b in batches)} batches; "
          f"sites {', '.join(sites)}", flush=True)

    turn = 0
    while todo:
        live = [s for s in sites if off.get(s, 0) < time.time()]
        if not live:
            wait = min(off.values()) - time.time()
            if wait > 1e9:
                print("every site is logged out -- stopping", flush=True)
                break
            print(f"all sites resting, waiting {wait / 60:.0f} min", flush=True)
            time.sleep(max(60, wait))
            continue
        site = live[turn % len(live)]
        turn += 1

        # build this chat's messages from the next reports
        msgs, sent, q = [], [], list(todo)
        while q and len(msgs) < min(a.per_chat, PER_CHAT_CAP.get(site, a.per_chat)):
            head = rules + "\n\n" if not msgs else "Next reports, same rules:\n\n"
            room = limit(site) - len(head) - 300
            group, size = [], 0
            while q:
                r = fit(q[0][2], room)
                if group and size + len(r) > room:
                    break
                group.append((q.pop(0), r))
                size += len(r) + 2
            msgs.append(head + "\n\n".join(r for _, r in group))
            sent.append(group)

        t0 = time.time()
        saved = None if a.no_save_chats or site == "deepseek" else \
            folder / "chats" / f"{time.strftime('%Y%m%d_%H%M%S')}_{site}.json"
        who, code, replies, err = site, *web_llm.ask_session(
            site, msgs, timeout=600, temporary=a.temporary, gap=a.gap, export=saved)
        recovered = 0
        if saved and saved.exists() and len(replies) < len(msgs):
            # a slow stream: ask() gave up on a message whose answer did arrive later.
            # The chat is new for this session, so answer i belongs to message i.
            try:
                answers = [t["text"] for t in json.loads(saved.read_text(encoding="utf-8"))
                           if t["role"] == "answer"]
            except Exception:
                answers = []
            while len(replies) < min(len(msgs), len(answers)):
                replies.append(answers[len(replies)])
                recovered += 1
        n_ok = 0
        with state.open("a", encoding="utf-8") as fh:
            for i, group in enumerate(sent):
                want = {it[1] for it, _ in group}
                got = parse(replies[i], want, a.key) if i < len(replies) else {}
                if i < len(replies) and not got:      # keep it: why did nothing parse?
                    with (folder / "runbatch_bad_replies.txt").open("a", encoding="utf-8") as bad:
                        bad.write(f"\n===== {time.strftime('%F %T')} {site} message {i + 1} =====\n"
                                  f"{replies[i][:4000]}\n")
                for (b, rid, _), _r in group:
                    if rid in got:
                        done[rid] = {"rid": rid, "batch": b.name, "site": site, "line": got[rid]}
                        fh.write(json.dumps(done[rid], ensure_ascii=False) + "\n")
                        n_ok += 1
                    elif i < len(replies):          # answered but no valid line for it
                        tries[rid] = tries.get(rid, 0) + 1
        n_sent = sum(len(g) for g in sent)
        print(f"{time.strftime('%H:%M')} {site}: {len(replies)}/{len(msgs)} messages, "
              f"{n_ok}/{n_sent} reports ok, {time.time() - t0:.0f}s"
              + (f", {recovered} taken from the saved chat" if recovered else "")
              + ("" if code == 0 else f"  (exit {code}: {err.strip()[-120:]})"), flush=True)
        if code == 2:
            off[site] = float("inf")
        elif code != 0:
            off[site] = time.time() + 1800

        todo = [t for t in todo if t[1] not in done and tries.get(t[1], 0) < MAX_TRIES]
        for b in batches:
            ids = [rid for rid, _ in reports(b)]
            if not a.later_pages and not replied(b) and all(i in done for i in ids):
                (folder / f"{b.stem}_reply.txt").write_text(
                    "\n".join(done[i]["line"] for i in ids) + "\n", encoding="utf-8")
        if todo:
            time.sleep(a.rest)

    if a.later_pages:
        # one file with every line that came back; merge these by hand (they
        # REPLACE the reports' old lines), batches stay without reply files
        out = folder / "runbatch_later_pages.jsonl"
        out.write_text("".join(json.dumps(done[r], ensure_ascii=False) + "\n" for r in done),
                       encoding="utf-8")
        print(f"finished: {len(done)} reports answered -> {out}", flush=True)
        return
    left = [b.name for b in batches if not replied(b)]
    print(f"finished: {len(batches) - len(left)}/{len(batches)} batches have a reply file"
          + (f"; given up after {MAX_TRIES} tries: "
             f"{[r for r, n in tries.items() if n >= MAX_TRIES and r not in done]}" if left else ""),
          flush=True)


if __name__ == "__main__":
    main()
