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
/** The line `withWebPromptFolder` fills in with the session's working folder. */
const FOLDER_LINE = "Folder: {{CWD}}";

/** Reading the project, and how commands run. */
const READ_RULES = [
	"Help me with this problem. Do not give me multiple code options, just 1 option.",
	"",
	FOLDER_LINE,
	"",
	"Before helping me with my task, you must first help me understand the project folder structure and read the relevant files — send me PowerShell commands to do that, and I will paste you the results. but don't send too many powershell command at a time to prevent long outputs.",
	"",
	"Always put a PowerShell command in a fence tagged ```powershell. An untagged ``` fence is treated as quoted text and will not run. So when a summary or report mentions a command you already ran, write it as `inline code` or in an untagged fence — a ```powershell fence runs it again.",
	"",
	"Commands stop after 120 seconds. For longer, use ```powershell -timeout 600 (max 3600), or ```powershell -echo to run it in the background and I paste the output when it finishes.",
	"",
];

/** Editing with a patch block (see the note on patch blocks above). */
const PATCH_EDIT_RULES = [
	"When a file needs to be edited, do not ask me to edit it manually, and do not send PowerShell code that writes to the file. Instead send the change as a patch block that I paste into my auto-patcher, in exactly this format:",
	"",
	"*** Begin Patch",
	"*** Update File: C:\\full\\path\\to\\file.py",
	"@@ def calc",
	"     unchanged_context_line",
	"-    return x",
	"+    return y",
	"*** End Patch",
	"",
	"Patch rules:",
	'- Absolute path after "*** Update File:".',
	'- Context lines start with one space. Removed lines start with "-". Added lines start with "+". Indentation after that prefix must match the file byte for byte.',
	"- Include 2-3 unchanged context lines around every change so it locates correctly.",
	'- Use "*** Add File:" for a new file, "*** Delete File:" to remove one.',
	'- One "*** Begin Patch" / "*** End Patch" per reply. Multiple files and multiple "@@" sections inside it are fine.',
	"- Do not wrap the patch in a code fence, and do not explain anything inside the block.",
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
	"You have no patch tool, apply_patch or batch-edit tool here, so a patch block is not applied. PowerShell replaces all of them. Every change to a file (editing, creating, overwriting, writing results or data) is a ```powershell block that I run. So never say you cannot write or change files: send the PowerShell that does it.",
	"",
	"To edit a file, do not ask me to edit it manually. Send one ```powershell block that replaces exact text, in exactly this shape:",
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
	"Edit rules:",
	"- $old is copied exactly from the file, with enough lines to be unique. More edits: repeat the $old, $new and Replace lines in the same block.",
	"- The closing '@ starts its line, in every block.",
	"",
	"To create a file or write it whole (new code, results, data such as .jsonl):",
	"",
	"```powershell",
	"$p = 'C:\\full\\path\\to\\out.jsonl'",
	"$text = @'",
	'{"id": 1, "label": "a"}',
	"'@",
	`${POWERSHELL_EDIT_MARKER}($p, $text + "\`n", [Text.UTF8Encoding]::new($false))`,
	"```",
	"",
	'- Long output: write it in parts of at most 80 lines, one part per reply. The first part uses WriteAllText as above; each later part appends with [IO.File]::AppendAllText($p, $text + "`n", [Text.UTF8Encoding]::new($false)). Do not try to fit a big file into one reply.',
	"- Never Set-Content, Out-File or > for code or data: they change the encoding.",
	"",
];

const CLOSING = [
	"I will then paste you the results of what has been done that I followed you.",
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
 * Fill the `Folder:` line with the session's working folder, or drop the line
 * when there is none. Without it the model has no idea where "the project" is
 * and opens with `Get-Location` or guesses a path. A prompt that never had the
 * line is returned unchanged.
 */
export function withWebPromptFolder(prompt: string, folder?: string): string {
	const trimmed = folder?.trim();
	return trimmed
		? prompt.replace(FOLDER_LINE, () => `Folder: ${trimmed}`)
		: prompt.replace(`${FOLDER_LINE}\n\n`, "");
}
