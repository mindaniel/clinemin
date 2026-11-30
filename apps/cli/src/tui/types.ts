import type {
	AgentEvent,
	AgentMode,
	CheckpointEntry,
	ClineSubscriptionPlan,
	TeamEvent,
} from "@cline/core";
import type {
	Message,
	ToolApprovalRequest,
	ToolApprovalResult,
} from "@cline/shared";
import type {
	PendingPromptSnapshot,
	PendingPromptSubmittedEvent,
	TeamProgressUpdate,
} from "../runtime/session-events";
import type { HistoryExportFormat } from "../session/history-export";
import type { RepoStatus } from "../utils/repo-status";
import type { CliCompactionMode, Config, RunbatchStart } from "../utils/types";
import type { ClineAccountSnapshot } from "./cline-account";
import type {
	InteractiveConfigData,
	InteractiveConfigItem,
	LoadInteractiveConfigDataOptions,
} from "./interactive-config";
import type { InteractiveSlashCommand } from "./interactive-welcome";

export type ChatEntry = (
	| { kind: "user"; text: string }
	| { kind: "assistant_text"; text: string; streaming: boolean }
	| { kind: "reasoning"; text: string; streaming: boolean }
	| {
			kind: "tool_call";
			toolCallId?: string;
			toolName: string;
			inputSummary: string;
			rawInput?: unknown;
			streaming: boolean;
			result?: {
				outputSummary: string;
				rawOutput?: unknown;
				error?: string;
			};
	  }
	| { kind: "error"; text: string }
	| { kind: "status"; text: string }
	| {
			kind: "compaction";
			compactionMode: "auto" | "manual" | "inherited";
			status: "started" | "completed" | "skipped" | "failed" | "cancelled";
			tokensBefore?: number;
			tokensAfter?: number;
			messagesBefore?: number;
			messagesAfter?: number;
			/** Summary text of what was compacted, shown as an expandable view. */
			summary?: string;
	  }
	| { kind: "team"; text: string }
	| { kind: "user_submitted"; text: string; delivery?: "queue" | "steer" }
	| {
			kind: "done";
			tokens: number;
			cost: number;
			elapsed: string;
			iterations: number;
	  }
) & {
	/**
	 * Agent mode active when the entry was produced. Stamped by appendEntry
	 * (live sessions) and hydrateSessionMessages (resumed sessions) so the
	 * transcript renders each entry with the accent of its own mode instead
	 * of retinting everything to the current mode. Absent on entries from
	 * transcripts that predate mode stamping.
	 */
	mode?: AgentMode;
};

export interface InteractiveTurnResult {
	usage: {
		inputTokens: number;
		outputTokens: number;
		totalCost?: number;
	};
	/**
	 * Tokens occupying the model's context window after this turn: the
	 * normalized input tokens of the latest assistant LLM call.
	 */
	currentContextSize?: number;
	iterations: number;
	finishReason?: string;
	commandOutput?: string;
	queued?: boolean;
}

export interface ResumedSessionResult {
	messages: Message[];
	totalCost?: number;
	currentContextSize?: number;
}

export interface InteractiveCompactionResult {
	messagesBefore: number;
	messagesAfter: number;
	workingContextMessagesAfter?: number;
	compacted: boolean;
	/** Summary text of what was compacted, when the compaction produced one. */
	summary?: string;
}

export interface UserInputAttachments {
	userImages?: string[];
}

export interface QueuedPromptItem {
	id: string;
	prompt: string;
	steer: boolean;
	attachmentCount: number;
}

export interface PendingPromptMutationResult {
	sessionId: string;
	prompts: QueuedPromptItem[];
	prompt?: QueuedPromptItem;
	updated?: boolean;
	removed?: boolean;
}

export type AppView = "onboarding" | "home" | "chat";
export type TuiStartupTarget = "chat" | "config" | "history";

/**
 * What the user chose at a tool-approval prompt.
 *
 * "deny" sends the model a tool result saying it was refused; "skip" sends it
 * nothing at all and is only offered on web providers, where a turn can simply
 * end without a tool result. See `silentSkip` in the agent runtime.
 * "foreground" approves a run_commands call and waits for it with no time
 * limit (and not in the background), so its whole output reaches the model.
 */
export type ToolApprovalOutcome = "approve" | "deny" | "skip" | "foreground";

export type RuntimeToolInteraction =
	| {
			id: number;
			kind: "tool_approval";
			request: ToolApprovalRequest;
	  }
	| {
			id: number;
			kind: "ask_question";
			question: string;
			options: string[];
	  };

export interface TuiProps {
	config: Config;
	startupTarget?: TuiStartupTarget;
	initialPrompt?: string;
	/** Start /runbatch with these settings once the TUI is up. */
	runbatch?: RunbatchStart;
	initialMessages?: Message[];
	loadDeferredInitialMessages?: () => Promise<ResumedSessionResult>;
	initialRepoStatus?: RepoStatus;
	workflowSlashCommands?: InteractiveSlashCommand[];
	loadAdditionalSlashCommands?: () => Promise<InteractiveSlashCommand[]>;
	loadWelcomeLine?: () => Promise<string | undefined>;
	loadClineAccount: () => Promise<ClineAccountSnapshot>;
	loadIndividualSubscriptionPlans?: () => Promise<ClineSubscriptionPlan[]>;
	switchClineAccount: (organizationId?: string | null) => Promise<void>;
	loadConfigData: (
		options?: LoadInteractiveConfigDataOptions,
	) => Promise<InteractiveConfigData>;
	onToggleConfigItem?: (
		item: InteractiveConfigItem,
		options?: LoadInteractiveConfigDataOptions,
	) => Promise<InteractiveConfigData | undefined>;
	onDeleteConfigItem?: (
		item: InteractiveConfigItem,
		options?: LoadInteractiveConfigDataOptions,
	) => Promise<InteractiveConfigData | undefined>;
	subscribeToEvents: (handlers: {
		onAgentEvent: (event: AgentEvent) => void;
		onTeamEvent: (event: TeamEvent) => void;
		onPendingPrompts: (event: PendingPromptSnapshot) => void;
		onPendingPromptSubmitted: (event: PendingPromptSubmittedEvent) => void;
		onTeamProgress: (event: TeamProgressUpdate) => void;
	}) => () => void;
	onSubmit: (
		input: string,
		mode: AgentMode,
		delivery?: "queue" | "steer",
		attachments?: UserInputAttachments,
		onCommandOutput?: (text: string) => void,
	) => Promise<InteractiveTurnResult>;
	onUpdatePendingPrompt: (input: {
		promptId: string;
		prompt?: string;
		delivery?: "queue" | "steer";
	}) => Promise<PendingPromptMutationResult>;
	/** Drop one queued message without touching the active run. */
	onRemovePendingPrompt: (
		promptId: string,
	) => Promise<PendingPromptMutationResult>;
	onAbort: () => boolean;
	/**
	 * Stop workers running a manager's jobs in the background (all of them, or
	 * one by name). Resolves with the workers that were stopped.
	 */
	onStopBackgroundWorkers?: (agentId?: string) => Promise<string[]>;
	onExit: () => void;
	onRunningChange: (isRunning: boolean) => void;
	onTurnErrorReported: (reported: boolean) => void;
	onAutoApproveChange: (enabled: boolean) => void;
	onCompactionModeChange: (mode: CliCompactionMode) => Promise<void>;
	onModelChange: () => Promise<void>;
	onModeChange: (mode: AgentMode) => Promise<void>;
	onNewSession: () => Promise<void>;
	onSessionRestart: () => Promise<void>;
	/**
	 * Start manager mode on the given provider, restarting the session empty.
	 * A manager's system prompt replaces the coding-agent one, and that is fixed
	 * for a session's life — so this cannot convert a conversation in flight.
	 */
	onStartManager: (providerId: string) => Promise<void>;
	onStopManager: () => Promise<void>;
	onAccountChange: () => Promise<void>;
	onResumeSession: (sessionId: string) => Promise<ResumedSessionResult>;
	onExportHistorySession: (
		sessionId: string,
		format: HistoryExportFormat,
	) => Promise<string>;
	onDeleteHistorySession: (sessionId: string) => Promise<boolean>;
	onCompact: () => Promise<InteractiveCompactionResult>;
	/**
	 * Id of the CLI session currently running. Changes on resume/fork/compact, so
	 * read it at the moment you need it rather than caching. Used by `/findchat`
	 * to pin this session to a web chat.
	 */
	getSessionId: () => string | undefined;
	onAutocompact: (tokens: number) => Promise<void>;
	onFork: () => Promise<
		| {
				forkedFromSessionId: string;
				newSessionId: string;
				carriedWorkingContext?: {
					workingContextMessages: number;
					canonicalMessages: number;
				};
		  }
		| undefined
	>;
	getCheckpointData: () => Promise<
		{ messages: Message[]; checkpointHistory: CheckpointEntry[] } | undefined
	>;
	onRestoreCheckpoint: (
		runCount: number,
		restoreWorkspace: boolean,
	) => Promise<{ newSessionId: string; messages: Message[] } | undefined>;
	setToolApprover: (
		approver:
			| ((request: ToolApprovalRequest) => Promise<ToolApprovalResult>)
			| null,
	) => void;
	setAskQuestion: (
		handler: ((question: string, options: string[]) => Promise<string>) | null,
	) => void;
	setModeChangeNotifier: (handler: ((mode: AgentMode) => void) | null) => void;
}

export type InlineStream = "text" | "reasoning" | undefined;

/**
 * What a web provider reports about its own usage limit, shown in the status
 * bar in place of a token count. Claude Web and Kimi send a percentage of the
 * session spent; ChatGPT Web and Grok send how many messages or queries are
 * left, and Grok also says how many the window holds. `resetsAt` is when any
 * of them refills.
 */
export interface WebSessionStatus {
	percent?: number;
	/** Claude Web: the seven-day window's share used, and when it resets. */
	weekPercent?: number;
	weekResetsAt?: string;
	messagesRemaining?: number;
	messagesTotal?: number;
	resetsAt?: string;
	/**
	 * Gemini Web: its usage limit is spent. Gemini has no usage readout, only
	 * the notice it answers with, so this and `resetsAt` are all it reports.
	 */
	limitReached?: boolean;
	/**
	 * Copilot Web: messages and tokens sent today on this browser profile,
	 * counted locally, since Copilot shows its daily allowance only once spent.
	 */
	messagesToday?: number;
	tokensToday?: number;
}

export const HOME_VIEW_MAX_WIDTH = 68;
export const MAX_BUFFERED_LINES = 500;
export const DEFAULT_MAX_INPUT_TOKENS = 200000;
export const COMPLETION_DEBOUNCE_MS = 120;
export const MAX_COMPLETION_RESULTS = 200;
