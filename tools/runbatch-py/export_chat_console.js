// Save a whole Gemini or ChatGPT conversation as markdown, by hand.
// Open the chat, press F12, paste this into the Console and press Enter:
// the page scrolls to the top until no older turns load, then downloads
// <site>_conversation.md with "## Q" / "## A1", "## A2", ... sections.
// Nothing is sent. web_llm.py's EXPORT does the same from runbatch.
(async () => {
  // ---------- config ----------
  const SCROLL_DELAY = 700;   // ms between scrolls
  const MAX_SCROLLS = 400;    // safety cap

  const SITES = {
    gemini: {
      answers: "model-response message-content, model-response-content .markdown",
      questions: "user-query-content, .query-text",
    },
    chatgpt: {
      answers: '[data-markdown-text-style="assistant-message"], [data-message-author-role="assistant"] .markdown',
      questions: '[data-message-author-role="user"], [class~="group/user-message"]',
    },
  };
  const site = location.host.includes("gemini") ? "gemini" : "chatgpt";
  const { answers: aSel, questions: qSel } = SITES[site];
  const FILE_NAME = `${site}_conversation.md`;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const nodes = () => [
    ...[...document.querySelectorAll(aSel)].map(n => ({ type: "answer", node: n })),
    ...[...document.querySelectorAll(qSel)].map(n => ({ type: "question", node: n })),
  ];

  // ---------- 1. scroll up until no older turns load ----------
  // the chat scrolls inside its own box (Gemini: infinite-scroller), not the window
  const scrollers = () => {
    const first = nodes()[0]?.node;
    const out = [];
    for (let el = first && first.parentElement; el; el = el.parentElement) {
      const st = getComputedStyle(el);
      if (el.scrollHeight > el.clientHeight + 50 && /(auto|scroll)/.test(st.overflowY)) out.push(el);
    }
    return out.length ? out : [document.scrollingElement || document.body];
  };
  console.log("Scrolling to load all messages...");
  let last = "", stable = 0;
  for (let i = 0; i < MAX_SCROLLS && stable < 3; i++) {
    for (const el of scrollers()) el.scrollTop = 0;
    window.scrollTo(0, 0);
    await sleep(SCROLL_DELAY);
    const key = nodes().length + ":" + scrollers().map(e => e.scrollHeight).join(",");
    stable = key === last ? stable + 1 : 0;
    last = key;
  }

  // ---------- 2. HTML -> markdown ----------
  function htmlToMarkdown(root) {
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

  // ---------- 3. turns in page order ----------
  const all = nodes().sort((a, b) =>
    a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  const top = all.filter(x => !all.some(y => y !== x && y.node.contains(x.node)));   // no nested repeats
  if (!top.length) { console.warn("No messages found: the page's selectors may have changed."); return; }

  const parts = [`# ${site} conversation export\n\n${location.href}`];
  let n = 0;
  for (const { type, node } of top) {
    const md = htmlToMarkdown(node);
    if (!md) continue;
    parts.push(type === "question" ? `## Q\n\n${md}` : `## A${++n}\n\n${md}`);
  }
  const text = parts.join("\n\n") + "\n";

  // ---------- 4. download ----------
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: FILE_NAME });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  console.log(`Downloaded ${FILE_NAME} (${text.length} chars, ${n} answers, ${top.length - n} questions).`);
})();
