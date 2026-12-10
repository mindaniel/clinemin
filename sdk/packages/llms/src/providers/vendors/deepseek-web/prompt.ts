import type {
	LanguageModelV2FunctionTool,
	LanguageModelV2Message,
	LanguageModelV2Prompt,
} from "@ai-sdk/provider";
import { extractRawWebMessage } from "@cline/shared";
import { isSyntheticUserText } from "../tool-pipeline/continuation-note";

// ── Prompt building (the web endpoint only accepts a flat `prompt` string) ──

const DEFAULT_AUTO_HISTORY_WINDOW = 20;

/** Opens the user message a context compaction leaves (`buildSummaryMessage` in core). */
export const COMPACTION_SUMMARY_PREFIX = "Context summary:";

/** Loose view over any LanguageModelV2 content part for text extraction. */
type PromptPart = {
	type?: string;
	text?: unknown;
	toolName?: unknown;
	toolCallId?: unknown;
	// Legacy (AI SDK v1) tool-result shape.
	result?: unknown;
	// AI SDK v2 tool-result shape: { type, value } | { type: "content", value: ... }.
	output?: unknown;
};

function toPromptParts(message: LanguageModelV2Message): PromptPart[] {
	if (Array.isArray(message.content)) {
		return message.content as unknown as PromptPart[];
	}
	return [{ type: "text", text: String(message.content ?? "") }];
}

/**
 * Convert an AI SDK v2 tool-result `output` into a plain string so the model
 * can see the tool's result. v2 uses `output` (not v1's `result`) with one of
 * several shapes:
 *   - { type: "text",        value: string }
 *   - { type: "json",        value: JSONValue }
 *   - { type: "error-text",  value: string }
 *   - { type: "error-json",  value: JSONValue }
 *   - { type: "content",     value: Array<{ type: "text", text } | { type: "media", ... }> }
 * Without this, the web provider silently swallowed every tool result (the
 * model kept asking "did you actually create it?" because it never saw the
 * command output).
 */
function toolResultOutputText(output: unknown): string {
	if (output == null) return "";
	if (typeof output === "string") return output;

	const out = output as {
		type?: string;
		value?: unknown;
	};

	if (out.type === "text" || out.type === "error-text") {
		return typeof out.value === "string" ? out.value : String(out.value ?? "");
	}

	if (out.type === "json" || out.type === "error-json") {
		return typeof out.value === "string"
			? out.value
			: JSON.stringify(out.value);
	}

	if (out.type === "content") {
		const items = out.value as Array<{
			type?: string;
			text?: string;
			data?: string;
			mediaType?: string;
		}>;
		if (Array.isArray(items)) {
			return items
				.map((item) => {
					if (item.type === "text" && typeof item.text === "string") {
						return item.text;
					}
					if (item.type === "media") {
						const mime =
							typeof item.mediaType === "string" ? ` [${item.mediaType}]` : "";
						const body = typeof item.data === "string" ? item.data : "";
						return `[media${mime}]${body ? ` ${body}` : ""}`;
					}
					return "";
				})
				.filter((t) => t.length > 0)
				.join("\n");
		}
	}

	return JSON.stringify(output);
}

function promptPartText(part: PromptPart): string {
	if (typeof part.text === "string" && part.text.length > 0) return part.text;
	if (part.type === "tool-result" || part.type === "tool_result") {
		// v2 shape takes precedence; fall back to the core SDK's `content`
		// field or the legacy `result` field.
		if (part.output !== undefined) return toolResultOutputText(part.output);
		if ((part as { content?: unknown }).content !== undefined) {
			return toolResultOutputText((part as { content?: unknown }).content);
		}
		if (part.result !== undefined) {
			return typeof part.result === "string"
				? part.result
				: JSON.stringify(part.result);
		}
	}
	return "";
}

/**
 * Serialize the AI SDK prompt into DeepSeek's flat `prompt` string. For
 * multi-turn conversations a bounded rolling window of recent turns is stitched
 * in so the agent keeps context across turns.
 */
export interface MessagesToPromptOptions {
	/** Number of most-recent turns to fold into the flat prompt (default: global). */
	historyWindow?: number;
	/**
	 * Label prefix for prior user messages. Defaults to "User". v2 uses
	 * "Previous user message" so the model reads it as context, not a fresh
	 * instruction, and doesn't re-answer it.
	 */
	userLabel?: string;
	/**
	 * Label prefix for the FINAL user message only, overriding `userLabel`.
	 * v2 uses "Note" for the runtime's synthetic "Use tool to continue..."
	 * continuation, so the current directive is not framed as stale context.
	 */
	lastUserLabel?: string;
	/**
	 * Legacy label prefix for tool results: `<label>: (<tool>) <raw output>`.
	 * Only claude-web sets it, because it rewrites those segments into prose.
	 * Unset, each operation is rendered by `formatToolResult` instead.
	 */
	toolResultLabel?: string;
	/**
	 * Cap each tool result at this many lines. The whole flattened prompt goes
	 * to the web endpoint in a single request, so one `read_files` of a large
	 * file can push it past what the chat backend will answer — it returns an
	 * empty stream rather than an error. Unset means no cap, which is what
	 * every caller but DeepSeek Web wants (`claude-web` truncates on its own
	 * after this formatter runs, and capping here would truncate twice).
	 */
	toolResultMaxLines?: number;
	/**
	 * Keep the task the model is working on visible in every turn. Off by
	 * default; DeepSeek Web turns it on.
	 *
	 * Two things went wrong without it, both from the same source — the runtime
	 * appends a synthetic "use a tool to continue" note after every tool round,
	 * and the flat prompt has no way to tell that note apart from something the
	 * user typed:
	 *
	 * 1. Each round costs three turns (assistant, tool result, note), so a
	 *    `historyWindow` of 20 holds barely six rounds. The message stating the
	 *    task scrolls out and never comes back.
	 * 2. What is left repeats that same note once per round, so the last thing
	 *    the model reads — the strongest position in the prompt — is a generic
	 *    "continue" with no subject.
	 *
	 * So the model receives a wall of tool output and seven identical nudges,
	 * and correctly answers that it was never told the problem.
	 *
	 * With this on: repeated notes collapse to the final one, that note carries
	 * the task, and if the task scrolled out entirely it is restated above the
	 * window. "Real" excludes the note and the paste carrier prompt
	 * (`isSyntheticUserText`) so the turn never re-anchors to our own
	 * placeholder text.
	 */
	keepTaskVisible?: boolean;
	/**
	 * Carry a digest of the turns that scrolled out of `historyWindow`. Off by
	 * default; DeepSeek Web turns it on.
	 *
	 * DeepSeek Web opens a brand-new chat for every request, so the flat prompt
	 * is its whole memory. Without this, a chat-style session (user and
	 * assistant taking turns, no tools) loses everything older than the window
	 * after about ten exchanges — the original task, facts the user stated, the
	 * answers already given. The digest keeps every earlier user message and a
	 * short head of each earlier assistant reply; old tool output is left out,
	 * since it is bulky and the replies that followed it already say what it
	 * showed. Newest dropped turns win when the digest hits its size cap.
	 */
	earlierDigest?: boolean;
}

/** Per-turn and total caps for the `earlierDigest` section. */
const DIGEST_USER_MAX_CHARS = 1500;
const DIGEST_ASSISTANT_MAX_CHARS = 400;
const DIGEST_TOTAL_MAX_CHARS = 12_000;

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/**
 * One line per dropped user/assistant turn, oldest first, keeping the newest
 * lines that fit `DIGEST_TOTAL_MAX_CHARS`. Empty when nothing worth keeping.
 */
function buildEarlierDigest(
	dropped: Array<{ role: string; text: string; synthetic?: boolean }>,
	userLabel: string,
): string {
	const lines: string[] = [];
	let total = 0;
	for (let i = dropped.length - 1; i >= 0; i--) {
		const turn = dropped[i];
		if (turn.synthetic || turn.role === "tool") continue;
		const line =
			turn.role === "user"
				? `${userLabel}: ${clip(turn.text, DIGEST_USER_MAX_CHARS)}`
				: `Assistant: ${clip(turn.text, DIGEST_ASSISTANT_MAX_CHARS)}`;
		if (total + line.length > DIGEST_TOTAL_MAX_CHARS) break;
		lines.unshift(line);
		total += line.length;
	}
	if (lines.length === 0) return "";
	return [
		"Earlier in this conversation (older turns, shortened; tool output omitted):",
		...lines,
		"--- Recent conversation ---",
	].join("\n");
}

/**
 * How the live task is appended to the trailing continuation note. Kept as a
 * labelled line rather than folded into the note's prose: the note is
 * user-editable (`/note`), so it cannot be relied on to end in a way that
 * reads well with a sentence glued to it.
 */
function noteWithTask(note: string, task: string): string {
	return `${note}\n\nThe task you are working on: ${task}`;
}

/**
 * Labels that open a tool-result segment in the flat prompt. Other parts of
 * the tool pipeline split the prompt on segment labels, so they need these.
 */
export const TOOL_RESULT_SEGMENT_LABELS = ["path", "Output", "Error"] as const;

const MARKDOWN_IMAGE = /!\[.*?\]\(.*?\)/g;

/** Tools whose operation `query` names a file, shown as `path:`. */
const PATH_TOOLS = new Set(["read_files", "editor"]);

function operationOutput(result: unknown): string {
	if (result == null) return "";
	return typeof result === "string" ? result : JSON.stringify(result);
}

/**
 * A failed operation: the error line plus whatever the command printed. A
 * failed command keeps its stdout and stderr in `result` and only the short
 * "Command exited with code N" in `error`, so dropping `result` hides why it
 * failed.
 */
function formatFailure(
	error: string | undefined,
	output: string,
	cap: (output: string) => string,
): string {
	const message = error?.trim() || "failed";
	const body = output.trim();
	if (!body) return `Error: ${message}`;
	// Command output already opens with "[Command exited with code N]".
	if (body.includes(message)) return `Error:\n${cap(body)}`;
	return `Error: ${message}\n${cap(body)}`;
}

/**
 * Render one tool round the way a person would paste it: the output itself,
 * not the escaped JSON envelope, and not the tool's input, which the model
 * wrote and already has. A file read keeps its path so several files stay
 * apart; everything else opens with `Output:`.
 */
export function formatToolResult(
	toolName: string,
	text: string,
	cap: (output: string) => string = (output) => output,
): string {
	let operations: unknown;
	try {
		operations = text.trimStart().startsWith("[") ? JSON.parse(text) : null;
	} catch {
		operations = null;
	}
	const isOperationList =
		Array.isArray(operations) &&
		operations.length > 0 &&
		operations.every(
			(op) =>
				op !== null &&
				typeof op === "object" &&
				typeof (op as { query?: unknown }).query === "string" &&
				"success" in op,
		);
	if (!isOperationList) return `Output:\n${cap(text)}`;
	return (
		operations as Array<{
			query: string;
			result?: unknown;
			error?: string;
			success: boolean;
		}>
	)
		.map((op) => {
			const output = op.success
				? cap(operationOutput(op.result))
				: formatFailure(op.error, operationOutput(op.result), cap);
			if (PATH_TOOLS.has(toolName)) {
				// editor queries are `<operation>:<path>`.
				const path =
					toolName === "editor" ? op.query.replace(/^[a-z_]+:/, "") : op.query;
				return `path: ${path}\n${output}`;
			}
			return op.success ? `Output:\n${output}` : output;
		})
		.join("\n\n");
}

function truncateToolResultLines(text: string, maxLines: number): string {
	const lines = text.split("\n");
	if (lines.length <= maxLines) return text;
	const dropped = lines.length - maxLines;
	return [
		...lines.slice(0, maxLines),
		`... [output truncated: ${dropped} more lines]`,
	].join("\n");
}

export function messagesToPrompt(
	messages: LanguageModelV2Message[],
	historyWindowOrOptions:
		| number
		| MessagesToPromptOptions = DEFAULT_AUTO_HISTORY_WINDOW,
): string {
	const options: MessagesToPromptOptions =
		typeof historyWindowOrOptions === "number"
			? { historyWindow: historyWindowOrOptions }
			: historyWindowOrOptions;
	const historyWindow = options.historyWindow ?? DEFAULT_AUTO_HISTORY_WINDOW;
	const userLabel = options.userLabel ?? "User";
	const lastUserLabel = options.lastUserLabel;
	const toolResultLabel = options.toolResultLabel;
	const toolResultMaxLines = options.toolResultMaxLines;
	const systemParts: string[] = [];
	let conversation: Array<{
		role: string;
		text: string;
		/** A runtime-generated user turn (continuation note / paste carrier). */
		synthetic?: boolean;
	}> = [];
	let lastUserContent = "";
	let lastUserIndex = -1;
	let lastRealUserIndex = -1;

	for (const message of messages) {
		const parts = toPromptParts(message);
		const rawText = parts
			.map((part) =>
				part.type === "text" ||
				part.type === "tool-result" ||
				part.type === "tool_result"
					? promptPartText(part)
					: "",
			)
			.join("\n")
			.trim();
		// Markdown images are dropped from what people and the model wrote, but
		// never from tool output: a file that contains `![a](b)` must reach the
		// model as it is, or an edit aimed at that line cannot match.
		const text =
			message.role === "tool"
				? rawText
				: rawText.replace(MARKDOWN_IMAGE, "").trim();

		if (message.role === "system") {
			if (text) systemParts.push(text);
		} else if (message.role === "user" || message.role === "assistant") {
			if (text) {
				const synthetic =
					message.role === "user" ? isSyntheticUserText(text) : false;
				conversation.push({ role: message.role, text, synthetic });
				if (message.role === "user") {
					lastUserIndex = conversation.length - 1;
					if (!synthetic) lastRealUserIndex = conversation.length - 1;
				}
			}
			if (message.role === "user") lastUserContent = text;
		} else if (message.role === "tool") {
			// Tool results have no native slot in the flat-prompt format; fold
			// them in as plain text so the model keeps seeing the output.
			if (text) {
				const toolResult = parts.find(
					(p) => p.type === "tool-result" || p.type === "tool_result",
				);
				const toolName =
					typeof toolResult?.toolName === "string"
						? toolResult.toolName
						: "tool";
				const capped = (body: string) =>
					toolResultMaxLines !== undefined
						? truncateToolResultLines(body, toolResultMaxLines)
						: body;
				conversation.push({
					role: "tool",
					text: toolResultLabel
						? `${toolResultLabel}: (${toolName}) ${capped(text)}`
						: formatToolResult(toolName, text, capped),
				});
			}
		}
	}

	// Every tool round leaves an identical continuation note behind. Only the
	// trailing one is an instruction; the earlier copies are spent turns that
	// push the task out of the window. Drop them and re-derive the indexes.
	if (options.keepTaskVisible) {
		const lastIndex = conversation.length - 1;
		conversation = conversation.filter(
			(turn, index) => !turn.synthetic || index === lastIndex,
		);
		lastUserIndex = -1;
		lastRealUserIndex = -1;
		conversation.forEach((turn, index) => {
			if (turn.role !== "user") return;
			lastUserIndex = index;
			if (!turn.synthetic) lastRealUserIndex = index;
		});
	}

	const taskText =
		options.keepTaskVisible && lastRealUserIndex >= 0
			? (conversation[lastRealUserIndex]?.text ?? "")
			: "";
	// The trailing note is the last thing the model reads. Left generic it says
	// "continue" with no subject, which is what produced replies asking to be
	// told the problem. Carry the task there instead.
	const trailingNoteIndex =
		taskText &&
		conversation.length > 0 &&
		conversation[conversation.length - 1]?.synthetic
			? conversation.length - 1
			: -1;

	const outputParts: string[] = [];
	if (systemParts.length > 0) outputParts.push(systemParts.join("\n\n"));

	const effectiveWindow = conversation.length > 1 ? historyWindow : 0;
	if (effectiveWindow > 0 && conversation.length > 1) {
		const recent = conversation.slice(-effectiveWindow);
		// Re-state the task above the window when the window no longer holds
		// it. Rendered as its own part rather than spliced into `recent`, whose
		// `isLastUser` check below indexes back into `conversation` by position.
		const windowStart = conversation.length - recent.length;
		const digest =
			options.earlierDigest && windowStart > 0
				? buildEarlierDigest(conversation.slice(0, windowStart), userLabel)
				: "";
		if (digest) outputParts.push(digest);
		// Only needed when the trailing note is not already carrying the task —
		// otherwise this would state it twice in one prompt.
		if (
			taskText &&
			!digest &&
			trailingNoteIndex === -1 &&
			lastRealUserIndex >= 0 &&
			lastRealUserIndex < windowStart
		) {
			outputParts.push(`${userLabel}: ${taskText}`);
		}
		outputParts.push(
			recent
				.map((turn, index) => {
					if (turn.role === "assistant") {
						return `Assistant: ${turn.text}`;
					}
					if (turn.role === "tool") {
						return turn.text;
					}
					const absoluteIndex = windowStart + index;
					const body =
						absoluteIndex === trailingNoteIndex
							? noteWithTask(turn.text, taskText)
							: turn.text;
					// The final user message (e.g. the runtime's synthetic
					// "Use tool to continue..." continuation) may carry its own
					// label instead of the generic prior-user label.
					const isLastUser =
						lastUserIndex >= 0 && absoluteIndex === lastUserIndex;
					if (isLastUser && lastUserLabel) return `${lastUserLabel}: ${body}`;
					// The /compact summary carries its own label. Under
					// `My last message:` the providers' dedupe stripped it,
					// and the fresh chat got the system prompt alone.
					if (body.startsWith(COMPACTION_SUMMARY_PREFIX)) return body;
					return `${userLabel}: ${body}`;
				})
				.join("\n\n"),
		);
	} else if (lastUserContent) {
		outputParts.push(lastUserContent);
	}

	return outputParts.join("\n\n");
}

/**
 * Serialize AI SDK function tools into DeepSeek's strict `<tool>{json}</tool>`
 * prompt contract so the model can request tool calls despite the web endpoint
 * having no native `tools[]` field.
 */
export function serializeDeepSeekToolPrompt(
	tools: LanguageModelV2FunctionTool[],
): string {
	if (!tools.length) return "";
	const lines: string[] = [];
	for (const tool of tools) {
		const desc = tool.description ?? "";
		const params = tool.inputSchema ? JSON.stringify(tool.inputSchema) : "";
		lines.push(
			`- ${tool.name}${desc ? `: ${desc}` : ""}${params ? `\n  parameters: ${params}` : ""}`,
		);
	}
	return [
		"You can call tools. To call a tool, output ONLY this exact block (no markdown fence):",
		'<tool>{"name": "<tool_name>", "arguments": { ... }}</tool>',
		"Rules:",
		"- Use exactly <tool>...</tool>. Do NOT use <tool:name>, <tool_call>, <name>, <parameter>, id=/name= attributes, or code fences.",
		'- "name" must be one of the tools below; "arguments" must be a JSON object.',
		"- When a tool is needed, emit the <tool> block instead of only describing the plan.",
		"- Emit one <tool> block per call; you may put several blocks back to back.",
		"- If no tool is needed, just answer normally without any <tool> block.",
		"",
		"Available tools:",
		...lines,
	].join("\n");
}

/**
 * Maximum lines of a single tool result sent back to DeepSeek Web.
 *
 * The whole conversation is flattened into one `prompt` string per request, so
 * a `read_files` or `Get-Content` of a few-hundred-line file can push the
 * request past what chat.deepseek.com will answer. It does not reject it — it
 * streams an empty completion, which reaches the runtime as "Model returned
 * empty response". Same failure mode and same cap as
 * `CLAUDE_WEB_TOOL_RESULT_MAX_LINES`.
 */
export const DEEPSEEK_WEB_TOOL_RESULT_MAX_LINES = 200;

export function buildPrompt(
	prompt: LanguageModelV2Prompt,
	_tools: LanguageModelV2FunctionTool[] | undefined,
): string {
	// `/runbatch`: a marked message goes to the chat exactly as written.
	const rawMessage = extractRawWebMessage(prompt);
	if (rawMessage !== undefined) return rawMessage;
	return messagesToPrompt(prompt, {
		toolResultMaxLines: DEEPSEEK_WEB_TOOL_RESULT_MAX_LINES,
		keepTaskVisible: true,
		earlierDigest: true,
	});
}
