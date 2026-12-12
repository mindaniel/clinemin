/**
 * The human-in-the-loop prompt for the smart web providers.
 *
 * Claude, ChatGPT, DeepSeek, Gemini, Grok, Kimi and Qwen on the web are strong
 * reasoners behind a chat box, not a function-calling API. Handing them our
 * tool-calling contract makes them worse: they spend the turn formatting JSON
 * instead of thinking. So they get a prompt that asks for PowerShell to read
 * with and a patch block to edit with, and the human pastes results back.
 *
 * ## Why editing is a patch block and not PowerShell
 *
 * A PowerShell edit has to survive the chat renderer, the copy, and then
 * PowerShell's own parser — three escaping layers, and `Set-Content` writes
 * system ANSI by default, so a bad round trip corrupts the file silently.
 *
 * The patch grammar has none of that. It is the same format `apply_patch`
 * already parses (see `apply-patch-parser.ts`) — so every provider given this
 * prompt must also be routed to `apply_patch` in `model-tool-routing.ts`, or it
 * writes patches that nothing reads — it carries no angle brackets to pull the
 * model toward its native tool syntax, and a context line that does not match
 * is a loud failure instead of a wrong write.
 *
 * ## Why it lives in `@cline/shared` and not next to the providers
 *
 * `/guide-ai` re-sends these same rules mid-conversation (see `./guide`), and
 * `@cline/shared` sits below `@cline/llms`, so it cannot import the provider
 * package. A second hand-written copy of the patch grammar would drift from
 * this one silently, and the failure mode — a model emitting a patch shape
 * nothing parses — looks like a model problem rather than a stale constant.
 * `@cline/llms` re-exports this so existing provider imports are unchanged.
 */
/**
 * The line `withWebPromptFolder` fills in with a short opener and the working folder.
 *
 * The opener is picked at random from `OPENERS` each time, so chats do not all start
 * with the same sentence: a fixed preamble on every chat is the easiest pattern to
 * spot as automated use.
 */
const OPENER_LINE = "{{OPENER}}";

/** [opener, with-folder tail] -- the tail is added when a working folder is known. */
const OPENERS: ReadonlyArray<readonly [string, string]> = [
	["Send me PowerShell commands to help me with this, a few at a time so I can follow easily.", " My working directory is {folder}."],
	["Can you help me with this using PowerShell? A few commands at a time, so it's easy to follow.", " I'm working in {folder}."],
	["I need some PowerShell to sort this out, just a few commands per reply so I can keep up.", " Working directory: {folder}"],
	["Please walk me through this with PowerShell commands, a couple at a time.", " My project is in {folder}."],
	["Help me fix this with PowerShell, sending a few commands at a time so I can follow along.", " Folder: {folder}"],
];

/** Reading the project, and how commands run. */
const READ_RULES = [
	OPENER_LINE,
	"",
	"Read the relevant files first; I'll paste the output back. Give me one solution, not several.",
	"",
	"Put commands in a ```powershell fence, only that fence runs. When you mention a command you already ran, write it as `inline code` instead.",
	"",
];

/** Editing with a patch block (see the note on patch blocks above). */
const PATCH_EDIT_RULES = [
	"To change a file, don't ask me to edit it by hand, and do not send PowerShell code that writes to the file. Send a patch block for my auto-patcher, exactly like this:",
	"",
	"*** Begin Patch",
	"*** Update File: C:\\full\\path\\to\\file.py",
	"@@ def calc",
	"     unchanged_context_line",
	"-    return x",
	"+    return y",
	"*** End Patch",
	"",
	'- Absolute path after "*** Update File:". "*** Add File:" for a new file, "*** Delete File:" to remove one.',
	'- Context lines start with a space, removed lines with "-", added lines with "+"; indentation after that must match the file exactly. 2-3 context lines around each change.',
	'- One "*** Begin Patch" / "*** End Patch" per reply (several files and "@@" sections inside are fine), not in a code fence, no explanation inside.',
	"",
];

/**
 * Marks a prompt that edits with PowerShell, so `/guide-ai` re-sends the same
 * variant. It is the write call the recipe below ends with.
 */
export const POWERSHELL_EDIT_MARKER = "[IO.File]::WriteAllText";

/**
 * Editing with PowerShell, for a provider that gets patch blocks wrong.
 *
 * Gemini on the web often misses the byte-exact context a patch needs, and
 * writes PowerShell edits even when told not to. So it gets one fixed recipe
 * that avoids the problems in the note above: the text is replaced exactly
 * and a miss throws instead of writing nothing, a CRLF file stays CRLF, and
 * the file is written as UTF-8 without a BOM through .NET (commands run in
 * Windows PowerShell 5.1, where `Set-Content` writes ANSI and
 * `-Encoding UTF8` adds a BOM). The fence is read straight off the page, not
 * copied by hand, and single-quoted here-strings expand nothing, so
 * PowerShell's parser is the only escaping layer left. A patch block the
 * model sends anyway is still applied.
 */
const POWERSHELL_EDIT_RULES = [
	"There is no patch tool here: every change to a file (edit, new file, results, data) is a ```powershell block that I run, so never say you cannot write files.",
	"",
	"To edit a file, send one ```powershell block that replaces exact text, in exactly this shape:",
	"",
	"```powershell",
	"$p = 'C:\\full\\path\\to\\file.py'",
	"$old = @'",
	"    return x",
	"'@",
	"$new = @'",
	"    return y",
	"'@",
	"$t = [IO.File]::ReadAllText($p)",
	'if ($t.Contains("`r`n")) { $old = $old -replace "(?<!`r)`n", "`r`n"; $new = $new -replace "(?<!`r)`n", "`r`n" }',
	'if (-not $t.Contains($old)) { throw "old text not found in $p" }',
	`${POWERSHELL_EDIT_MARKER}($p, $t.Replace($old, $new), [Text.UTF8Encoding]::new($false))`,
	"```",
	"",
	"- $old is copied exactly from the file, enough lines to be unique; for more edits repeat the $old, $new and Replace lines. The closing '@ starts its line.",
	"",
	"To write a whole file:",
	"",
	"```powershell",
	"$p = 'C:\\full\\path\\to\\out.jsonl'",
	"$text = @'",
	'{"id": 1, "label": "a"}',
	"'@",
	`${POWERSHELL_EDIT_MARKER}($p, $text + "\`n", [Text.UTF8Encoding]::new($false))`,
	"```",
	"",
	'- Big output: at most 80 lines per reply; later parts append with [IO.File]::AppendAllText($p, $text + "`n", [Text.UTF8Encoding]::new($false)).',
	"- Never Set-Content, Out-File or > (they change the encoding).",
	"",
];

const CLOSING = [
	"I'll paste back what happened.",
];

export const SIMPLE_WEB_SYSTEM_PROMPT = [
	...READ_RULES,
	...PATCH_EDIT_RULES,
	...CLOSING,
].join("\n");

/** `SIMPLE_WEB_SYSTEM_PROMPT` with PowerShell edits in place of patch blocks. */
export const SIMPLE_WEB_POWERSHELL_EDIT_PROMPT = [
	...READ_RULES,
	...POWERSHELL_EDIT_RULES,
	...CLOSING,
].join("\n");

/**
 * Fill the opener line: a random opener from `OPENERS`, plus the session's working
 * folder when there is one. Without the folder the model has no idea where "the
 * project" is and opens with `Get-Location` or guesses a path. `pick` chooses the
 * opener (tests pass a fixed one). A prompt without the line is returned unchanged.
 */
export function withWebPromptFolder(
	prompt: string,
	folder?: string,
	pick: number = Math.floor(Math.random() * OPENERS.length),
): string {
	const trimmed = folder?.trim();
	const [opener, tail] = OPENERS[pick % OPENERS.length];
	const line = trimmed ? opener + tail.replace("{folder}", () => trimmed) : opener;
	return prompt.replace(OPENER_LINE, () => line);
}

/** The prompt with its opener line removed: the part that is the same in every chat. */
export function webPromptRules(prompt: string): string {
	return prompt.replace(`${OPENER_LINE}\n\n`, "");
}
