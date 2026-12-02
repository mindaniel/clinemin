"""
paste_attach.py -- long documents as a pasted-file attachment, for
deepseek_browser.py and web_llm.py (the same way as clinemin's
tool-pipeline/paste-attachment.ts).

chat.deepseek.com and chatgpt.com turn a long paste (Ctrl+V) into an attached
text file. A prompt marks its document with a line holding ATTACH_MARKER: the
text before it is typed as the message, the text after it is pasted and goes
in as the file. Only marked text is ever attached; the instructions stay in
the typed message so the model does not read them as part of the document.

The typed part keeps the usual message cap (user rule 2026-11-17: no long
messages); the attachment has its own cap, ATTACH_MAX.
"""

ATTACH_MARKER = "<<<ATTACH>>>"
ATTACH_MAX = 40_000
# Sites whose paste -> file path was checked (clinemin, Nov 2026)
ATTACH_SITES = {"deepseek", "chatgpt"}
# Typed when everything went in as the file
FILE_ONLY_MESSAGE = "My full message is in the attached file. Read all of it and follow the instructions in it."

# Page function: paste `text` into the composer like Ctrl+V. True when the
# page handled the paste itself (it took it as a file, or at least claimed it).
PASTE_JS = r"""([sel, text]) => {
  const ed = document.querySelector(sel);
  if (!ed) return false;
  ed.focus();
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  return !ed.dispatchEvent(new ClipboardEvent('paste', {clipboardData: dt, bubbles: true, cancelable: true}));
}"""


def split(prompt):
    """(typed, attachment). attachment is "" when there is no marker or the
    whole prompt is short enough to type (marker dropped)."""
    at = prompt.find(ATTACH_MARKER)
    if at < 0:
        return prompt, ""
    head = prompt[:at].strip()
    body = prompt[at + len(ATTACH_MARKER):].strip()
    return head, body


def plain(prompt):
    """The prompt with the marker removed, for routes that cannot attach."""
    head, body = split(prompt)
    return "\n\n".join(x for x in (head, body) if x)


def plan(name, prompt, limit):
    """How `name` would send `prompt`: (typed, attachment, refusal). refusal is
    a message when it must not be sent at all."""
    head, body = split(prompt)
    whole = plain(prompt)
    if not body or len(whole) <= limit:
        if len(whole) > limit:
            return whole, "", f"{name}: prompt {len(whole):,} chars > {limit:,}, not sent"
        return whole, "", None
    if name not in ATTACH_SITES:
        return head, body, f"{name}: prompt {len(whole):,} chars > {limit:,} and no file attach here, not sent"
    if len(head) > limit:
        return head, body, f"{name}: message {len(head):,} chars > {limit:,}, not sent"
    if len(body) > ATTACH_MAX:
        return head, body, f"{name}: attachment {len(body):,} chars > {ATTACH_MAX:,}, not sent"
    return head or FILE_ONLY_MESSAGE, body, None
