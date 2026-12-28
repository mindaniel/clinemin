import {
	getCurrentContextSize,
	type ProviderSettings,
	ProviderSettingsManager,
	resolveProviderConfig,
	setCompactionModeGlobally,
	setPlanActModeGlobally,
	setToolAutoApproveGlobally,
	type UserInstructionConfigService,
} from "@cline/core";
import { setContinuationNote, shutdownLaunchedBrowsers } from "@cline/llms";
import { formatModeSwitchNotice } from "@cline/shared";
import {
	isUpdateRestartRequested,
	relaunchForUpdate,
} from "../commands/source-update-restart";
import { logCliError } from "../logging/errors";
import { exportHistorySession } from "../session/history-export";
import { deleteSession } from "../session/session";
import {
	loadClineAccountSnapshot,
	loadIndividualSubscriptionPlans,
	onProviderChange,
	switchClineAccount,
} from "../tui/cline-account";
import type {
	InteractiveConfigItem,
	LoadInteractiveConfigDataOptions,
} from "../tui/interactive-config";
import {
	type InteractiveSlashCommand,
	listInteractiveSlashCommands,
	resolveClineWelcomeLine,
} from "../tui/interactive-welcome";
import { disableOpenTuiGraphicsProbe } from "../tui/opentui-env";
import type { QueuedPromptItem, TuiStartupTarget } from "../tui/types";
import { type ChatCommandState, chatCommandHost } from "../utils/chat-commands";
import { applyCliCompactionMode } from "../utils/compaction-mode";
import { readProjectContinuationNote } from "../utils/continuation-note";
import {
	shouldZeroClineFreeModelCost,
	zeroCliAgentEventCost,
	zeroCliUsageCost,
} from "../utils/free-model-cost";
import {
	disableManagerForPrompt,
	enableManagerForPrompt,
} from "../utils/manager-command";
import {
	prepareTerminalForPostTuiOutput,
	writeErr,
	writeln,
} from "../utils/output";
import { createWorkspaceChatCommandHost } from "../utils/plugin-chat-commands";
import { readRepoStatus } from "../utils/repo-status";
import type { Config, RunbatchStart } from "../utils/types";
import {
	clearAbortInProgress,
	isAbortInProgress,
	setActiveRuntimeAbort,
	setActiveRuntimeCleanup,
} from "./active-runtime";
import { createInteractiveApprovalController } from "./interactive/approvals";
import { runInteractiveChatCommand } from "./interactive/chat-command-runner";
import { createInteractiveConfigDataLoader } from "./interactive/config-data";
import {
	formatInteractiveExitSummary,
	type InteractiveExitSummary,
} from "./interactive/exit-summary";
import { createMistakeLimitDecisionResolver } from "./interactive/mistakes";
import {
	type AppliedModeChange,
	createInteractiveModeSwitchTool,
	createModeSwitchNoticeTracker,
	type PendingModeChange,
	sendTurnWithActModeContinuation,
} from "./interactive/mode";
import { assertInteractivePreflight } from "./interactive/preflight";
import { createInteractiveSessionRuntime } from "./interactive/session-runtime";
import { buildUserInputMessage, resolveSystemPrompt } from "./prompt";
import { getUIEventEmitter } from "./session-events";

type ModelChangeReasoningConfig = {
	thinking?: boolean;
	reasoningEffort?: Config["reasoningEffort"];
};

export function assertHistorySessionIsDeletable(
	sessionId: string,
	activeSessionId: string,
): void {
	if (activeSessionId && sessionId === activeSessionId) {
		throw new Error(
			"Cannot delete the active session. Start or resume another session first.",
		);
	}
}

export function resolveReasoningForModelChange(
	config: ModelChangeReasoningConfig,
	existing: Pick<ProviderSettings, "reasoning">,
): ProviderSettings["reasoning"] {
	if (config.thinking === false) return { enabled: false };
	if (config.reasoningEffort) {
		return { enabled: true, effort: config.reasoningEffort };
	}
	if (config.thinking === true) return { enabled: true };
	return existing.reasoning;
}

export async function applyInteractiveModelChange(input: {
	config: Config;
	providerSettingsManager: Pick<
		ProviderSettingsManager,
		"getProviderSettings" | "saveProviderSettings"
	>;
	sessionRuntime: Pick<
		ReturnType<typeof createInteractiveSessionRuntime>,
		| "ensureReady"
		| "restartWithCurrentMessages"
		| "updateCurrentSessionConnection"
	>;
	/** Injected by tests; the real prompt builder reads the workspace. */
	resolvePrompt?: typeof resolveSystemPrompt;
}): Promise<void> {
	const { config, providerSettingsManager, sessionRuntime } = input;
	await sessionRuntime.ensureReady();
	await onProviderChange({
		config,
		providerId: config.providerId,
	});
	// The system prompt is chosen per provider (a web provider gets its own
	// wording from its prompts file), so a `/model` switch has to rebuild it.
	// Keeping the old one sent a session started on one provider and moved to
	// ChatGPT the stock "# ROLE & OBJECTIVE" tool contract instead of
	// ChatGPT's PowerShell prompt.
	config.systemPrompt = await (input.resolvePrompt ?? resolveSystemPrompt)({
		cwd: config.cwd,
		providerId: config.providerId,
		mode: config.mode,
		managerMode: config.managerMode,
	});
	const existing = providerSettingsManager.getProviderSettings(
		config.providerId,
	) ?? {
		provider: config.providerId,
	};
	const reasoning = resolveReasoningForModelChange(config, existing);
	providerSettingsManager.saveProviderSettings({
		...existing,
		model: config.modelId,
		...(reasoning === undefined ? {} : { reasoning }),
	});

	// Provider changes affect more than the model connection: startup resolves
	// the endpoint, headers, provider-specific options, tools, and plugins. Rebuild
	// the runtime with the existing transcript so all of that state changes
	// together. restartWithCurrentMessages preserves the session ID.
	await sessionRuntime.restartWithCurrentMessages();
	// A same-ID restart reuses the existing manifest. Sync its connection label
	// after the fully configured runtime is live so session history reflects the
	// provider/model that will handle subsequent turns.
	await sessionRuntime.updateCurrentSessionConnection({
		providerId: config.providerId,
		modelId: config.modelId,
	});
}

/**
 * Restart the session so changed tool policies (auto-approve, tool/plugin/
 * skill/MCP toggles) take effect, but never while a turn is in flight: the
 * restart clears the active session id, and a turn still running against it
 * fails with "Unknown session: " and loses its history. A refresh requested
 * mid-turn is remembered and run by `refreshIfPending` once the turn ends.
 */
export function createSessionPolicyRefresher(input: {
	isTurnBusy: () => boolean;
	isShutdownRequested: () => boolean;
	ensureReady: () => Promise<void>;
	restart: () => Promise<void>;
	onError: (error: unknown) => void;
}): { refresh: () => Promise<void>; refreshIfPending: () => void } {
	let inFlight: Promise<void> | undefined;
	let pending = false;
	const refresh = async (): Promise<void> => {
		if (input.isShutdownRequested()) {
			return;
		}
		if (input.isTurnBusy()) {
			pending = true;
			return;
		}
		if (inFlight) {
			return await inFlight;
		}
		pending = false;
		inFlight = (async () => {
			await input.ensureReady();
			if (input.isTurnBusy() || input.isShutdownRequested()) {
				pending = input.isTurnBusy();
				return;
			}
			await input.restart();
		})()
			.catch(input.onError)
			.finally(() => {
				inFlight = undefined;
			});
		return await inFlight;
	};
	return {
		refresh,
		refreshIfPending: () => {
			if (pending) {
				void refresh();
			}
		},
	};
}

export async function resumeInteractiveSession(
	sessionRuntime: Pick<
		ReturnType<typeof createInteractiveSessionRuntime>,
		"resumeSession" | "getAccumulatedUsage"
	>,
	sessionId: string,
) {
	const previousAgentResume = process.env.CLINE_HOOK_AGENT_RESUME;
	process.env.CLINE_HOOK_AGENT_RESUME = "1";
	let messages: Awaited<ReturnType<typeof sessionRuntime.resumeSession>>;
	try {
		messages = await sessionRuntime.resumeSession(sessionId);
	} catch (error) {
		if (previousAgentResume === undefined) {
			delete process.env.CLINE_HOOK_AGENT_RESUME;
		} else {
			process.env.CLINE_HOOK_AGENT_RESUME = previousAgentResume;
		}
		throw error;
	}
	const usage = await sessionRuntime.getAccumulatedUsage({
		inputTokens: 0,
		outputTokens: 0,
	});
	return {
		messages,
		totalCost: usage.totalCost,
		currentContextSize: getCurrentContextSize(messages),
	};
}

export async function runInteractive(
	config: Config,
	userInstructionService?: UserInstructionConfigService,
	resumeSessionId?: string,
	options?: {
		clineApiBaseUrl?: string;
		clineProviderSettings?: ProviderSettings;
		startupTarget?: TuiStartupTarget;
		initialPrompt?: string;
		runbatch?: RunbatchStart;
	},
): Promise<void> {
	assertInteractivePreflight(config);

	// Apply this project's post-tool continuation note before any turn runs. The
	// runtime appends it after each round of tool execution; `/note` changes it.
	setContinuationNote(readProjectContinuationNote(config.cwd));

	const initialRepoStatus = await readRepoStatus(config.cwd);
	const workflowSlashCommands = listInteractiveSlashCommands(
		userInstructionService,
	);
	let interactiveChatCommandHost = chatCommandHost;
	let pluginChatCommandHostLoaded = false;
	let pluginChatSlashCommands: InteractiveSlashCommand[] = [];
	let pluginChatCommandHostShutdown: (() => Promise<void>) | undefined;
	let pluginChatCommandHostPromise:
		| Promise<InteractiveSlashCommand[]>
		| undefined;
	const configDataLoader = createInteractiveConfigDataLoader({
		config,
		userInstructionService,
	});
	const ensurePluginChatCommandHost = async (): Promise<
		InteractiveSlashCommand[]
	> => {
		if (pluginChatCommandHostLoaded) {
			return pluginChatSlashCommands;
		}
		pluginChatCommandHostPromise ??= createWorkspaceChatCommandHost({
			cwd: config.cwd,
			workspaceRoot: config.workspaceRoot,
			logger: config.logger,
		})
			.then(({ host, pluginSlashCommands, shutdown }) => {
				interactiveChatCommandHost = host;
				pluginChatCommandHostShutdown = shutdown;
				pluginChatSlashCommands = pluginSlashCommands.map((cmd) => ({
					name: cmd.name,
					instructions: "",
					description: cmd.description ?? "Plugin command",
				}));
				return pluginChatSlashCommands;
			})
			.finally(() => {
				pluginChatCommandHostLoaded = true;
				pluginChatCommandHostPromise = undefined;
			});
		return await pluginChatCommandHostPromise;
	};
	const loadAdditionalSlashCommands = async (): Promise<
		InteractiveSlashCommand[]
	> => await ensurePluginChatCommandHost();
	const shouldTryPluginChatCommands = (prompt: string): boolean => {
		return prompt.trimStart().startsWith("/");
	};

	const enableChatCommands = true;
	const {
		autoApproveAllRef,
		setInteractiveAutoApprove,
		requestToolApproval,
		resolveToolPolicy,
		tuiToolApprover,
		tuiAskQuestion,
	} = createInteractiveApprovalController(config);

	const pendingModeChange: PendingModeChange = {
		current: null,
		source: null,
	};
	const tuiModeChanged: {
		current: ((mode: "plan" | "act") => void) | null;
	} = { current: null };

	const switchToActModeTool = createInteractiveModeSwitchTool({
		config,
		pendingModeChange,
		tuiModeChanged,
	});

	config.extraTools = config.mode === "plan" ? [switchToActModeTool] : [];

	const uiEvents = getUIEventEmitter();
	const chatCommandState: ChatCommandState = {
		enableTools: config.enableTools,
		autoApproveTools: autoApproveAllRef.current,
		cwd: config.cwd,
		workspaceRoot: config.workspaceRoot?.trim() || config.cwd,
	};
	const resolveMistakeLimitDecision = createMistakeLimitDecisionResolver({
		autoApproveAllRef,
		askQuestionRef: tuiAskQuestion,
	});
	const providerSettingsManager = new ProviderSettingsManager();
	let zeroCurrentTurnCost = false;

	const sessionRuntime = createInteractiveSessionRuntime({
		config,
		providerSettingsManager,
		userInstructionService,
		resumeSessionId,
		chatCommandState,
		requestToolApproval,
		resolveToolPolicy,
		askQuestionRef: tuiAskQuestion,
		resolveMistakeLimitDecision,
		switchToActModeTool,
		onAgentEvent: (event) => {
			uiEvents.emit("agent", zeroCliAgentEventCost(event, zeroCurrentTurnCost));
		},
		onTeamEvent: (event) => {
			uiEvents.emit("team", event);
		},
		onPendingPrompts: (event) => {
			uiEvents.emit("pending-prompts", event);
		},
		onPendingPromptSubmitted: (event) => {
			uiEvents.emit("pending-prompt-submitted", event);
		},
		onTeamProgress: (event) => {
			uiEvents.emit("team-progress", event);
		},
	});
	let modeChangePromise: Promise<void> | undefined;
	let modeChangeTarget: "plan" | "act" | undefined;
	const modeSwitchNotice = createModeSwitchNoticeTracker();

	const isInteractiveMode = (mode: unknown): mode is "plan" | "act" =>
		mode === "plan" || mode === "act";

	const applyModeChange = (mode: "plan" | "act"): Promise<void> => {
		if (modeChangePromise && modeChangeTarget === mode) {
			return modeChangePromise;
		}
		let next: Promise<void>;
		next = (async () => {
			if (modeChangePromise) {
				await modeChangePromise;
			}
			await sessionRuntime.ensureReady();
			const from = config.mode;
			await sessionRuntime.applyMode(mode);
			if (isInteractiveMode(from)) {
				modeSwitchNotice.record(from, mode);
			}
		})().finally(() => {
			if (modeChangePromise === next) {
				modeChangePromise = undefined;
				modeChangeTarget = undefined;
			}
		});
		modeChangePromise = next;
		modeChangeTarget = mode;
		return next;
	};

	const waitForSubmittedMode = async (mode: unknown): Promise<void> => {
		if (!isInteractiveMode(mode)) return;
		if (modeChangePromise) {
			await modeChangePromise;
		}
		if (config.mode !== mode) {
			await applyModeChange(mode);
		}
	};

	let isRunning = false;
	// True from submit until onSubmit has fully returned. `isRunning` follows
	// the TUI, which flips it off as soon as the agent's last event arrives —
	// while onSubmit is still reading the turn's usage. A policy restart in that
	// window cleared the active session mid-turn ("Unknown session: ") and
	// started over with an empty history.
	let turnInFlight = false;
	const isTurnBusy = () => isRunning || turnInFlight;
	setActiveRuntimeAbort(sessionRuntime.abortAll);

	let cleanupPromise: Promise<InteractiveExitSummary | undefined> | undefined;

	const handleSigint = () => {
		if (isRunning) {
			if (sessionRuntime.abortAll()) {
				return;
			}
			void cleanupRuntime().finally(() => {
				process.exitCode = 0;
				tuiApp?.destroy();
			});
			return;
		}
		tuiApp?.destroy();
	};
	const handleSigterm = () => {
		if (isRunning) {
			sessionRuntime.abortAll();
			return;
		}
		tuiApp?.destroy();
	};
	const cleanupRuntime = async (): Promise<
		InteractiveExitSummary | undefined
	> => {
		if (cleanupPromise) {
			return await cleanupPromise;
		}
		cleanupPromise = (async () => {
			process.off("SIGINT", handleSigint);
			process.off("SIGTERM", handleSigterm);
			let exitSummary: InteractiveExitSummary | undefined;
			try {
				exitSummary = await sessionRuntime.cleanup();
			} finally {
				await pluginChatCommandHostPromise?.catch(() => []);
				await pluginChatCommandHostShutdown?.().catch(() => {
					// Best effort cleanup for plugin command discovery sandbox.
				});
				pluginChatCommandHostShutdown = undefined;
				// Close the Chrome instances the web providers launched. They are
				// spawned detached so a mid-turn crash doesn't take the logged-in
				// session with it, which also means they outlive a clean exit and
				// keep holding their --remote-debugging-port. Only browsers we
				// spawned ourselves are registered, and local model runtimes
				// (llamacpp) are deliberately left running — see
				// llms' tool-pipeline/browser-processes.ts.
				await shutdownLaunchedBrowsers().catch(() => []);
				setActiveRuntimeAbort(undefined);
				setActiveRuntimeCleanup(undefined);
			}
			return exitSummary;
		})();
		return await cleanupPromise;
	};
	const sessionPolicyRefresher = createSessionPolicyRefresher({
		isTurnBusy,
		isShutdownRequested: () => sessionRuntime.isShutdownRequested(),
		ensureReady: () => sessionRuntime.ensureReady(),
		restart: () => sessionRuntime.restartWithCurrentMessages(),
		onError: (error) => {
			logCliError(config.logger, "Interactive policy refresh failed", {
				error,
			});
			writeErr(error instanceof Error ? error.message : String(error));
		},
	});
	const refreshInteractiveSessionPolicies = sessionPolicyRefresher.refresh;
	const refreshInteractiveSessionPoliciesIfPending =
		sessionPolicyRefresher.refreshIfPending;

	const shouldRefreshInteractiveSessionForConfigItem = (
		item: InteractiveConfigItem,
	): boolean =>
		item.kind === "tool" ||
		item.kind === "plugin" ||
		item.kind === "skill" ||
		item.kind === "mcp";

	const onToggleConfigItem = async (
		item: InteractiveConfigItem,
		options: LoadInteractiveConfigDataOptions = {},
	): Promise<
		Awaited<ReturnType<typeof configDataLoader.onToggleConfigItem>>
	> => {
		const data = await configDataLoader.onToggleConfigItem(item, options);
		if (data && shouldRefreshInteractiveSessionForConfigItem(item)) {
			await refreshInteractiveSessionPolicies();
		}
		return data;
	};
	const onDeleteConfigItem = async (
		item: InteractiveConfigItem,
		options: LoadInteractiveConfigDataOptions = {},
	): Promise<
		Awaited<ReturnType<typeof configDataLoader.onDeleteConfigItem>>
	> => {
		const data = await configDataLoader.onDeleteConfigItem(item, options);
		if (data && shouldRefreshInteractiveSessionForConfigItem(item)) {
			await refreshInteractiveSessionPolicies();
		}
		return data;
	};
	const toQueuedPromptItem = (prompt: {
		id: string;
		prompt: string;
		delivery: "queue" | "steer";
		attachmentCount: number;
	}): QueuedPromptItem => ({
		id: prompt.id,
		prompt: prompt.prompt,
		steer: prompt.delivery === "steer",
		attachmentCount: prompt.attachmentCount,
	});

	process.on("SIGINT", handleSigint);
	process.on("SIGTERM", handleSigterm);

	disableOpenTuiGraphicsProbe();
	const { renderOpenTui } = await import("../tui/index");

	// eslint-disable-next-line prefer-const
	let tuiApp: Awaited<ReturnType<typeof renderOpenTui>> | undefined;
	setActiveRuntimeCleanup(() => {
		tuiApp?.destroy();
	});
	let startupErrorReported = false;
	const loadDeferredInitialMessages = resumeSessionId?.trim()
		? async () => {
				try {
					await sessionRuntime.ensureReady();
					const { messages } = await sessionRuntime.readCurrentMessages();
					const usage = await sessionRuntime.getAccumulatedUsage({
						inputTokens: 0,
						outputTokens: 0,
					});
					return {
						messages,
						totalCost: usage.totalCost,
						currentContextSize: getCurrentContextSize(messages),
					};
				} catch (error) {
					startupErrorReported = true;
					logCliError(config.logger, "Interactive startup failed", { error });
					throw error;
				}
			}
		: undefined;

	tuiApp = await renderOpenTui({
		config,
		startupTarget: options?.startupTarget,
		initialPrompt: options?.initialPrompt,
		runbatch: options?.runbatch,
		loadDeferredInitialMessages,
		initialRepoStatus,
		workflowSlashCommands,
		loadAdditionalSlashCommands,
		loadWelcomeLine: async () =>
			await resolveClineWelcomeLine({
				config,
				clineApiBaseUrl: options?.clineApiBaseUrl,
				clineProviderSettings: options?.clineProviderSettings,
			}),
		loadClineAccount: async () =>
			await loadClineAccountSnapshot({
				config,
				clineApiBaseUrl: options?.clineApiBaseUrl,
			}),
		loadIndividualSubscriptionPlans: async () =>
			await loadIndividualSubscriptionPlans({
				config,
				clineApiBaseUrl: options?.clineApiBaseUrl,
				clineProviderSettings: options?.clineProviderSettings,
			}),
		switchClineAccount: async (organizationId) =>
			await switchClineAccount({
				config,
				organizationId,
				clineApiBaseUrl: options?.clineApiBaseUrl,
			}),
		loadConfigData: configDataLoader.loadConfigData,
		onToggleConfigItem,
		onDeleteConfigItem,
		subscribeToEvents: ({
			onAgentEvent: onAgent,
			onTeamEvent: onTeam,
			onPendingPrompts,
			onPendingPromptSubmitted,
			onTeamProgress,
		}) => {
			uiEvents.on("agent", onAgent);
			uiEvents.on("team", onTeam);
			uiEvents.on("pending-prompts", onPendingPrompts);
			uiEvents.on("pending-prompt-submitted", onPendingPromptSubmitted);
			uiEvents.on("team-progress", onTeamProgress);
			return () => {
				uiEvents.off("agent", onAgent);
				uiEvents.off("team", onTeam);
				uiEvents.off("pending-prompts", onPendingPrompts);
				uiEvents.off("pending-prompt-submitted", onPendingPromptSubmitted);
				uiEvents.off("team-progress", onTeamProgress);
			};
		},
		onSubmit: async (input, mode, delivery, attachments, onCommandOutput) => {
			let commandOutput: string | undefined;
			let zeroTurnCost = false;
			try {
				await sessionRuntime.ensureReady();
				await waitForSubmittedMode(mode);
				sessionRuntime.resetAbortRequest();
				if (!delivery) {
					isRunning = true;
					turnInFlight = true;
				}

				let chatCommandResult = await runInteractiveChatCommand({
					prompt: input,
					enabled: enableChatCommands,
					config,
					host: interactiveChatCommandHost,
					chatCommandState,
					autoApproveAllRef,
					setInteractiveAutoApprove,
					sessionRuntime,
					stop: () => tuiApp?.destroy(),
					onCommandOutput,
				});
				if (chatCommandResult.handled) {
					return chatCommandResult.turnResult;
				}
				if (
					shouldTryPluginChatCommands(input) &&
					!pluginChatCommandHostLoaded
				) {
					await ensurePluginChatCommandHost();
					chatCommandResult = await runInteractiveChatCommand({
						prompt: input,
						enabled: enableChatCommands,
						config,
						host: interactiveChatCommandHost,
						chatCommandState,
						autoApproveAllRef,
						setInteractiveAutoApprove,
						sessionRuntime,
						stop: () => tuiApp?.destroy(),
						onCommandOutput,
					});
					if (chatCommandResult.handled) {
						return chatCommandResult.turnResult;
					}
				}
				input = chatCommandResult.input;
				commandOutput = chatCommandResult.commandOutput;
				zeroTurnCost = await shouldZeroClineFreeModelCost(config);
				zeroCurrentTurnCost = zeroTurnCost;
				const {
					prompt: userInput,
					userImages,
					userFiles,
				} = await buildUserInputMessage(input, userInstructionService, {
					// Read off `config` rather than captured once: `/manager` and a
					// plan/act switch both rebuild this mid-session, and a reminder
					// that quotes the previous contract is worse than none.
					systemPrompt: config.systemPrompt,
				});
				const mergedUserImages = [
					...(attachments?.userImages ?? []),
					...userImages,
				];
				// Mark a preceding user-initiated mode switch on this message so
				// the model sees exactly when the rules changed, instead of only
				// inferring it from the user_input mode attribute flipping.
				const switchNotice = modeSwitchNotice.consume();
				const noticedUserInput = switchNotice
					? `${formatModeSwitchNotice(switchNotice.from, switchNotice.to)}\n${userInput}`
					: userInput;

				const applyPendingModeChange = async (): Promise<
					AppliedModeChange | undefined
				> => {
					if (!pendingModeChange.current) return undefined;
					const applied: AppliedModeChange = {
						mode: pendingModeChange.current,
						source: pendingModeChange.source ?? "ui",
					};
					pendingModeChange.current = null;
					pendingModeChange.source = null;
					const from = config.mode;
					await sessionRuntime.applyMode(applied.mode);
					tuiModeChanged.current?.(applied.mode);
					// The switch_to_act_mode path announces itself through the
					// continuation prompt; only UI toggles need a notice.
					if (applied.source === "ui" && isInteractiveMode(from)) {
						modeSwitchNotice.record(from, applied.mode);
					}
					return applied;
				};

				const result = await sendTurnWithActModeContinuation({
					sendInitialTurn: () =>
						sessionRuntime.sendCurrentTurn({
							prompt: noticedUserInput,
							mode,
							userImages:
								mergedUserImages.length > 0 ? mergedUserImages : undefined,
							userFiles: userFiles.length > 0 ? userFiles : undefined,
							delivery,
						}),
					sendContinuationTurn: (prompt) =>
						sessionRuntime.sendCurrentTurn({ prompt, mode: "act" }),
					applyPendingModeChange,
				});

				if (!result) {
					return {
						usage: { inputTokens: 0, outputTokens: 0 },
						iterations: 0,
						finishReason: "queued",
						queued: delivery === "queue" || delivery === "steer",
						commandOutput,
					};
				}
				if (result.finishReason !== "completed") {
					if (result.finishReason === "aborted" || isAbortInProgress()) {
						const usage = zeroCliUsageCost(
							await sessionRuntime.getAccumulatedUsage(result.usage),
							zeroTurnCost,
						);
						return {
							usage,
							currentContextSize: getCurrentContextSize(result.messages),
							iterations: result.iterations,
							finishReason: "aborted",
							commandOutput,
						};
					}
					const errorText = result.text.trim();
					throw new Error(
						errorText || `Turn finished with ${result.finishReason}`,
					);
				}
				const usage = zeroCliUsageCost(
					await sessionRuntime.getAccumulatedUsage(result.usage),
					zeroTurnCost,
				);
				return {
					usage,
					currentContextSize: getCurrentContextSize(result.messages),
					iterations: result.iterations,
					finishReason: result.finishReason,
					commandOutput,
				};
			} catch (error) {
				if (isAbortInProgress()) {
					return {
						usage: { inputTokens: 0, outputTokens: 0 },
						iterations: 0,
						finishReason: "aborted",
						commandOutput,
					};
				}
				logCliError(config.logger, "Interactive turn failed", {
					error,
					sessionId: sessionRuntime.getActiveSessionId() || undefined,
					delivery,
				});
				throw error;
			} finally {
				zeroCurrentTurnCost = false;
				if (!delivery) {
					isRunning = false;
					turnInFlight = false;
					clearAbortInProgress();
					refreshInteractiveSessionPoliciesIfPending();
				}
			}
		},
		onUpdatePendingPrompt: async (update) => {
			await sessionRuntime.ensureReady();
			const result = await sessionRuntime.updatePendingPrompt(update);
			return {
				sessionId: result.sessionId,
				prompts: result.prompts.map(toQueuedPromptItem),
				prompt: result.prompt ? toQueuedPromptItem(result.prompt) : undefined,
				updated: result.updated,
				removed: result.removed,
			};
		},
		onRemovePendingPrompt: async (promptId) => {
			await sessionRuntime.ensureReady();
			const result = await sessionRuntime.removePendingPrompt(promptId);
			return {
				sessionId: result.sessionId,
				prompts: result.prompts.map(toQueuedPromptItem),
				prompt: result.prompt ? toQueuedPromptItem(result.prompt) : undefined,
				updated: result.updated,
				removed: result.removed,
			};
		},
		onAbort: () => {
			return sessionRuntime.abortAll();
		},
		onStopBackgroundWorkers: (agentId) =>
			sessionRuntime.stopBackgroundWorkers(agentId),
		onExit: () => {
			tuiApp?.destroy();
		},
		onRunningChange: (running) => {
			isRunning = running;
			if (!running) {
				sessionRuntime.resetAbortRequest();
				refreshInteractiveSessionPoliciesIfPending();
			}
		},
		onTurnErrorReported: () => {},
		onAutoApproveChange: (enabled) => {
			setInteractiveAutoApprove(enabled);
			setToolAutoApproveGlobally(enabled);
			void refreshInteractiveSessionPolicies();
		},
		onCompactionModeChange: async (mode) => {
			await sessionRuntime.ensureReady();
			applyCliCompactionMode(config, mode);
			setCompactionModeGlobally(mode);
			await sessionRuntime.restartWithCurrentMessages();
		},
		onModeChange: async (mode) => {
			if (!isInteractiveMode(mode)) return;
			// Persist the user's choice immediately, even when the switch is
			// deferred until the current turn aborts, so it survives restarts.
			setPlanActModeGlobally(mode);
			if (isRunning) {
				pendingModeChange.current = mode;
				pendingModeChange.source = "ui";
				sessionRuntime.abortAll();
				return;
			}
			await applyModeChange(mode);
		},
		onNewSession: async () => {
			await sessionRuntime.resetForNewSession();
		},
		onModelChange: () =>
			applyInteractiveModelChange({
				config,
				providerSettingsManager,
				sessionRuntime,
			}),
		onSessionRestart: async () => {
			await sessionRuntime.ensureReady();
			await sessionRuntime.restartEmpty();
		},
		onStartManager: async (managerProviderId: string) => {
			await sessionRuntime.ensureReady();
			if (managerProviderId !== config.providerId) {
				config.providerId = managerProviderId;
				// A provider switch brings its own model list with it. Taking the
				// model from that provider's saved settings — and its catalogue when
				// there are none — keeps the session off the previous provider's
				// model id, which would fail on the first turn.
				const settings =
					providerSettingsManager.getProviderSettings(managerProviderId);
				const resolved = await resolveProviderConfig(
					managerProviderId,
					{
						loadLatestOnInit: true,
						loadPrivateOnAuth: true,
						failOnError: false,
					},
					providerSettingsManager.getProviderConfig(managerProviderId, {
						includeKnownModels: false,
					}),
				).catch(() => undefined);
				if (resolved?.knownModels) {
					config.knownModels = resolved.knownModels;
				}
				config.modelId =
					settings?.model?.trim() ||
					Object.keys(config.knownModels ?? {})[0] ||
					config.modelId;
				await onProviderChange({ config, providerId: managerProviderId });
			}
			// Rebuilds the system prompt as a manager's and turns teams on, which
			// is what makes the roster load and the delegation tools exist.
			await enableManagerForPrompt(config);
			await sessionRuntime.restartEmpty();
		},
		// The mirror image: rebuild the system prompt as a plain session's and
		// restart. The provider is left where the manager put it -- switching it
		// back would undo a `/model` choice the user may have made since.
		onStopManager: async () => {
			await sessionRuntime.ensureReady();
			await disableManagerForPrompt(config);
			await sessionRuntime.restartEmpty();
		},
		onAccountChange: async () => {
			await sessionRuntime.ensureReady();
			await loadClineAccountSnapshot({
				config,
				clineApiBaseUrl: options?.clineApiBaseUrl,
			}).catch((error) => {
				logCliError(
					config.logger,
					"Cline account refresh after account change failed",
					{ error },
				);
			});
			await sessionRuntime.restartWithCurrentMessages();
		},
		// resumeSession initializes the manager and starts the selected session
		// directly. Ensuring a session first would mint an empty history entry
		// when the TUI was launched through `cline history`.
		onResumeSession: async (sessionId: string) =>
			await resumeInteractiveSession(sessionRuntime, sessionId),
		onExportHistorySession: async (sessionId, format) =>
			await exportHistorySession({
				sessionId,
				format,
				outputDirectory: config.cwd,
			}),
		onDeleteHistorySession: async (sessionId) => {
			assertHistorySessionIsDeletable(
				sessionId,
				sessionRuntime.getActiveSessionId(),
			);
			return (await deleteSession(sessionId)).deleted;
		},
		getSessionId: () => sessionRuntime.getActiveSessionId() || undefined,
		onCompact: async () => {
			await sessionRuntime.ensureReady();
			return await sessionRuntime.compactCurrentSession();
		},
		onAutocompact: async (tokens: number) => {
			// Auto-compaction triggers at `resolveEffectiveMaxInputTokens(model.info)`
			// (maxInputTokens ?? contextWindow, else the 128k SDK default). Override
			// the model's maxInputTokens in knownModels so the effective context limit
			// drives both the compaction trigger and the status bar's used/total readout.
			await sessionRuntime.ensureReady();
			const existing = config.knownModels?.[config.modelId];
			if (existing) {
				config.knownModels = {
					...config.knownModels,
					[config.modelId]: { ...existing, maxInputTokens: tokens },
				};
			} else {
				config.knownModels = {
					...(config.knownModels ?? {}),
					[config.modelId]: { id: config.modelId, maxInputTokens: tokens },
				};
			}
			// The live session holds its own copy of the config (in the hub daemon,
			// a different process), so mutating ours changed nothing it reads: the
			// limit was reported as set and compaction never fired. Restart it on
			// the current transcript, like a plan/act toggle, to hand it over.
			await sessionRuntime.restartWithCurrentMessages();
		},
		onFork: async () => {
			await sessionRuntime.ensureReady();
			return await sessionRuntime.forkCurrentSession();
		},
		getCheckpointData: async () => {
			await sessionRuntime.ensureReady();
			return await sessionRuntime.getCheckpointData();
		},
		onRestoreCheckpoint: async (runCount, restoreWorkspace) => {
			await sessionRuntime.ensureReady();
			return await sessionRuntime.restoreCheckpoint(runCount, restoreWorkspace);
		},
		setToolApprover: (fn) => {
			tuiToolApprover.current = fn;
		},
		setAskQuestion: (fn) => {
			tuiAskQuestion.current = fn;
		},
		setModeChangeNotifier: (fn) => {
			tuiModeChanged.current = fn;
		},
	});

	if (!loadDeferredInitialMessages && options?.startupTarget !== "history") {
		setTimeout(() => {
			void sessionRuntime.ensureReady().catch((error) => {
				if (sessionRuntime.isShutdownRequested() || startupErrorReported) {
					return;
				}
				startupErrorReported = true;
				logCliError(config.logger, "Interactive startup failed", { error });
				writeErr(error instanceof Error ? error.message : String(error));
				tuiApp?.destroy();
			});
		}, 0);
	}

	let exitSummary: InteractiveExitSummary | undefined;
	let resumeAfterUpdate: string | undefined;
	try {
		await tuiApp.waitUntilExit();
	} finally {
		resumeAfterUpdate = sessionRuntime.getActiveSessionId() || undefined;
		exitSummary = await cleanupRuntime();
	}
	if (isUpdateRestartRequested()) {
		prepareTerminalForPostTuiOutput();
		await relaunchForUpdate(resumeAfterUpdate);
	}
	if (exitSummary) {
		prepareTerminalForPostTuiOutput();
		writeln(formatInteractiveExitSummary(exitSummary));
	}
}
