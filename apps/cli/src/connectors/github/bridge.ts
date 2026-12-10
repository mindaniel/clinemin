/**
 * The loop: read the chat repo every few seconds, turn new issues and
 * comments into turns on minh sessions, and write the replies back.
 */

import {
	type RemoteCommandResult,
	runRemoteClineCommand,
} from "../../commands/remote-command";
import { type BridgeConfig, readJson, statePath, writeJson } from "./config";
import { sessionDataDir } from "./folders";
import {
	type Comment,
	GitHub,
	type Issue,
	issueNumberFromUrl,
	RateLimitedError,
} from "./github";
import { type BridgeHub, Hub, type HubEvent } from "./hub";
import { listLocalChats, type MirrorEntry, readTranscript } from "./mirror";
import {
	type ChatOptions,
	chatTitle,
	MAX_COMMENT_CHARS,
	parseCommand,
	readMarker,
	readOptions,
	stripOptions,
	withMarker,
	withOptions,
} from "./protocol";
import { Push } from "./push";
import { ReplyWriter, summarizeToolInput } from "./reply";

export interface BridgeState {
	/** Issues and comments older than this were there before the bridge. */
	startedAt: string;
	lastCommentId: number;
	commentsSince: string;
	/** Issue number -> its minh session. */
	chats: Record<string, ChatState>;
	/** Issues whose opening message has been sent. */
	openedIssues: number[];
	/** Terminal session -> the issue it is copied into. */
	mirrors?: Record<string, MirrorState>;
}

interface MirrorState {
	issue: number;
	/** Last transcript message copied (or skipped). */
	lastId?: string;
	/** A phone turn ran on it: its messages are on the issue already. */
	skipToEnd?: boolean;
}

interface ChatState {
	sessionId?: string;
	title?: string;
	/** What the phone picked for this chat. */
	options?: ChatOptions;
	/** provider|model|autoApprove the session runs with; a change starts a new one. */
	applied?: string;
	/** The issue is closed (archived or deleted) and its session let go. */
	closed?: boolean;
	/** Copied from a minh window; its session is not the bridge's to stop. */
	mirrored?: boolean;
}

export const OPTIONS_FILE = ".minh/options.json";
const OPTIONS_REFRESH_MS = 10 * 60_000;

export function freshState(now = new Date()): BridgeState {
	return {
		startedAt: now.toISOString(),
		lastCommentId: 0,
		commentsSince: now.toISOString(),
		chats: {},
		openedIssues: [],
	};
}

const SINCE_BUCKET_MS = 10 * 60_000;
const SINCE_MARGIN_MS = 2 * 60_000;

/**
 * `since` for the comments query, held still for ten minutes at a time so the
 * URL (and so its ETag) stays the same and unchanged polls cost nothing.
 */
export function stableSince(nowMs: number): string {
	return new Date(
		Math.floor((nowMs - SINCE_MARGIN_MS) / SINCE_BUCKET_MS) * SINCE_BUCKET_MS,
	).toISOString();
}

interface ActiveTurn {
	issue: number;
	reply: ReplyWriter;
}

interface PendingApproval {
	issue: number;
	commentId: number;
	tool: string;
	body: string;
}

const MIRROR_EVERY_MS = 20_000;
/** A reply still being written is left until its transcript sits still this long. */
const MIRROR_QUIET_MS = 15_000;
/** Writes one sync may make, so a backlog drains without tripping GitHub's limits. */
const MIRROR_WRITES = 10;
/** Newest terminal chats picked up when the mirror first runs. */
const MIRROR_BACKFILL_CHATS = 15;
/** Messages copied into a new issue; earlier ones stay in the terminal. */
const MIRROR_BACKFILL_ENTRIES = 6;

/** Runs a `cline ...` line sent from the phone, in the chat's folder. */
export type RunClineCommand = (
	text: string,
	cwd: string,
) => RemoteCommandResult | Promise<RemoteCommandResult>;

/** Env for a cline started from the bridge: without the marks of a connector child. */
function terminalEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env.CLINE_CONNECTOR_DETACHED_CHILD;
	delete env.CLINE_GITHUB_CONNECT_CHILD;
	return env;
}

const defaultRunCli: RunClineCommand = (text, cwd) =>
	runRemoteClineCommand(text, { cwd, env: terminalEnv() });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Bridge {
	readonly github: GitHub;
	readonly hub: BridgeHub;
	readonly push: Push;
	private state: BridgeState;
	private readonly queues = new Map<number, Promise<void>>();
	private readonly active = new Map<string, ActiveTurn>();
	private readonly approvals = new Map<string, PendingApproval>();
	private stopped = false;

	private readonly sessionsDir: string;
	private readonly runCli: RunClineCommand;

	constructor(
		private readonly config: BridgeConfig,
		deps?: {
			github?: GitHub;
			hub?: BridgeHub;
			push?: Push;
			sessionsDir?: string;
			runCli?: RunClineCommand;
		},
	) {
		this.sessionsDir = deps?.sessionsDir ?? sessionDataDir();
		this.runCli = deps?.runCli ?? defaultRunCli;
		this.github =
			deps?.github ?? new GitHub(config.token, config.repo, config.apiBase);
		this.hub = deps?.hub ?? new Hub(config);
		this.push = deps?.push ?? new Push(this.github, config.vapid);
		this.state = {
			...freshState(),
			...readJson<Partial<BridgeState>>(statePath(), {}),
		};
	}

	private save(): void {
		writeJson(statePath(), this.state);
	}

	private readonly ignored = new Set<string>();

	private allowed(login: string | undefined): boolean {
		const ok =
			!!login && this.config.allowedUsers.includes(login.toLowerCase());
		if (!ok && login && !this.ignored.has(login)) {
			this.ignored.add(login);
			console.warn(
				`ignoring messages from ${login}: not in allowedUsers (${this.config.allowedUsers.join(", ")}) in config.json`,
			);
		}
		return ok;
	}

	async start(): Promise<void> {
		this.save();
		await this.push
			.publishKey()
			.catch((error) =>
				console.warn(
					"could not publish the push key:",
					(error as Error).message,
				),
			);
		await this.hub.connect();
		this.hub.onEvent((event) => this.onHubEvent(event));
		await this.publishOptions();
		console.log(
			`minh-mobile: watching ${this.config.repo} (hub ${this.hub.hubUrl})`,
		);
	}

	private optionsPublishedAt = 0;

	/** Lists the providers and models the phone can pick from (no keys). */
	async publishOptions(): Promise<void> {
		this.optionsPublishedAt = Date.now();
		try {
			const catalog = await this.hub.catalog();
			await this.github.writeFile(
				OPTIONS_FILE,
				`${JSON.stringify(catalog, null, 1)}\n`,
				"minh: models the phone can pick",
			);
		} catch (error) {
			console.warn(
				"could not publish the model list:",
				(error as Error).message,
			);
		}
	}

	async run(): Promise<void> {
		await this.start();
		await this.loop();
	}

	/** Poll until stopped. `start()` first. */
	async loop(): Promise<void> {
		while (!this.stopped) {
			try {
				if (Date.now() - this.optionsPublishedAt > OPTIONS_REFRESH_MS)
					await this.publishOptions();
				await this.tick();
			} catch (error) {
				if (error instanceof RateLimitedError) {
					console.warn(error.message);
					await sleep(error.waitMs);
					continue;
				}
				console.warn("poll failed:", (error as Error).message);
				await sleep(15_000);
			}
			await sleep(this.config.pollSeconds * 1000);
		}
	}

	stop(): void {
		this.stopped = true;
		this.hub.close();
	}

	/** One poll. Exposed for tests. */
	async tick(): Promise<void> {
		const issues = await this.github.recentIssues();
		if (issues) {
			for (const issue of [...issues].reverse()) this.onIssue(issue);
		}
		let since = this.state.commentsSince;
		for (;;) {
			const comments = await this.github.commentsSince(since);
			if (!comments) break;
			for (const comment of comments) this.onComment(comment);
			// A full page means more may be waiting (after a long stop): keep going.
			if (comments.length < 100) break;
			const last = comments[comments.length - 1].updated_at;
			if (last === since) break;
			since = last;
		}
		const next = stableSince(Date.now());
		if (next > this.state.commentsSince) this.state.commentsSince = next;
		this.save();
		if (
			this.config.mirrorTerminal !== false &&
			Date.now() - this.mirroredAt >= MIRROR_EVERY_MS
		) {
			this.mirroredAt = Date.now();
			try {
				await this.syncMirrors();
			} finally {
				this.save();
			}
		}
	}

	private mirroredAt = 0;

	/** Copy new messages of terminal chats into their issues. Exposed for tests. */
	async syncMirrors(now = Date.now()): Promise<void> {
		const mirrors = (this.state.mirrors ??= {});
		const days = this.config.mirrorDays ?? 7;
		const linked = new Set(
			Object.values(this.state.chats).map((chat) => chat.sessionId),
		);
		const chats = listLocalChats(
			this.sessionsDir,
			now - days * 86_400_000,
		).filter(
			(chat) =>
				!this.active.has(chat.sessionId) &&
				(mirrors[chat.sessionId] || !linked.has(chat.sessionId)),
		);
		const tooOld = new Set(
			chats
				.filter((chat) => !mirrors[chat.sessionId])
				.slice(0, -MIRROR_BACKFILL_CHATS)
				.map((chat) => chat.sessionId),
		);
		let budget = MIRROR_WRITES;
		for (const chat of chats) {
			if (budget <= 0) break;
			if (tooOld.has(chat.sessionId)) continue;
			const quiet = now - chat.updatedMs >= MIRROR_QUIET_MS;
			const mirror = mirrors[chat.sessionId];
			if (!mirror) {
				const entries = readTranscript(chat.messagesPath) ?? [];
				const ready = quiet ? entries : settled(entries);
				const first = ready[0];
				if (first?.role !== "user") continue;
				const issue = await this.github.createIssue(
					chat.title || chatTitle(first.text),
					withOptions(
						{
							...(chat.provider ? { provider: chat.provider } : {}),
							...(chat.model ? { model: chat.model } : {}),
							...(chat.cwd ? { cwd: chat.cwd } : {}),
						},
						clip(first.text),
					),
				);
				budget--;
				this.state.openedIssues.push(issue.number);
				this.state.chats[issue.number] = {
					sessionId: chat.sessionId,
					title: issue.title,
					options: readOptions(issue.body),
					mirrored: true,
				};
				const created: MirrorState = {
					issue: issue.number,
					lastId: first.lastId,
				};
				mirrors[chat.sessionId] = created;
				let rest = ready.slice(1);
				if (rest.length > MIRROR_BACKFILL_ENTRIES) {
					rest = rest.slice(-MIRROR_BACKFILL_ENTRIES);
					await this.github.addComment(
						issue.number,
						withMarker(
							{ kind: "notice" },
							"_Earlier messages are in the minh window's history._",
						),
					);
					budget--;
				}
				budget = await this.copyEntries(created, rest, budget);
				continue;
			}
			if (mirror.skipToEnd) {
				mirror.lastId =
					readTranscript(chat.messagesPath)?.at(-1)?.lastId ?? mirror.lastId;
				mirror.skipToEnd = false;
				continue;
			}
			const entries = readTranscript(chat.messagesPath, mirror.lastId);
			if (!entries || this.state.chats[mirror.issue]?.closed) {
				// Compacted (what was copied no longer lines up) or archived on
				// the phone: catch up to the end without writing.
				mirror.lastId =
					readTranscript(chat.messagesPath)?.at(-1)?.lastId ?? mirror.lastId;
				continue;
			}
			budget = await this.copyEntries(
				mirror,
				quiet ? entries : settled(entries),
				budget,
			);
		}
	}

	private async copyEntries(
		mirror: MirrorState,
		entries: MirrorEntry[],
		budget: number,
	): Promise<number> {
		for (const entry of entries) {
			if (budget <= 0) break;
			await this.github.addComment(
				mirror.issue,
				withMarker(
					entry.role === "user"
						? { kind: "user" }
						: { kind: "reply", state: "done" },
					clip(entry.text),
				),
			);
			budget--;
			mirror.lastId = entry.lastId;
		}
		return budget;
	}

	private onIssue(issue: Issue): void {
		if (issue.pull_request || !this.allowed(issue.user.login)) return;
		const known = this.state.chats[issue.number];
		if (issue.state === "closed") {
			// Archived or deleted on the phone: stop the run and let the session go.
			if (known && !known.closed) {
				known.closed = true;
				void this.release(issue.number).catch((error) =>
					console.warn(
						`issue #${issue.number}: could not stop its session:`,
						(error as Error).message,
					),
				);
			}
			return;
		}
		// Restored: the next message brings the session back from its transcript.
		if (known?.closed) known.closed = false;
		if (this.state.openedIssues.includes(issue.number)) return;
		if (issue.created_at < this.state.startedAt) return;
		this.state.openedIssues.push(issue.number);
		const options = readOptions(issue.body);
		const text = stripOptions(issue.body ?? "").trim() || issue.title;
		this.state.chats[issue.number] = {
			...this.state.chats[issue.number],
			title: issue.title,
			...(options ? { options } : {}),
		};
		const command = parseCommand(text);
		if (command?.name === "cline") {
			this.startCommand(issue.number, command);
			return;
		}
		this.enqueue(issue.number, text);
	}

	private onComment(comment: Comment): void {
		if (comment.id <= this.state.lastCommentId) return;
		if (comment.created_at < this.state.startedAt) return;
		this.state.lastCommentId = comment.id;
		if (readMarker(comment.body) || !this.allowed(comment.user.login)) return;
		const issue = issueNumberFromUrl(comment.issue_url);
		if (issue === undefined) return;
		const options = readOptions(comment.body);
		if (options) {
			// Settings only: the next message runs with them.
			const chat = (this.state.chats[issue] ??= {});
			chat.options = { ...chat.options, ...options };
			return;
		}
		const command = parseCommand(comment.body);
		if (command) {
			this.startCommand(issue, command);
			return;
		}
		this.enqueue(issue, comment.body);
	}

	/** Turns in one chat run one after another; chats run side by side. */
	private enqueue(issue: number, text: string): void {
		const previous = this.queues.get(issue) ?? Promise.resolve();
		const next = previous
			.then(() => this.runTurn(issue, text))
			.catch((error) =>
				console.warn(`issue #${issue}:`, (error as Error).message),
			);
		this.queues.set(issue, next);
	}

	/** Resolves when every queued turn has finished. For tests. */
	async idle(): Promise<void> {
		for (;;) {
			const pending = [...this.queues.values()];
			await Promise.all(pending);
			const now = [...this.queues.values()];
			if (
				now.length === pending.length &&
				now.every((p, i) => p === pending[i])
			)
				return;
		}
	}

	private async runTurn(issue: number, text: string): Promise<void> {
		const chat = (this.state.chats[issue] ??= {});
		const reply = new ReplyWriter(this.github, issue);
		await reply.start();
		let sessionId: string | undefined;
		try {
			const resolved = this.hub.resolve(chat.options);
			const key = `${resolved.provider}|${resolved.model}|${resolved.autoApprove}|${resolved.cwd}`;
			const title = chat.title || chatTitle(text);
			sessionId = chat.sessionId;
			if (sessionId && !(await this.hub.ensureLive(sessionId, chat.options)))
				sessionId = undefined;
			if (!sessionId) {
				sessionId = await this.hub.startSession(title, issue, chat.options);
			} else if ((chat.applied ?? key) !== key) {
				// Model or tool approval changed: same conversation, new session.
				sessionId = await this.hub.startSession(
					title,
					issue,
					chat.options,
					sessionId,
				);
			}
			chat.sessionId = sessionId;
			chat.applied = key;
			this.save();
			this.active.set(sessionId, { issue, reply });
			const result = await this.hub.send(sessionId, text, resolved.mode);
			const state =
				result.finishReason === "aborted"
					? "stopped"
					: result.error
						? "error"
						: "done";
			await reply.finish(state, result.text, result.error);
			await this.notify(
				issue,
				chat.title,
				state === "error" ? `Failed: ${result.error}` : reply.replyText,
			);
		} catch (error) {
			const message = (error as Error).message;
			await reply.finish("error", undefined, message);
			await this.notify(issue, chat.title, `Failed: ${message}`);
		} finally {
			if (sessionId) {
				this.active.delete(sessionId);
				// This turn is on the issue already; the copier skips past it.
				const mirror = this.state.mirrors?.[sessionId];
				if (mirror) mirror.skipToEnd = true;
			}
			this.expireApprovals(issue);
		}
	}

	private async notify(
		issue: number,
		title: string | undefined,
		body: string,
	): Promise<void> {
		await this.push
			.notify({
				title: title || `Chat #${issue}`,
				body: body.trim() || "Done.",
				issue,
			})
			.catch((error) => console.warn("push failed:", (error as Error).message));
	}

	private onHubEvent(event: HubEvent): void {
		const turn = this.active.get(event.sessionId);
		if (!turn) return;
		const payload = event.payload;
		switch (event.eventType) {
			case "runtime.chat.text_delta":
				if (typeof payload.text === "string")
					turn.reply.appendText(payload.text);
				return;
			case "runtime.chat.iteration_start":
				turn.reply.newStep();
				return;
			case "runtime.chat.tool_call_start":
				// The hub reports each tool twice; only the agent's copy has an id.
				if (
					typeof payload.toolCallId === "string" &&
					typeof payload.toolName === "string"
				) {
					turn.reply.tool(payload.toolName, payload.input);
				}
				return;
			case "approval.requested":
				void this.askApproval(turn.issue, payload).catch((error) =>
					console.warn("approval comment failed:", (error as Error).message),
				);
				return;
		}
	}

	private async askApproval(
		issue: number,
		payload: Record<string, unknown>,
	): Promise<void> {
		const approvalId = String(payload.approvalId ?? "");
		if (!approvalId) return;
		const tool = String(payload.toolName ?? "tool");
		let input =
			typeof payload.inputJson === "string"
				? payload.inputJson
				: JSON.stringify(payload.input ?? null);
		try {
			input = JSON.stringify(JSON.parse(input), null, 2);
		} catch {}
		if (input.length > 3000) input = `${input.slice(0, 3000)}\n…`;
		const body = `**${tool}** wants to run:\n\n\`\`\`json\n${input}\n\`\`\`\n\nReply \`/approve ${approvalId}\` or \`/deny ${approvalId}\`.`;
		const comment = await this.github.addComment(
			issue,
			withMarker(
				{ kind: "approval", approvalId, tool, state: "pending" },
				body,
			),
		);
		this.approvals.set(approvalId, {
			issue,
			commentId: comment.id,
			tool,
			body,
		});
		await this.notify(
			issue,
			this.state.chats[issue]?.title,
			`Approval needed: ${tool} ${summarizeToolInput(payload.inputJson)}`,
		);
	}

	private async settleApproval(
		approvalId: string,
		state: "approved" | "denied" | "expired",
	): Promise<void> {
		const pending = this.approvals.get(approvalId);
		if (!pending) return;
		this.approvals.delete(approvalId);
		await this.github
			.editComment(
				pending.commentId,
				withMarker(
					{ kind: "approval", approvalId, tool: pending.tool, state },
					pending.body,
				),
			)
			.catch(() => undefined);
	}

	private expireApprovals(issue: number): void {
		for (const [approvalId, pending] of this.approvals) {
			if (pending.issue === issue)
				void this.settleApproval(approvalId, "expired");
		}
	}

	private async release(issue: number): Promise<void> {
		const chat = this.state.chats[issue];
		const sessionId = chat?.sessionId;
		if (!sessionId) return;
		// A terminal chat the phone only watched stays the terminal's.
		if (chat.mirrored && !chat.applied) return;
		if (this.active.has(sessionId)) await this.hub.abort(sessionId);
		await this.hub.release(sessionId);
	}

	private startCommand(
		issue: number,
		command: NonNullable<ReturnType<typeof parseCommand>>,
	): void {
		void this.runCommand(issue, command).catch((error) =>
			console.warn(
				`issue #${issue}: ${command.name} failed:`,
				(error as Error).message,
			),
		);
	}

	/** `cline --runbatch ...` from the phone: start it on this machine and say how it went. */
	private async runClineLine(issue: number, text: string): Promise<void> {
		const chat = this.state.chats[issue];
		let cwd = this.config.cwd;
		try {
			cwd = this.hub.resolve(chat?.options).cwd;
		} catch {
			// The chat's folder is gone: relative paths are read from the default one.
		}
		let result: RemoteCommandResult;
		try {
			result = await this.runCli(text, cwd);
		} catch (error) {
			result = { ok: false, message: (error as Error).message };
		}
		const body = result.ok
			? result.message
			: `**Not started.** ${result.message}`;
		await this.github.addComment(issue, withMarker({ kind: "notice" }, body));
		await this.notify(
			issue,
			chat?.title,
			result.ok
				? "Runbatch started."
				: `Runbatch not started: ${result.message}`,
		);
	}

	private async runCommand(
		issue: number,
		command: NonNullable<ReturnType<typeof parseCommand>>,
	): Promise<void> {
		if (command.name === "cline") {
			await this.runClineLine(issue, command.text);
			return;
		}
		if (command.name === "stop") {
			const sessionId = this.state.chats[issue]?.sessionId;
			if (sessionId && this.active.has(sessionId))
				await this.hub.abort(sessionId);
			return;
		}
		const approved = command.name === "approve";
		if (!this.approvals.has(command.approvalId)) return;
		await this.hub.respondApproval(
			command.approvalId,
			approved,
			command.reason ??
				(approved ? "Approved on the phone." : "Denied on the phone."),
		);
		await this.settleApproval(
			command.approvalId,
			approved ? "approved" : "denied",
		);
	}
}

/** All but a reply at the very end, which may still be growing. */
function settled(entries: MirrorEntry[]): MirrorEntry[] {
	return entries.at(-1)?.role === "assistant" ? entries.slice(0, -1) : entries;
}

function clip(text: string): string {
	return text.length > MAX_COMMENT_CHARS
		? `${text.slice(0, MAX_COMMENT_CHARS)}\n\n_…cut; the rest is in the minh window._`
		: text;
}
