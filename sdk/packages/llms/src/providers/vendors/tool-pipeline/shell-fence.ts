/**
 * Code fences that are commands, not files.
 *
 * Every web provider is told (see `simple-system-prompt.ts`) to send shell
 * commands and get their output pasted back, and every one of them answers with
 * a fence rather than the `<tool>` contract at least some of the time. The
 * shared fallback in `parseFallbackToolUses` reads a fence as an `editor` call —
 * "create this file" — which is right for a code fence and catastrophically
 * wrong for a command one: `Get-ChildItem -Recurse` gets written to disk as a
 * file, the command never runs, and the model is told the write succeeded.
 *
 * This ran for a while as a private pre-filter inside `claude-web.ts`, which
 * meant Claude was the only provider that did not write commands to files.
 * Kimi, ChatGPT, Gemini, Qwen, Grok and DeepSeek all shared the bug. It lives
 * here so a vendor gets the behaviour by using the shared fallback rather than
 * by remembering to copy a helper.
 *
 * The language tag is required and a bare ``` fence is never treated as a
 * command: an unlabelled fence is how a model quotes output or shows an
 * example, and running those would be a disaster. The list mirrors
 * `SHELL_FENCE_OPEN_RE` in `manager-block.ts`, which does the same job one
 * layer up for a manager's `<manager>` blocks.
 */
export const SHELL_FENCE_LANGUAGES = new Set([
	"powershell",
	"pwsh",
	"ps1",
	"bash",
	"shell",
	"sh",
	"zsh",
	"cmd",
	"bat",
	"console",
	"terminal",
]);

export function isShellFenceLanguage(lang: string | undefined): boolean {
	return SHELL_FENCE_LANGUAGES.has((lang ?? "").toLowerCase().trim());
}

/**
 * Flags a model may write after the fence language:
 *
 *     ```powershell -timeout 600
 *     ```powershell -echo
 *
 * `-timeout` is seconds (`600`, `600s`, `10m`), and `-echo` runs the command in
 * the background with its output reported back when it ends. They become the
 * `timeout_seconds` / `echo` fields of the `run_commands` call. Anything else
 * on the line is ignored, as it always was.
 */
export function parseShellFenceFlags(rest: string | undefined): {
	timeout_seconds?: number;
	echo?: true;
} {
	const text = rest ?? "";
	const flags: { timeout_seconds?: number; echo?: true } = {};
	const timeout =
		/(?:^|\s)-{1,2}timeout(?:\s*[=:]\s*|\s+)(\d+(?:\.\d+)?)\s*([smh])?(?=\s|$)/i.exec(
			text,
		);
	if (timeout) {
		const unit = (timeout[2] ?? "s").toLowerCase();
		const factor = unit === "h" ? 3600 : unit === "m" ? 60 : 1;
		const seconds = Number(timeout[1]) * factor;
		if (Number.isFinite(seconds) && seconds > 0) {
			flags.timeout_seconds = seconds;
		}
	}
	if (/(?:^|\s)-{1,2}echo(?=\s|$)/i.test(text)) {
		flags.echo = true;
	}
	return flags;
}

/**
 * More text than this after the last shell fence makes the reply a report.
 *
 * A model asking for a command writes the fence last, or adds a line such as
 * "waiting for the output". A model reporting what it did quotes the command
 * it ran and goes on to the results. Running that quote again once relaunched
 * a 55 GB job twice over the copy already running, so the fences in a report
 * stay text.
 */
const REPORT_TAIL_CHARS = 400;

/**
 * Closing words of a model waiting on the command it just wrote. A report
 * says what the output showed; it does not ask for it.
 */
const ASKS_FOR_OUTPUT_RE =
	/\b(?:paste|share|send|post|show me|give me)\b[^.!?]{0,40}\b(?:output|results?)\b|\b(?:once|after|when) you(?:'ve| have)? (?:run|ran|execute)\b|\bwaiting for (?:the|its|your) (?:output|results?)\b|\bI(?:'ll| will) (?:continue|proceed) (?:once|after|when)\b/i;

/**
 * A model saying what it is about to find out ("Let me check whether the
 * driver was downloaded", "I'll confirm the version") is waiting on the
 * command above. A report says what it found. Checked over the whole tail,
 * because the model often explains first and ends with a question to the user.
 */
const ANNOUNCES_NEXT_STEP_RE =
	/\b(?:let me|let's|I(?:'ll| will|'m going to))\s+(?:first\s+|now\s+|quickly\s+)?(?:check|see|confirm|verify|look|inspect|find out|figure out|test|diagnose|investigate)\b/i;

/**
 * True when `textAfterLastFence`, the rest of a reply after its last shell
 * fence, is long enough that the fences above it are quotes in a report, not
 * commands to run.
 */
export function isReportAfterShellFence(textAfterLastFence: string): boolean {
	const tail = textAfterLastFence.replace(/\s+/g, " ").trim();
	if (tail.length <= REPORT_TAIL_CHARS) return false;
	// A long tail that ends by asking for the output (an answer to a side
	// question, then "paste the output and I'll continue") is still a request.
	if (ANNOUNCES_NEXT_STEP_RE.test(tail)) return false;
	return !ASKS_FOR_OUTPUT_RE.test(tail.slice(-REPORT_TAIL_CHARS));
}

/**
 * Pull shell fences out of a reply and turn each into a `run_commands` call.
 *
 * Returns the text with those fences removed, so a caller can hand the rest to
 * a fence-to-file parser without it seeing the commands. When the session has
 * no `run_commands` tool the text comes back untouched: a shell fence we cannot
 * run has to stay visible, because silently deleting it would leave the model
 * believing it asked for something. A reply that is a report (see
 * `isReportAfterShellFence`) also comes back untouched.
 */
export function extractShellFenceCommands(
	text: string,
	availableToolNames: string[],
): {
	remainingText: string;
	toolUses: { name: string; arguments: Record<string, unknown> }[];
} {
	if (!availableToolNames.includes("run_commands")) {
		return { remainingText: text, toolUses: [] };
	}

	const fencePattern = /```([\w+-]*)([^\r\n`]*)\r?\n([\s\S]*?)```/g;
	let lastShellFenceEnd = -1;
	for (const match of text.matchAll(fencePattern)) {
		if (isShellFenceLanguage(match[1]) && match[3].trim()) {
			lastShellFenceEnd = (match.index ?? 0) + match[0].length;
		}
	}
	if (
		lastShellFenceEnd >= 0 &&
		isReportAfterShellFence(text.slice(lastShellFenceEnd))
	) {
		return { remainingText: text, toolUses: [] };
	}

	const toolUses: { name: string; arguments: Record<string, unknown> }[] = [];
	const remainingText = text.replace(
		fencePattern,
		(full: string, lang: string, rest: string, code: string) => {
			if (!isShellFenceLanguage(lang)) {
				return full;
			}
			const command = code.replace(/\s+$/, "");
			if (!command.trim()) {
				return full;
			}
			toolUses.push({
				name: "run_commands",
				arguments: { commands: [command], ...parseShellFenceFlags(rest) },
			});
			return "";
		},
	);

	return { remainingText, toolUses };
}
