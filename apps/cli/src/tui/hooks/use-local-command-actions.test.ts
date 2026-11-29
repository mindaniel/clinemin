import { describe, expect, it, vi } from "vitest";
import { formatCompactionStatus } from "../utils/compaction-status";
import {
	type LocalSlashCommandActionInput,
	runLocalSlashCommandAction,
} from "./local-command-actions";

function makeActions(
	overrides: Partial<Omit<LocalSlashCommandActionInput, "name">> = {},
): Omit<LocalSlashCommandActionInput, "name"> {
	return {
		isRunning: false,
		openAccount: vi.fn(),
		openConfig: vi.fn(),
		openMcpManager: vi.fn(async () => false),
		openModelSelector: vi.fn(),
		openSkills: vi.fn(),
		runCompact: vi.fn(),
		runAutocompact: vi.fn(async () => false),
		runFork: vi.fn(),
		runUndo: vi.fn(async () => {}),
		clearConversation: vi.fn(async () => {}),
		openHelp: vi.fn(),
		openHistory: vi.fn(),
		exitCline: vi.fn(),
		findChat: vi.fn(async () => true),
		openProfiles: vi.fn(async () => true),
		openWorkers: vi.fn(async () => true),
		openManager: vi.fn(async () => true),
		pasteReply: vi.fn(async () => true),
		setNote: vi.fn(() => true),
		switchProfile: vi.fn(async () => true),
		configureTelegram: vi.fn(async () => true),
		setupWeb: vi.fn(async () => true),
		setKeepAwake: vi.fn(async () => true),
		setTemporaryChat: vi.fn(() => true),
		restartForUpdate: vi.fn(async () => true),
		restartHub: vi.fn(async () => true),
		openLogin: vi.fn(async () => true),
		openWatch: vi.fn(async () => true),
		stopWorker: vi.fn(async () => true),
		...overrides,
	};
}

describe("runLocalSlashCommandAction", () => {
	it("routes /watch and /stopworker with their argument", async () => {
		const openWatch = vi.fn(async () => true);
		const stopWorker = vi.fn(async () => true);
		const actions = makeActions({ openWatch, stopWorker });

		await runLocalSlashCommandAction({
			...actions,
			name: "watch",
			invocation: { text: "/watch qwen" } as never,
		});
		await runLocalSlashCommandAction({
			...actions,
			name: "stopworker",
			invocation: { text: "/stopworker" } as never,
		});

		expect(openWatch).toHaveBeenCalledWith("qwen");
		expect(stopWorker).toHaveBeenCalledWith("");
	});

	it("routes /login to the login action", async () => {
		const openLogin = vi.fn(async () => true);
		const actions = makeActions({ openLogin });

		await runLocalSlashCommandAction({ ...actions, name: "login" });

		expect(openLogin).toHaveBeenCalledOnce();
	});

	it("routes /setupweb to the phone app setup", async () => {
		const setupWeb = vi.fn(async () => true);
		const actions = makeActions({ setupWeb });

		await runLocalSlashCommandAction({ ...actions, name: "setupweb" });

		expect(setupWeb).toHaveBeenCalledOnce();
	});

	it("routes /update to the restart action", async () => {
		const restartForUpdate = vi.fn(async () => true);
		const actions = makeActions({ restartForUpdate });

		await runLocalSlashCommandAction({ ...actions, name: "update" });

		expect(restartForUpdate).toHaveBeenCalledOnce();
	});

	it("routes /restart to the hub restart, not the update", async () => {
		const restartHub = vi.fn(async () => true);
		const restartForUpdate = vi.fn(async () => true);
		const actions = makeActions({ restartHub, restartForUpdate });

		await runLocalSlashCommandAction({ ...actions, name: "restart" });

		expect(restartHub).toHaveBeenCalledOnce();
		expect(restartForUpdate).not.toHaveBeenCalled();
	});

	it("opens the manager dialog for a bare /manager", async () => {
		const openManager = vi.fn(async () => true);
		const actions = makeActions({ openManager });

		await runLocalSlashCommandAction({
			...actions,
			name: "manager",
			invocation: { text: "/manager", cursorOffset: 8 },
		});

		expect(openManager).toHaveBeenCalledWith("");
	});

	it("passes a task through so the chat runner still handles it", async () => {
		// `/manager <task>` rebuilds the system prompt around that task, which
		// only the runtime can do — the dialog must not swallow it.
		const openManager = vi.fn(async () => false);
		const actions = makeActions({ openManager });

		const handled = await runLocalSlashCommandAction({
			...actions,
			name: "manager",
			invocation: { text: "/manager fix the build", cursorOffset: 22 },
		});

		expect(openManager).toHaveBeenCalledWith("fix the build");
		expect(handled).toBe(false);
	});

	it("opens the skills picker with skills", () => {
		const openSkills = vi.fn();
		const actions = makeActions({ openSkills });
		const invocation = {
			text: "please /skills",
			cursorOffset: "please /skills".length,
			replaceRange: { start: "please ".length, end: "please /skills".length },
		};

		const handled = runLocalSlashCommandAction({
			name: "skills",
			invocation,
			...actions,
		});

		expect(handled).toBe(true);
		expect(openSkills).toHaveBeenCalledWith(invocation);
	});

	it("opens settings to the plugins tab with plugins", () => {
		const openConfig = vi.fn();
		const actions = makeActions({ openConfig });

		const handled = runLocalSlashCommandAction({
			name: "plugins",
			...actions,
		});

		expect(handled).toBe(true);
		expect(openConfig).toHaveBeenCalledWith({ initialTab: "plugins" });
	});

	it("does not start compaction while a turn is running", () => {
		const runCompact = vi.fn();
		const actions = makeActions({ isRunning: true, runCompact });

		const handled = runLocalSlashCommandAction({
			name: "compact",
			...actions,
		});

		expect(handled).toBe(true);
		expect(runCompact).not.toHaveBeenCalled();
	});

	it("starts compaction while the session is idle", () => {
		const runCompact = vi.fn();
		const actions = makeActions({ runCompact });

		const handled = runLocalSlashCommandAction({
			name: "compact",
			...actions,
		});

		expect(handled).toBe(true);
		expect(runCompact).toHaveBeenCalledOnce();
	});

	it("invokes openProfiles for the /profiles command", async () => {
		const openProfiles = vi.fn(async () => true);
		const actions = makeActions({ openProfiles });
		await expect(
			runLocalSlashCommandAction({ name: "profiles", ...actions }),
		).resolves.toBe(true);
		expect(openProfiles).toHaveBeenCalledOnce();
		// `/profile` (singular) is a different command — the session's Chrome
		// login, not the named connections a worker runs on.
		expect(actions.switchProfile).not.toHaveBeenCalled();
	});

	it("invokes openWorkers for the /workers command", async () => {
		const openWorkers = vi.fn(async () => true);
		const actions = makeActions({ openWorkers });

		await expect(
			runLocalSlashCommandAction({ name: "workers", ...actions }),
		).resolves.toBe(true);
		expect(openWorkers).toHaveBeenCalledOnce();
	});

	it("invokes findChat for the /findchat command", async () => {
		const findChat = vi.fn(async () => true);
		const actions = makeActions({ findChat });

		const handled = runLocalSlashCommandAction({
			name: "findchat",
			...actions,
		});

		await expect(handled).resolves.toBe(true);
		expect(findChat).toHaveBeenCalledOnce();
	});

	it("parses the autocompact argument (with suffix) and runs it", async () => {
		const runAutocompact = vi.fn(async () => true);
		const actions = makeActions({ runAutocompact });

		const handled = await runLocalSlashCommandAction({
			name: "autocompact",
			invocation: { text: "/autocompact 1M", cursorOffset: 13 },
			...actions,
		});

		expect(handled).toBe(true);
		expect(runAutocompact).toHaveBeenCalledWith(1_000_000);
	});

	it("passes undefined to autocompact when no argument is given", async () => {
		const runAutocompact = vi.fn(async () => false);
		const actions = makeActions({ runAutocompact });

		const handled = await runLocalSlashCommandAction({
			name: "autocompact",
			...actions,
		});

		expect(handled).toBe(false);
		expect(runAutocompact).toHaveBeenCalledWith(undefined);
	});

	it("waits for clear to reset the runtime session", async () => {
		let resolveClear: (() => void) | undefined;
		const clearConversation = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveClear = resolve;
				}),
		);
		const actions = makeActions({ clearConversation });

		const handled = runLocalSlashCommandAction({
			name: "clear",
			...actions,
		});
		const handledPromise = Promise.resolve(handled);
		let settled = false;
		void handledPromise.then(() => {
			settled = true;
		});

		await Promise.resolve();

		expect(clearConversation).toHaveBeenCalledOnce();
		expect(settled).toBe(false);

		resolveClear?.();

		expect(await handledPromise).toBe(true);
		expect(settled).toBe(true);
	});

	it("waits for undo to finish restoring", async () => {
		let resolveUndo: (() => void) | undefined;
		const runUndo = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveUndo = resolve;
				}),
		);
		const actions = makeActions({ runUndo });

		const handled = runLocalSlashCommandAction({
			name: "undo",
			...actions,
		});
		const handledPromise = Promise.resolve(handled);
		let settled = false;
		void handledPromise.then(() => {
			settled = true;
		});

		await Promise.resolve();

		expect(runUndo).toHaveBeenCalledOnce();
		expect(settled).toBe(false);

		resolveUndo?.();

		expect(await handledPromise).toBe(true);
		expect(settled).toBe(true);
	});

	it("exits Cline with quit", () => {
		vi.useFakeTimers();
		const exitCline = vi.fn();
		const actions = makeActions({ exitCline });

		try {
			const handled = runLocalSlashCommandAction({
				name: "quit",
				...actions,
			});

			expect(handled).toBe(true);
			expect(exitCline).not.toHaveBeenCalled();

			vi.runAllTimers();

			expect(exitCline).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("formatCompactionStatus", () => {
	it("reports when core did not return a compaction result", () => {
		expect(
			formatCompactionStatus({
				messagesBefore: 300,
				messagesAfter: 300,
				compacted: false,
			}),
		).toBe("No compaction needed.");
	});

	it("reports same-count compaction without implying no-op", () => {
		expect(
			formatCompactionStatus({
				messagesBefore: 300,
				messagesAfter: 300,
				compacted: true,
			}),
		).toBe("Compacted context; message count stayed at 300 messages.");
	});

	it("reports empty sessions separately", () => {
		expect(
			formatCompactionStatus({
				messagesBefore: 0,
				messagesAfter: 0,
				compacted: false,
			}),
		).toBe("No messages to compact.");
	});
});
