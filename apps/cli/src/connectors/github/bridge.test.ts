import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Bridge, stableSince } from "./bridge";
import type { BridgeConfig } from "./config";
import { createFakeGitHub } from "./fake-github";
import { GitHub } from "./github";
import type { BridgeHub, HubEvent, TurnResult } from "./hub";
import {
	type ChatOptions,
	parseCommand,
	readMarker,
	readOptions,
	withMarker,
	withOptions,
} from "./protocol";
import { Push } from "./push";

/** Stands in for the minh hub: replies by echoing, and can be told to stream or ask. */
class FakeHub {
	listeners = new Set<(event: HubEvent) => void>();
	sessions = new Map<string, string[]>();
	approvals = new Map<string, (approved: boolean) => void>();
	aborts = new Map<string, () => void>();
	script?: (sessionId: string, prompt: string) => Promise<TurnResult>;
	hubUrl = "fake";
	async connect() {}
	close() {}
	onEvent(listener: (event: HubEvent) => void) {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	emit(sessionId: string, eventType: string, payload: Record<string, unknown>) {
		for (const listener of this.listeners)
			listener({ sessionId, eventType, payload });
	}
	started: Array<{ id: string; options?: ChatOptions; from?: string }> = [];
	modes: string[] = [];
	resolve(options: ChatOptions = {}) {
		return {
			provider: options.provider ?? "gemini-web",
			model: options.model ?? "gemini-pro",
			mode: options.mode ?? "act",
			autoApprove: options.autoApprove ?? true,
			cwd: options.cwd ?? "/work",
		};
	}
	async catalog() {
		return {
			defaults: this.resolve(),
			folders: ["/work"],
			providers: [{ id: "gemini-web", name: "Gemini", models: [] }],
		};
	}
	async startSession(
		_title: string,
		_issue: number,
		options?: ChatOptions,
		from?: string,
	) {
		const id = `s${this.sessions.size + 1}`;
		this.sessions.set(id, from ? [...this.sessions.get(from)!] : []);
		this.started.push({ id, options, from });
		return id;
	}
	async ensureLive(id: string) {
		return this.sessions.has(id);
	}
	async send(
		sessionId: string,
		prompt: string,
		mode = "act",
	): Promise<TurnResult> {
		this.modes.push(mode);
		this.sessions.get(sessionId)!.push(prompt);
		if (this.script) return this.script(sessionId, prompt);
		this.emit(sessionId, "runtime.chat.text_delta", {
			text: `echo: ${prompt}`,
		});
		return { text: `echo: ${prompt}`, finishReason: "completed" };
	}
	released: string[] = [];
	async release(sessionId: string) {
		this.released.push(sessionId);
	}
	async abort(sessionId: string) {
		this.aborts.get(sessionId)?.();
	}
	async respondApproval(id: string, approved: boolean) {
		this.approvals.get(id)?.(approved);
	}
}

let home: string;
let fake: Awaited<ReturnType<typeof createFakeGitHub>>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let hub: FakeHub;
let bridge: Bridge;
let you: GitHub;

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "minh-mobile-"));
	process.env.MINH_MOBILE_HOME = home;
	fake = await createFakeGitHub({ port: 0 });
	hub = new FakeHub();
	const config: BridgeConfig = {
		repo: fake.repo,
		token: "bot",
		allowedUsers: ["you"],
		cwd: home,
		autoApproveTools: true,
		pollSeconds: 3,
		apiBase: fake.url,
	};
	const github = new GitHub("bot", fake.repo, fake.url);
	bridge = new Bridge(config, {
		github,
		hub: hub as unknown as BridgeHub,
		push: new Push(github, undefined),
		sessionsDir: join(home, "sessions"),
	});
	you = new GitHub("you", fake.repo, fake.url);
});

afterEach(async () => {
	await fake.close();
	rmSync(home, { recursive: true, force: true });
});

const bodies = () =>
	fake.comments.map((c) => ({
		by: c.user.login,
		marker: readMarker(c.body),
		body: c.body,
	}));

async function poll() {
	await bridge.tick();
	await bridge.idle();
}

describe("bridge", () => {
	test("a new issue starts a session and gets a reply", async () => {
		await bridge.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "hello",
			body: "hello there",
		});
		await poll();
		const replies = bodies();
		expect(replies).toHaveLength(1);
		expect(replies[0].by).toBe("bot");
		expect(replies[0].marker).toEqual({ kind: "reply", state: "done" });
		expect(replies[0].body).toContain("echo: hello there");
	});

	test("follow-up comments go to the same session, in order", async () => {
		await bridge.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: "one",
		});
		await poll();
		await you.addComment(1, "two");
		await you.addComment(1, "three");
		await poll();
		expect(hub.sessions.get("s1")).toEqual(["one", "two", "three"]);
		expect(hub.sessions.size).toBe(1);
	});

	test("ignores strangers and its own comments", async () => {
		await bridge.start();
		const stranger = new GitHub("stranger", fake.repo, fake.url);
		await stranger.write("POST", `/repos/${fake.repo}/issues`, {
			title: "x",
			body: "let me in",
		});
		await poll();
		await stranger.addComment(1, "please");
		await poll();
		expect(hub.sessions.size).toBe(0);
		expect(fake.comments.filter((c) => c.user.login === "bot")).toHaveLength(0);
	});

	test("streams text into the reply, then marks it done", async () => {
		await bridge.start();
		let release!: () => void;
		hub.script = async (sessionId) => {
			hub.emit(sessionId, "runtime.chat.text_delta", { text: "Looking" });
			hub.emit(sessionId, "runtime.chat.tool_call_start", {
				toolCallId: "t1",
				toolName: "read_files",
				input: { path: "a.ts" },
			});
			hub.emit(sessionId, "runtime.chat.tool_call_start", {
				toolName: "read_files",
			}); // the duplicate without an id
			hub.emit(sessionId, "runtime.chat.iteration_start", {});
			hub.emit(sessionId, "runtime.chat.text_delta", { text: "Done." });
			await new Promise<void>((resolve) => (release = resolve));
			return { text: "Done.", finishReason: "completed" };
		};
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: "go",
		});
		await bridge.tick();
		await sleep(50);
		expect(readMarker(fake.comments[0].body)).toEqual({
			kind: "reply",
			state: "working",
		});
		release();
		await bridge.idle();
		const body = fake.comments[0].body;
		expect(readMarker(body)).toEqual({ kind: "reply", state: "done" });
		expect(body).toContain("Looking\n\nDone.");
		expect(body).toContain("1 step");
		expect(body).toContain("`read_files` a.ts");
	});

	test("/stop aborts the running turn", async () => {
		await bridge.start();
		hub.script = (sessionId) =>
			new Promise((resolve) =>
				hub.aborts.set(sessionId, () =>
					resolve({ text: "", finishReason: "aborted" }),
				),
			);
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: "long job",
		});
		await bridge.tick();
		await sleep(50);
		await you.addComment(1, "/stop");
		await poll();
		const reply = fake.comments.find((c) => c.user.login === "bot")!;
		expect(readMarker(reply.body)).toEqual({ kind: "reply", state: "stopped" });
	});

	test("approval: asks in a comment, /approve answers the hub", async () => {
		await bridge.start();
		let answer: boolean | undefined;
		hub.script = (sessionId) =>
			new Promise((resolve) => {
				hub.approvals.set("ap1", (approved) => {
					answer = approved;
					resolve({ text: "ran it", finishReason: "completed" });
				});
				hub.emit(sessionId, "approval.requested", {
					approvalId: "ap1",
					toolName: "run_commands",
					inputJson: JSON.stringify({ command: "rm -rf build" }),
				});
			});
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: "clean",
		});
		await bridge.tick();
		await sleep(100);
		const ask = fake.comments.find(
			(c) => readMarker(c.body)?.kind === "approval",
		)!;
		expect(readMarker(ask.body)).toMatchObject({
			approvalId: "ap1",
			state: "pending",
			tool: "run_commands",
		});
		expect(ask.body).toContain("rm -rf build");
		await you.addComment(1, "/approve ap1");
		await poll();
		expect(answer).toBe(true);
		expect(
			readMarker(fake.comments.find((c) => c.id === ask.id)!.body),
		).toMatchObject({ state: "approved" });
	});

	test("publishes the model list for the phone", async () => {
		await bridge.start();
		const file = fake.files.get(".minh/options.json");
		const catalog = JSON.parse(
			Buffer.from(file!.content, "base64").toString("utf-8"),
		);
		expect(catalog.defaults).toMatchObject({
			provider: "gemini-web",
			model: "gemini-pro",
		});
		expect(catalog.providers[0].id).toBe("gemini-web");
	});

	test("chat options: picked at the start, switched mid-chat", async () => {
		await bridge.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: withOptions(
				{ provider: "deepseek-web", model: "v3", mode: "plan" },
				"one",
			),
		});
		await poll();
		expect(hub.started[0].options).toEqual({
			provider: "deepseek-web",
			model: "v3",
			mode: "plan",
		});
		expect(hub.sessions.get("s1")).toEqual(["one"]);
		expect(hub.modes).toEqual(["plan"]);

		// Mode alone: same session.
		await you.addComment(1, withOptions({ mode: "act" }, "Mode: act"));
		await you.addComment(1, "two");
		await poll();
		expect(hub.sessions.size).toBe(1);
		expect(hub.modes).toEqual(["plan", "act"]);

		// A new model: a new session that carries the conversation over.
		await you.addComment(
			1,
			withOptions({ provider: "gemini-web", model: "flash" }, "Model: flash"),
		);
		await you.addComment(1, "three");
		await poll();
		expect(hub.started[1]).toMatchObject({
			id: "s2",
			from: "s1",
			options: { provider: "gemini-web", model: "flash", mode: "act" },
		});
		expect(hub.sessions.get("s2")).toEqual(["one", "two", "three"]);
		// Options comments are not messages and get no reply.
		expect(fake.comments.filter((c) => c.user.login === "bot")).toHaveLength(3);
	});

	test("archiving a chat lets its session go; restoring brings it back", async () => {
		await bridge.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: "one",
		});
		await poll();
		await you.write("PATCH", `/repos/${fake.repo}/issues/1`, {
			state: "closed",
		});
		await poll();
		await poll();
		expect(hub.released).toEqual(["s1"]);
		await you.write("PATCH", `/repos/${fake.repo}/issues/1`, { state: "open" });
		await you.addComment(1, "two");
		await poll();
		expect(hub.sessions.get("s1")).toEqual(["one", "two"]);
		expect(hub.sessions.size).toBe(1);
	});

	test("restarts pick up where they left off without replaying", async () => {
		await bridge.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "a",
			body: "one",
		});
		await poll();
		const github = new GitHub("bot", fake.repo, fake.url);
		const again = new Bridge(
			{
				repo: fake.repo,
				token: "bot",
				allowedUsers: ["you"],
				cwd: home,
				autoApproveTools: true,
				pollSeconds: 3,
				apiBase: fake.url,
			},
			{
				github,
				hub: hub as unknown as BridgeHub,
				push: new Push(github, undefined),
			},
		);
		await again.start();
		await again.tick();
		await again.idle();
		expect(hub.sessions.get("s1")).toEqual(["one"]);
		await you.addComment(1, "two");
		await again.tick();
		await again.idle();
		expect(hub.sessions.get("s1")).toEqual(["one", "two"]);
	});
});

describe("cline commands from the phone", () => {
	function bridgeWith(runs: Array<{ text: string; cwd: string }>, ok = true) {
		const github = new GitHub("bot", fake.repo, fake.url);
		return new Bridge(
			{
				repo: fake.repo,
				token: "bot",
				allowedUsers: ["you"],
				cwd: home,
				autoApproveTools: true,
				pollSeconds: 3,
				apiBase: fake.url,
			},
			{
				github,
				hub: hub as unknown as BridgeHub,
				push: new Push(github, undefined),
				sessionsDir: join(home, "sessions"),
				runCli: (text, cwd) => {
					runs.push({ text, cwd });
					return ok
						? {
								ok: true,
								message: "Runbatch started in a new terminal on the PC.",
							}
						: { ok: false, message: "Batch folder not found: D:\\x" };
				},
			},
		);
	}

	test("a cline --runbatch comment runs on the server, not in the model", async () => {
		const runs: Array<{ text: string; cwd: string }> = [];
		const b = bridgeWith(runs);
		await b.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "batches",
			body: "hi",
		});
		await b.tick();
		await b.idle();
		await you.addComment(1, 'cline --runbatch "D:\\b" --batch-prompt p.txt');
		await b.tick();
		await sleep(50);
		expect(runs).toEqual([
			{ text: 'cline --runbatch "D:\\b" --batch-prompt p.txt', cwd: "/work" },
		]);
		expect(hub.sessions.get("s1")).toEqual(["hi"]);
		const notice = bodies().at(-1);
		expect(notice?.marker).toEqual({ kind: "notice" });
		expect(notice?.body).toContain("Runbatch started");
	});

	test("a new chat that is a cline command reports why it did not start", async () => {
		const runs: Array<{ text: string; cwd: string }> = [];
		const b = bridgeWith(runs, false);
		await b.start();
		await you.write("POST", `/repos/${fake.repo}/issues`, {
			title: "run",
			body: "Cline \u2014runbatch D:\\x \u2014batch-prompt p.txt",
		});
		await b.tick();
		await sleep(50);
		expect(runs).toHaveLength(1);
		expect(hub.sessions.size).toBe(0);
		expect(bodies().at(-1)?.body).toContain("Not started.");
	});

	test("a prompt that only starts with the word cline still goes to the model", () => {
		expect(parseCommand("cline is great, explain batches")).toBeUndefined();
		expect(parseCommand("cline --runbatch x")).toEqual({
			name: "cline",
			text: "cline --runbatch x",
		});
	});
});

describe("protocol", () => {
	test("markers round-trip and commands parse", () => {
		const body = withMarker({ kind: "reply", state: "done" }, "hi");
		expect(readMarker(body)).toEqual({ kind: "reply", state: "done" });
		expect(readMarker("hi")).toBeUndefined();
		expect(parseCommand("/stop")).toEqual({ name: "stop" });
		expect(parseCommand("/approve ap_1")).toEqual({
			name: "approve",
			approvalId: "ap_1",
			reason: undefined,
		});
		expect(parseCommand("/deny ap_1 too risky")).toEqual({
			name: "deny",
			approvalId: "ap_1",
			reason: "too risky",
		});
		expect(parseCommand("please /stop")).toBeUndefined();
	});

	test("options lines parse and drop junk", () => {
		expect(
			readOptions(
				withOptions({ provider: "x", model: "y", autoApprove: false }, "hi"),
			),
		).toEqual({
			provider: "x",
			model: "y",
			autoApprove: false,
		});
		expect(
			readOptions('<!-- minh-options {"mode":"fly","model":" "} -->\nhi'),
		).toEqual({});
		expect(readOptions("hi")).toBeUndefined();
	});

	test("since stays put for ten minutes", () => {
		const t = Date.parse("2026-11-07T10:13:00Z");
		expect(stableSince(t)).toBe("2026-11-07T10:10:00.000Z");
		expect(stableSince(t + 60_000)).toBe("2026-11-07T10:10:00.000Z");
		expect(stableSince(t - 4 * 60_000)).toBe("2026-11-07T10:00:00.000Z");
	});
});

type RawMessage = { id: string; role: string; content: unknown[] };

const typed = (id: string, text: string): RawMessage => ({
	id,
	role: "user",
	content: [
		{ type: "text", text: `<user_input mode="act">${text}</user_input>` },
	],
});
const said = (id: string, text: string, tool?: string): RawMessage => ({
	id,
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "hmm" },
		{ type: "text", text },
		...(tool
			? [{ type: "tool_use", name: tool, input: { path: "a.ts" } }]
			: []),
	],
});
const result = (id: string): RawMessage => ({
	id,
	role: "user",
	content: [{ type: "tool_result", content: "ok" }],
});

/** A chat as a minh window leaves it on disk, last written `ageMs` ago. */
function terminalChat(
	id: string,
	messages: RawMessage[],
	extra: Record<string, unknown> = {},
	ageMs = 60_000,
) {
	const dir = join(home, "sessions", id);
	mkdirSync(dir, { recursive: true });
	const messagesPath = join(dir, `${id}.messages.json`);
	writeFileSync(
		join(dir, `${id}.json`),
		JSON.stringify({
			session_id: id,
			source: "cli",
			interactive: true,
			provider: "p",
			model: "m",
			workspace_root: "/work/app",
			metadata: { title: `chat ${id}` },
			messages_path: messagesPath,
			...extra,
		}),
	);
	writeFileSync(messagesPath, JSON.stringify({ version: 1, messages }));
	const when = new Date(Date.now() - ageMs);
	utimesSync(messagesPath, when, when);
}

describe("terminal chats on the phone", () => {
	test("a terminal chat becomes an issue with its messages", async () => {
		terminalChat("t1", [
			typed("u1", "fix the bug"),
			said("a1", "Looking.", "read_files"),
			result("r1"),
			said("a2", "Fixed."),
			typed("u2", "thanks"),
			said("a3", "Welcome."),
		]);
		await bridge.start();
		await bridge.syncMirrors();
		expect(fake.issues).toHaveLength(1);
		expect(fake.issues[0].title).toBe("chat t1");
		expect(readOptions(fake.issues[0].body)).toEqual({
			provider: "p",
			model: "m",
			cwd: "/work/app",
		});
		const posted = bodies();
		expect(posted.map((c) => c.marker?.kind)).toEqual([
			"reply",
			"user",
			"reply",
		]);
		expect(posted[0].body).toContain("Looking.");
		expect(posted[0].body).toContain("Fixed.");
		expect(posted[0].body).toContain("`read_files` a.ts");
		expect(posted[0].body).not.toContain("hmm");
		expect(posted[1].body).toContain("thanks");

		// Copied comments never run as phone messages.
		await poll();
		expect(hub.sessions.size).toBe(0);

		// Only what is new goes over next time.
		terminalChat("t1", [
			typed("u1", "fix the bug"),
			said("a1", "Looking.", "read_files"),
			result("r1"),
			said("a2", "Fixed."),
			typed("u2", "thanks"),
			said("a3", "Welcome."),
			typed("u3", "one more"),
		]);
		await bridge.syncMirrors();
		expect(bodies()).toHaveLength(4);
		expect(bodies()[3].body).toContain("one more");
	});

	test("waits for a reply still being written", async () => {
		terminalChat("t1", [typed("u1", "hi"), said("a1", "Hel")], {}, 1_000);
		await bridge.start();
		await bridge.syncMirrors();
		expect(fake.issues).toHaveLength(1);
		expect(bodies()).toHaveLength(0);
		terminalChat("t1", [typed("u1", "hi"), said("a1", "Hello there.")]);
		await bridge.syncMirrors();
		expect(bodies().map((c) => c.body)).toEqual([
			withMarker({ kind: "reply", state: "done" }, "Hello there."),
		]);
	});

	test("leaves out phone chats, sub-agents and one-shot runs", async () => {
		terminalChat("g", [typed("u", "a")], { source: "github" });
		terminalChat("sub", [typed("u", "a")], {
			metadata: { parentSessionId: "x" },
		});
		terminalChat("run", [typed("u", "a")], { interactive: false });
		terminalChat("old", [typed("u", "a")], {}, 30 * 86_400_000);
		await bridge.start();
		await bridge.syncMirrors();
		expect(fake.issues).toHaveLength(0);
	});

	test("a message from the phone continues the terminal session", async () => {
		terminalChat("t1", [typed("u1", "hi"), said("a1", "Hello.")]);
		await bridge.start();
		await bridge.syncMirrors();
		hub.sessions.set("t1", ["hi"]);
		await you.addComment(1, "and now?");
		await poll();
		expect(hub.sessions.get("t1")).toEqual(["hi", "and now?"]);
		expect(hub.started).toHaveLength(0);
		const before = bodies().length;
		// The turn lands in the transcript too; it is not copied a second time.
		terminalChat("t1", [
			typed("u1", "hi"),
			said("a1", "Hello."),
			typed("u2", "and now?"),
			said("a2", "echo: and now?"),
		]);
		await bridge.syncMirrors();
		expect(bodies()).toHaveLength(before);
	});

	test("archiving a copied chat leaves the terminal session running", async () => {
		terminalChat("t1", [typed("u1", "hi"), said("a1", "Hello.")]);
		await bridge.start();
		await bridge.syncMirrors();
		await you.write("PATCH", `/repos/${fake.repo}/issues/1`, {
			state: "closed",
		});
		await poll();
		expect(hub.released).toEqual([]);
	});
});
