/**
 * Clipboard inspection for the `/paste` dialog.
 *
 * Split out of the dialog so it can be tested: importing the `.tsx` pulls in
 * OpenTUI's React reconciler, which does not load under vitest.
 */

/**
 * What `/paste` is about to hand the model, described well enough to catch the
 * usual mistake: the clipboard holds something else entirely (an old copy, a
 * URL, half a reply) and the queued "answer" only fails several seconds later,
 * inside a turn.
 */
export interface PasteReplyPreview {
	text: string;
	/** True when `/paste` wrapped the clipboard in a PowerShell fence. */
	wrappedAsCommand: boolean;
	lines: number;
	/** Tool names the reply appears to call, in the order they appear. */
	toolNames: string[];
	/** True when the reply carries a tool envelope of some kind. */
	looksLikeToolCall: boolean;
}

// First words that make a line a shell command rather than prose. PowerShell
// Verb-Noun cmdlets are matched by shape; everything else must be listed.
const BARE_COMMAND_WORDS = new Set([
	"7z",
	"bun",
	"bunx",
	"cargo",
	"cat",
	"cd",
	"choco",
	"cline",
	"cmd",
	"copy",
	"cp",
	"curl",
	"del",
	"dir",
	"docker",
	"dotnet",
	"echo",
	"foreach",
	"findstr",
	"gc",
	"gci",
	"gh",
	"git",
	"go",
	"grep",
	"icacls",
	"if",
	"ipconfig",
	"java",
	"kill",
	"ls",
	"md",
	"mkdir",
	"move",
	"mv",
	"netstat",
	"node",
	"npm",
	"npx",
	"pip",
	"pip3",
	"pnpm",
	"popd",
	"powershell",
	"pushd",
	"pwd",
	"pwsh",
	"py",
	"python",
	"python3",
	"rd",
	"ren",
	"rg",
	"rm",
	"rmdir",
	"robocopy",
	"sc",
	"schtasks",
	"sl",
	"sls",
	"start",
	"taskkill",
	"tasklist",
	"try",
	"type",
	"uv",
	"where",
	"winget",
	"wsl",
	"xcopy",
	"yarn",
]);

const LOWER_CMDLET_RE =
	/^(?:add|clear|compare|convert|convertto|convertfrom|copy|export|expand|compress|format|get|import|invoke|join|measure|move|new|out|remove|rename|resolve|restart|select|set|sort|split|start|stop|test|update|wait|where|write)-[a-z][a-z0-9]*$/;

function isBareCommandLine(line: string): boolean {
	const trimmed = line.trim();
	if (
		/^(?:&\s|\.{1,2}[\\/]|\$[\w:]+(?:\.\w+)*\s*[+-]?=|[A-Za-z]:[\\/])/.test(
			trimmed,
		)
	) {
		return true;
	}
	const first = trimmed.split(/[\s(]/, 1)[0] ?? "";
	// Verb-Noun: Get-ChildItem, Import-Csv, or a common verb in lower case
	// (get-childitem). "Well-known" is prose: its noun starts in lower case.
	if (/^[A-Z][a-z]+-[A-Z][A-Za-z0-9]*$/.test(first)) return true;
	if (LOWER_CMDLET_RE.test(first)) return true;
	// Case-sensitive on purpose: a sentence starts "Git is ...", a command "git".
	return BARE_COMMAND_WORDS.has(first.replace(/\.exe$/, ""));
}

/** A line a script may hold that says nothing about whether it is one. */
function isNeutralLine(line: string): boolean {
	const trimmed = line.trim();
	return (
		trimmed === "" || trimmed.startsWith("#") || /^[{}()|]+;?$/.test(trimmed)
	);
}

/** True when the first line that means anything is a command. */
function startsWithCommand(lines: string[]): boolean {
	const first = lines.find((line) => !isNeutralLine(line));
	return first !== undefined && isBareCommandLine(first);
}

function fence(body: string): string {
	return `\`\`\`powershell\n${body.replace(/^\n+|\s+$/g, "")}\n\`\`\``;
}

/**
 * A reply that is a PowerShell command with no fence (or only an untagged
 * one) and no tool envelope, as happens when the browser copy drops the code
 * block, or when the command was copied straight out of the block. Every
 * provider reads that as a plain text answer, so `/paste` wraps it in a
 * PowerShell fence, which every provider runs as `run_commands`.
 *
 * `/paste` exists to hand a tool call back, so the test is loose: the first
 * line that is not blank or a comment has to look like a command, and the rest
 * may be anything (multi-line scripts, loops, here-strings). A pasted text
 * answer starts with prose and is left alone. The dialog's `c` key overrides
 * the guess: mode `command` wraps whatever is there, `text` wraps nothing.
 */
export type PasteMode = "auto" | "command" | "text";

export function wrapBareCommand(
	text: string,
	mode: PasteMode = "auto",
): string | undefined {
	if (mode === "text") return undefined;
	const forceCommand = mode === "command";
	const trimmed = text.replace(/\r\n/g, "\n").trim();
	if (trimmed === "") return undefined;
	if (/<\s*(?:tool|invoke|manager)\b/i.test(trimmed)) return undefined;
	if (trimmed.includes("*** Begin Patch")) return undefined;

	// One untagged (or plain-text tagged) fence around the whole paste.
	const onlyFence =
		/^```(?:text|txt|plaintext)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(trimmed);
	if (onlyFence) {
		const body = onlyFence[1] ?? "";
		if (body.includes("```")) return undefined;
		if (forceCommand || startsWithCommand(body.split("\n"))) {
			return fence(body);
		}
		return undefined;
	}
	if (trimmed.includes("```")) return undefined;
	if (forceCommand || startsWithCommand(trimmed.split("\n"))) {
		return fence(trimmed);
	}
	return undefined;
}

/**
 * Cheap inspection of the clipboard. The real parse ladder lives in the
 * provider (llms' tool-pipeline) and is the authority on what actually runs;
 * this only has to be right often enough to be useful in a preview. The one
 * thing it changes is a bare command, which it wraps (see `wrapBareCommand`);
 * `text` is what gets sent.
 *
 * It has to know every envelope that ladder dispatches, not just the ones that
 * name a tool. A manager's `<manager>` block, a bare `*** Begin Patch`, and a
 * tagged PowerShell fence all become tool calls (`team_run_task`,
 * `apply_patch`, `run_commands`), and a preview that only knew `<tool>` and
 * `<invoke>` announced every one of them as "no tool call found". The paste ran
 * anyway; the banner just said it would not, which reads as a refusal.
 */
export function describePasteReply(
	raw: string,
	mode: PasteMode = "auto",
): PasteReplyPreview {
	const wrapped = wrapBareCommand(raw, mode);
	const text = wrapped ?? raw.trim();
	const toolNames: string[] = [];

	const invokePattern = /<\s*invoke\s+name\s*=\s*["']([^"']+)["']/gi;
	let match: RegExpExecArray | null;
	while ((match = invokePattern.exec(text)) !== null) {
		if (match[1]) toolNames.push(match[1]);
	}

	const jsonNamePattern = /"(?:name|tool)"\s*:\s*"([^"]+)"/g;
	while ((match = jsonNamePattern.exec(text)) !== null) {
		if (match[1] && !toolNames.includes(match[1])) toolNames.push(match[1]);
	}

	// The envelopes that carry no tool name of their own. Each is named after
	// the tool the provider turns it into, so the preview line reads the same
	// way as it does for a JSON call.
	const hasManagerBlock = /<\s*manager\b/i.test(text);
	if (hasManagerBlock && !toolNames.includes("team_run_task")) {
		toolNames.push("team_run_task");
	}
	const hasPatchBlock = text.includes("*** Begin Patch");
	if (hasPatchBlock && !toolNames.includes("apply_patch")) {
		toolNames.push("apply_patch");
	}
	// Only a tagged fence. An untagged ``` block is quoted text to every
	// provider, which is exactly the mistake this preview exists to catch.
	const hasShellFence = /^\s*```(?:powershell|pwsh|ps1)\b/im.test(text);
	if (hasShellFence && !toolNames.includes("run_commands")) {
		toolNames.push("run_commands");
	}
	return {
		text,
		wrappedAsCommand: wrapped !== undefined,
		lines: text === "" ? 0 : text.split("\n").length,
		toolNames,
		looksLikeToolCall:
			toolNames.length > 0 ||
			/<\s*tool\b/i.test(text) ||
			hasManagerBlock ||
			hasPatchBlock ||
			hasShellFence,
	};
}
