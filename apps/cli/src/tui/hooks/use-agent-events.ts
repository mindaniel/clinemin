import type { AgentEvent, TeamEvent } from "@cline/core";
import { formatDisplayUserInput } from "@cline/shared";
import { useCallback, useRef } from "react";
import type {
	PendingPromptSnapshot,
	PendingPromptSubmittedEvent,
} from "../../runtime/session-events";
import { formatCliErrorMessage } from "../../utils/cline-pass-errors";
import { resolveNonCompactionStatusLabel } from "../../utils/events";
import {
	formatToolInput,
	formatToolOutput,
	truncate,
} from "../../utils/helpers";
import type {
	ChatEntry,
	InlineStream,
	TuiProps,
	WebSessionStatus,
} from "../types";
import { parseCompactionNoticeMetadata } from "../utils/compaction-status";

/** Providers that report a share of the session spent, as a percentage. */
const PERCENT_LIMIT_PROVIDERS = ["claude-web", "kimi-web"] as const;

/** Providers that report a remaining message/query count instead. */
const COUNT_LIMIT_PROVIDERS = [
	"chatgpt-web",
	"grok-web",
	"copilot-web",
] as const;

/**
 * A web provider's own usage limit, from the provider metadata on a usage
 * event. Two shapes, because the providers meter two different things:
 * Claude Web and Kimi report a percentage of the session spent, ChatGPT Web
 * and Grok report how many messages or queries are left. Each publishes it
 * under its own provider id.
 */
export function readWebSessionStatus(
	metadata: unknown,
): WebSessionStatus | undefined {
	if (!metadata || typeof metadata !== "object") return undefined;
	const record = metadata as Record<string, unknown>;
	for (const providerId of PERCENT_LIMIT_PROVIDERS) {
		const entry = record[providerId] as
			| {
					sessionPercent?: unknown;
					sessionResetsAt?: unknown;
					weekPercent?: unknown;
					weekResetsAt?: unknown;
			  }
			| undefined;
		if (
			typeof entry?.sessionPercent === "number" &&
			Number.isFinite(entry.sessionPercent)
		) {
			return {
				percent: Math.max(0, Math.min(entry.sessionPercent, 100)),
				...(typeof entry.sessionResetsAt === "string"
					? { resetsAt: entry.sessionResetsAt }
					: {}),
				...(typeof entry.weekPercent === "number" &&
				Number.isFinite(entry.weekPercent)
					? { weekPercent: Math.max(0, Math.min(entry.weekPercent, 100)) }
					: {}),
				...(typeof entry.weekResetsAt === "string"
					? { weekResetsAt: entry.weekResetsAt }
					: {}),
			};
		}
	}
	const copilot = record["copilot-web"] as
		| {
				messagesRemaining?: unknown;
				messagesTotal?: unknown;
				messagesToday?: unknown;
				tokensToday?: unknown;
				limitReached?: unknown;
				limitResetsAt?: unknown;
		  }
		| undefined;
	if (copilot && typeof copilot === "object") {
		const num = (v: unknown) =>
			typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : undefined;
		const remaining = num(copilot.messagesRemaining);
		const total = num(copilot.messagesTotal);
		const today = num(copilot.messagesToday);
		const tokens = num(copilot.tokensToday);
		if (remaining !== undefined || today !== undefined) {
			return {
				...(remaining !== undefined ? { messagesRemaining: remaining } : {}),
				...(total !== undefined ? { messagesTotal: total } : {}),
				...(today !== undefined ? { messagesToday: today } : {}),
				...(tokens !== undefined ? { tokensToday: tokens } : {}),
				...(copilot.limitReached === true ? { limitReached: true } : {}),
				...(copilot.limitReached === true &&
				typeof copilot.limitResetsAt === "string"
					? { resetsAt: copilot.limitResetsAt }
					: {}),
			};
		}
	}
	for (const providerId of COUNT_LIMIT_PROVIDERS) {
		const entry = record[providerId] as
			| {
					messagesRemaining?: unknown;
					messagesTotal?: unknown;
					messagesResetAt?: unknown;
			  }
			| undefined;
		if (
			typeof entry?.messagesRemaining === "number" &&
			Number.isFinite(entry.messagesRemaining)
		) {
			return {
				messagesRemaining: Math.max(0, entry.messagesRemaining),
				...(typeof entry.messagesTotal === "number" &&
				Number.isFinite(entry.messagesTotal)
					? { messagesTotal: Math.max(0, entry.messagesTotal) }
					: {}),
				...(typeof entry.messagesResetAt === "string"
					? { resetsAt: entry.messagesResetAt }
					: {}),
			};
		}
	}
	const gemini = record["gemini-web"] as
		| {
				limitReached?: unknown;
				limitResetsAt?: unknown;
				sessionPercent?: unknown;
				sessionResetsAt?: unknown;
		  }
		| undefined;
	if (typeof gemini?.limitReached === "boolean") {
		// Its usage meter (percent of the fuller pool, and when it refills),
		// when the page could read it; the limit notice otherwise.
		const meter =
			typeof gemini.sessionPercent === "number" &&
			Number.isFinite(gemini.sessionPercent)
				? {
						percent: Math.max(0, Math.min(gemini.sessionPercent, 100)),
						...(typeof gemini.sessionResetsAt === "string"
							? { resetsAt: gemini.sessionResetsAt }
							: {}),
					}
				: {};
		return gemini.limitReached
			? {
					...meter,
					limitReached: true,
					...(typeof gemini.limitResetsAt === "string"
						? { resetsAt: gemini.limitResetsAt }
						: {}),
				}
			: meter;
	}
	return undefined;
}

interface AgentEventDeps {
	appendEntry: (entry: ChatEntry) => void;
	updateLastEntry: (updater: (prev: ChatEntry) => ChatEntry) => void;
	updateEntry: (updater: (entry: ChatEntry) => ChatEntry) => void;
	closeInlineStream: () => void;
	activeInlineStreamRef: React.MutableRefObject<InlineStream>;
	setIsRunning: (v: boolean) => void;
	setIsStreaming: (v: boolean) => void;
	addUsageDelta: (usage: {
		inputTokens?: number;
		outputTokens?: number;
		cost?: number;
	}) => void;
	setWebSessionStatus: (v: WebSessionStatus | null) => void;
	setLastTtftMs: (v: number | null) => void;
	setLastTokensPerSecond: (v: number | null) => void;
	onTurnErrorReported: TuiProps["onTurnErrorReported"];
	verbose: boolean;
	modelId?: string;
}

export function useAgentEventHandlers(deps: AgentEventDeps) {
	const openCompactionEntryRef = useRef(false);
	const {
		appendEntry,
		updateLastEntry,
		updateEntry,
		closeInlineStream,
		activeInlineStreamRef,
		setIsRunning,
		setIsStreaming,
		addUsageDelta,
		setWebSessionStatus,
		setLastTtftMs,
		setLastTokensPerSecond,
		onTurnErrorReported,
		verbose,
		modelId,
	} = deps;

	// Timing for the "time to first token" / tokens-per-second stats shown in
	// the status bar. Reset every iteration since each is its own LLM call.
	const iterationStartAtRef = useRef<number | null>(null);
	const firstContentAtRef = useRef<number | null>(null);

	// Compaction dividers that arrived while an assistant message was still
	// streaming. Appending them immediately would split the message in two, so
	// they are held until the active content block closes (or the turn ends).
	const pendingCompactionEntriesRef = useRef<
		Extract<ChatEntry, { kind: "compaction" }>[]
	>([]);

	const flushPendingCompactionEntries = useCallback(() => {
		const pending = pendingCompactionEntriesRef.current;
		if (pending.length === 0) return;
		pendingCompactionEntriesRef.current = [];
		for (const entry of pending) {
			if (entry.status !== "started" && openCompactionEntryRef.current) {
				updateEntry((current) =>
					current.kind === "compaction" && current.status === "started"
						? { ...current, ...entry }
						: current,
				);
				openCompactionEntryRef.current = false;
			} else {
				appendEntry(entry);
				if (entry.status === "started") {
					openCompactionEntryRef.current = true;
				}
			}
		}
	}, [appendEntry, updateEntry]);

	const finalizeDanglingCompactionEntry = useCallback(
		(status: "failed" | "cancelled") => {
			if (!openCompactionEntryRef.current) return;
			openCompactionEntryRef.current = false;
			updateEntry((entry) =>
				entry.kind === "compaction" && entry.status === "started"
					? { ...entry, status }
					: entry,
			);
		},
		[updateEntry],
	);

	const closeToolEntry = useCallback(
		(event: AgentEvent & { type: "content_end" }) => {
			const error = event.error ?? undefined;
			const output = event.output;
			const result = {
				outputSummary: error ? "" : formatToolOutput(output),
				rawOutput: error ? undefined : output,
				error,
			};
			if (event.toolCallId) {
				updateEntry((entry) => {
					if (
						entry.kind !== "tool_call" ||
						entry.toolCallId !== event.toolCallId
					) {
						return entry;
					}
					return { ...entry, streaming: false, result };
				});
			} else {
				updateLastEntry((prev) => {
					if (prev.kind !== "tool_call") return prev;
					return { ...prev, streaming: false, result };
				});
			}
		},
		[updateEntry, updateLastEntry],
	);

	const turnErrorReportedRef = useRef(false);
	const knownPendingPromptIdsRef = useRef(new Set<string>());

	const handleAgentEvent = useCallback(
		(event: AgentEvent) => {
			switch (event.type) {
				case "iteration_start":
					setIsRunning(true);
					setIsStreaming(true);
					iterationStartAtRef.current = Date.now();
					firstContentAtRef.current = null;
					closeInlineStream();
					flushPendingCompactionEntries();
					break;
				case "iteration_end":
					closeInlineStream();
					flushPendingCompactionEntries();
					break;
				case "content_start": {
					setIsStreaming(false);
					if (
						firstContentAtRef.current === null &&
						(event.contentType === "text" || event.contentType === "reasoning")
					) {
						const now = Date.now();
						firstContentAtRef.current = now;
						setLastTtftMs(
							iterationStartAtRef.current === null
								? null
								: now - iterationStartAtRef.current,
						);
					}
					switch (event.contentType) {
						case "text": {
							if (activeInlineStreamRef.current !== "text") {
								closeInlineStream();
								activeInlineStreamRef.current = "text";
								appendEntry({
									kind: "assistant_text",
									text: event.text ?? "",
									streaming: true,
								});
							} else {
								updateLastEntry((prev) =>
									prev.kind === "assistant_text"
										? { ...prev, text: prev.text + (event.text ?? "") }
										: prev,
								);
							}
							break;
						}
						case "reasoning": {
							const chunk =
								event.redacted && !event.reasoning
									? "[redacted]"
									: (event.reasoning ?? "");
							if (activeInlineStreamRef.current !== "reasoning") {
								closeInlineStream();
								activeInlineStreamRef.current = "reasoning";
								appendEntry({
									kind: "reasoning",
									text: chunk,
									streaming: true,
								});
							} else {
								updateLastEntry((prev) =>
									prev.kind === "reasoning"
										? { ...prev, text: prev.text + chunk }
										: prev,
								);
							}
							break;
						}
						case "tool": {
							closeInlineStream();
							const toolName = event.toolName ?? "unknown_tool";
							appendEntry({
								kind: "tool_call",
								toolCallId: event.toolCallId,
								toolName,
								inputSummary: formatToolInput(toolName, event.input),
								rawInput: event.input,
								streaming: true,
							});
							break;
						}
					}
					break;
				}
				case "content_end": {
					switch (event.contentType) {
						case "text":
						case "reasoning":
							closeInlineStream();
							break;
						case "tool": {
							closeInlineStream();
							closeToolEntry(event);
							break;
						}
					}
					break;
				}
				case "done":
					setIsRunning(false);
					setIsStreaming(false);
					closeInlineStream();
					flushPendingCompactionEntries();
					finalizeDanglingCompactionEntry("cancelled");
					break;
				case "error":
					setIsRunning(false);
					setIsStreaming(false);
					closeInlineStream();
					flushPendingCompactionEntries();
					finalizeDanglingCompactionEntry("failed");
					turnErrorReportedRef.current = true;
					onTurnErrorReported(true);
					if (!event.recoverable || verbose) {
						appendEntry({
							kind: "error",
							text: formatCliErrorMessage(event.error, { modelId }),
						});
					}
					break;
				case "notice":
					if (event.displayRole === "status") {
						const compaction = parseCompactionNoticeMetadata(event.metadata);
						if (!compaction) {
							closeInlineStream();
						}
						if (compaction) {
							if (activeInlineStreamRef.current) {
								// An assistant message is still streaming; appending now
								// would split it around the divider. Hold the divider (final
								// state until the content block closes, then reconcile it
								// with the same open divider atomically.
								pendingCompactionEntriesRef.current.push({
									kind: "compaction",
									...compaction,
								});
								break;
							}
							if (compaction.status === "started") {
								appendEntry({ kind: "compaction", ...compaction });
								openCompactionEntryRef.current = true;
							} else if (openCompactionEntryRef.current) {
								// Finalize the in-progress divider in place, wherever it
								// sits in the transcript.
								updateEntry((entry) =>
									entry.kind === "compaction" && entry.status === "started"
										? { ...entry, ...compaction }
										: entry,
								);
								openCompactionEntryRef.current = false;
							} else {
								appendEntry({ kind: "compaction", ...compaction });
							}
							break;
						}
						const label = resolveNonCompactionStatusLabel(event);
						if (label) {
							appendEntry({ kind: "status", text: label });
						}
					}
					break;
				case "usage": {
					const webStatus = readWebSessionStatus(event.metadata);
					if (webStatus) {
						setWebSessionStatus(webStatus);
					}
					addUsageDelta({
						inputTokens: event.inputTokens,
						outputTokens: event.outputTokens,
						cost: event.cost,
					});
					if (event.outputTokens && firstContentAtRef.current !== null) {
						const elapsedSec = (Date.now() - firstContentAtRef.current) / 1000;
						if (elapsedSec > 0) {
							setLastTokensPerSecond(event.outputTokens / elapsedSec);
						}
					}
					break;
				}
			}
		},
		[
			appendEntry,
			updateLastEntry,
			updateEntry,
			closeInlineStream,
			activeInlineStreamRef,
			setIsRunning,
			setIsStreaming,
			addUsageDelta,
			setWebSessionStatus,
			setLastTtftMs,
			setLastTokensPerSecond,
			onTurnErrorReported,
			verbose,
			modelId,
			closeToolEntry,
			finalizeDanglingCompactionEntry,
			flushPendingCompactionEntries,
		],
	);

	const handleTeamEvent = useCallback(
		(event: TeamEvent) => {
			const team = (text: string) => {
				closeInlineStream();
				appendEntry({ kind: "team", text });
			};
			switch (event.type) {
				case "teammate_spawned":
					team(`[team] teammate spawned: ${event.agentId}`);
					break;
				case "teammate_shutdown":
					team(`[team] teammate shutdown: ${event.agentId}`);
					break;
				case "team_task_updated":
					team(`[team task] ${event.task.id} -> ${event.task.status}`);
					break;
				case "team_message":
					team(
						`[mailbox] ${event.message.fromAgentId} -> ${event.message.toAgentId}: ${event.message.subject}`,
					);
					break;
				case "team_mission_log":
					team(
						`[mission] ${event.entry.agentId}: ${truncate(event.entry.summary, 90)}`,
					);
					break;
				case "run_queued":
					team(`[team run] queued ${event.run.id} -> ${event.run.agentId} ...`);
					break;
				case "run_started":
					team(
						`[team run] started ${event.run.id} -> ${event.run.agentId} ...`,
					);
					break;
				case "run_progress":
					if (event.message === "heartbeat") break;
					team(`[team run] progress ${event.run.id}: ${event.message}`);
					break;
				case "run_completed":
					team(`[team run] completed ${event.run.id}`);
					break;
				case "run_failed":
					team(
						`[team run] failed ${event.run.id}: ${event.run.error ?? "unknown error"}`,
					);
					break;
				case "run_cancelled":
					team(`[team run] cancelled ${event.run.id}`);
					break;
				case "run_interrupted":
					team(`[team run] interrupted ${event.run.id}`);
					break;
				case "outcome_created":
					team(
						`[team outcome] created ${event.outcome.id}: ${event.outcome.title}`,
					);
					break;
				case "outcome_fragment_attached":
					team(
						`[team outcome] fragment ${event.fragment.id} attached to ${event.fragment.section}`,
					);
					break;
				case "outcome_fragment_reviewed":
					team(
						`[team outcome] fragment ${event.fragment.id} -> ${event.fragment.status}`,
					);
					break;
				case "outcome_finalized":
					team(`[team outcome] finalized ${event.outcome.id}`);
					break;
				case "task_start":
				case "task_end":
				case "agent_event":
					break;
			}
		},
		[appendEntry, closeInlineStream],
	);

	const handlePendingPrompts = useCallback((event: PendingPromptSnapshot) => {
		knownPendingPromptIdsRef.current = new Set(event.prompts.map((e) => e.id));
	}, []);

	const handlePendingPromptSubmitted = useCallback(
		(event: PendingPromptSubmittedEvent) => {
			knownPendingPromptIdsRef.current.delete(event.id);
			// Display boundary: formatDisplayUserInput strips runtime-generated
			// notice elements (e.g. mode_notice) that normalizeUserInput must
			// preserve, since the latter also sanitizes model-bound prompts.
			appendEntry({
				kind: "user_submitted",
				text: formatDisplayUserInput(event.prompt),
			});
		},
		[appendEntry],
	);

	return {
		handleAgentEvent,
		handleTeamEvent,
		handlePendingPrompts,
		handlePendingPromptSubmitted,
		turnErrorReportedRef,
	};
}
