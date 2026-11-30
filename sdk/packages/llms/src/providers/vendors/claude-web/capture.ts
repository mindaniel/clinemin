import type { LanguageModelV2FinishReason } from "@ai-sdk/provider";
import type { BasicLogger } from "@cline/shared";
import { isRateLimitText } from "../deepseek-web-v2";
import { abortableSleep } from "../tool-pipeline/abort";
import { requestBrowserRestart } from "../tool-pipeline/browser-idle";
import type { CdpClient } from "./browser";
import { requestClaudeThrottleRecoveryReload } from "./browser";
import type { ClaudeWebV2RuntimeConfig } from "./config";
import { CLAUDE_API_ENDPOINT, CLAUDE_COMPLETION_PATH } from "./config";
import { buildSendScript } from "./send-script";
import { consumeClaudeSse } from "./sse";

/** How often the watchdog looks at the page while waiting for a reply. */
const PAGE_POLL_MS = 2000;
/**
 * How long the page must show a finished reply, with no captured body, before
 * the watchdog stops trusting the network capture and rescues the reply.
 */
const SETTLED_GRACE_MS = 8000;
/** Consecutive unreadable page polls before the watchdog gives up on the tab. */
const MAX_UNREADABLE_POLLS = 30;

/**
 * Reads Claude's newest assistant message. claude.ai marks each reply with
 * `data-is-streaming`, which flips to "false" once the answer is complete.
 */
const PAGE_REPLY_STATE_EXPRESSION = `(() => {
	const nodes = document.querySelectorAll('[data-is-streaming]');
	const last = nodes[nodes.length - 1];
	return JSON.stringify({
		count: nodes.length,
		streaming: last ? last.getAttribute('data-is-streaming') === 'true' : false,
		text: last ? (last.innerText || '') : '',
	});
})()`;

/**
 * Fetches the newest assistant message as raw markdown from claude.ai's own
 * conversation API, using the page's logged-in session.
 *
 * This is the rescue path, and it must NOT use the rendered DOM: `innerText`
 * folds single newlines into one paragraph, so a `<manager>` block came back
 * as `<manager> TO: deepseek TOOLS: ...` on one line and never parsed. It
 * also carried the thinking summary. The API returns the text as written.
 */
const FETCH_LATEST_REPLY_EXPRESSION = `(async () => {
	try {
		const conv = (location.pathname.match(/\\/chat\\/([0-9a-f-]{36})/i) || [])[1];
		if (!conv) return JSON.stringify({ error: 'no conversation id in page URL' });
		let org = (document.cookie.match(/(?:^|;\\s*)lastActiveOrg=([^;]+)/) || [])[1];
		if (!org) {
			const orgs = await fetch('/api/organizations', { credentials: 'include' });
			if (orgs.ok) org = ((await orgs.json())[0] || {}).uuid;
		}
		if (!org) return JSON.stringify({ error: 'no organization id' });
		const res = await fetch('/api/organizations/' + org + '/chat_conversations/' + conv +
			'?tree=True&rendering_mode=messages&render_all_tools=true', { credentials: 'include' });
		if (!res.ok) return JSON.stringify({ error: 'conversation fetch HTTP ' + res.status });
		const data = await res.json();
		const messages = data.chat_messages || [];
		let msg = messages.find((m) => m.uuid === data.current_leaf_message_uuid);
		if (!msg || msg.sender !== 'assistant') {
			const assistants = messages.filter((m) => m.sender === 'assistant');
			msg = assistants[assistants.length - 1];
		}
		if (!msg) return JSON.stringify({ error: 'no assistant message' });
		const blocks = Array.isArray(msg.content) ? msg.content : [];
		const text = blocks.length
			? blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('')
			: (msg.text || '');
		return JSON.stringify({ text });
	} catch (err) {
		return JSON.stringify({ error: String(err) });
	}
})()`;

/**
 * Keep a copy of the completion stream inside the page.
 *
 * `Network.getResponseBody` has stopped working for claude.ai's completion
 * stream: every turn since mid-September fell through to the conversation-API
 * rescue, which returns the reply text and nothing else. The SSE's
 * `message_limit` event -- the only place the session percentage comes from --
 * was lost with it, so the status bar showed "(0/1M)" instead of "x/100%".
 *
 * So wrap `fetch` and clone each completion response as the page reads it. The
 * page's own copy is untouched; this one is read back once the reply settles.
 * Installed before every send, because a reload (throttle recovery, a fresh
 * chat) drops it, and the slot is cleared so a stale body is never reused.
 */
const INSTALL_COMPLETION_TEE_EXPRESSION = `(() => {
	window.__clineClaudeCompletion = '';
	if (window.__clineClaudeTeeInstalled) return true;
	window.__clineClaudeTeeInstalled = true;
	const original = window.fetch;
	window.fetch = function (...args) {
		const pending = original.apply(this, args);
		try {
			const input = args[0];
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes('${CLAUDE_API_ENDPOINT}') && url.includes('${CLAUDE_COMPLETION_PATH}')) {
				pending.then((res) => {
					if (!res.ok) return;
					res.clone().text().then((text) => {
						window.__clineClaudeCompletion = text;
					}).catch(() => {});
				}).catch(() => {});
			}
		} catch {}
		return pending;
	};
	return true;
})()`;

const READ_COMPLETION_TEE_EXPRESSION = `window.__clineClaudeCompletion || ''`;

async function installCompletionTee(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<void> {
	try {
		await cdp.send(
			"Runtime.evaluate",
			{ expression: INSTALL_COMPLETION_TEE_EXPRESSION, returnByValue: true },
			cdpSessionId,
		);
	} catch {
		// Not fatal: the network capture and the conversation API still work.
	}
}

async function readCompletionTee(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<string> {
	try {
		const result = await cdp.send(
			"Runtime.evaluate",
			{ expression: READ_COMPLETION_TEE_EXPRESSION, returnByValue: true },
			cdpSessionId,
		);
		const value = result?.result?.value;
		return typeof value === "string" ? value : "";
	} catch {
		return "";
	}
}

async function fetchLatestReplyMarkdown(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<{ text?: string; error?: string }> {
	try {
		const result = await cdp.send(
			"Runtime.evaluate",
			{
				expression: FETCH_LATEST_REPLY_EXPRESSION,
				returnByValue: true,
				awaitPromise: true,
			},
			cdpSessionId,
		);
		const raw = result?.result?.value;
		if (typeof raw !== "string") return { error: "no result from page" };
		return JSON.parse(raw) as { text?: string; error?: string };
	} catch (err) {
		return { error: String(err) };
	}
}

/**
 * The session percentage from claude.ai's own usage endpoint (the numbers on
 * its Settings > Usage page), read with the page's logged-in session.
 *
 * The completion stream carries a `message_limit` event only on some replies:
 * in a long run of short turns (`/runbatch`) none of them had one, so the
 * status bar sat at "(0/1M)". Asking the endpoint after such a reply keeps the
 * percentage current. Returns undefined when it cannot be read.
 */
const FETCH_USAGE_EXPRESSION = `(async () => {
	try {
		let org = (document.cookie.match(/(?:^|;\\s*)lastActiveOrg=([^;]+)/) || [])[1];
		if (!org) {
			const orgs = await fetch('/api/organizations', { credentials: 'include' });
			if (orgs.ok) org = ((await orgs.json())[0] || {}).uuid;
		}
		if (!org) return '';
		const res = await fetch('/api/organizations/' + org + '/usage', { credentials: 'include' });
		if (!res.ok) return '';
		return JSON.stringify(await res.json());
	} catch {
		return '';
	}
})()`;

/** Claude's usage: the five-hour window, plus the seven-day one when known. */
export interface ClaudeSessionStatus {
	percent: number;
	resetsAt?: string;
	weekPercent?: number;
	weekResetsAt?: string;
}

/** A 0-100 utilisation (or a 0-1 fraction), rounded to one decimal. */
function usagePercent(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	// The endpoint reports 0-100; a 0-1 fraction is scaled like the SSE's.
	const percent = value <= 1 && value > 0 ? value * 100 : value;
	return Math.round(Math.max(0, Math.min(percent, 100)) * 10) / 10;
}

/**
 * `{ five_hour: { utilization, resets_at }, seven_day: {...} }` -> percent and
 * reset time of each window.
 */
export function parseClaudeUsage(raw: string): ClaudeSessionStatus | undefined {
	try {
		type Window = { utilization?: unknown; resets_at?: unknown } | null;
		const data = JSON.parse(raw) as { five_hour?: Window; seven_day?: Window };
		const window = data?.five_hour;
		const percent = usagePercent(window?.utilization);
		if (percent === undefined) return undefined;
		const week = data?.seven_day;
		const weekPercent = usagePercent(week?.utilization);
		return {
			percent,
			...(typeof window?.resets_at === "string"
				? { resetsAt: window.resets_at }
				: {}),
			...(weekPercent !== undefined ? { weekPercent } : {}),
			...(weekPercent !== undefined && typeof week?.resets_at === "string"
				? { weekResetsAt: week.resets_at }
				: {}),
		};
	} catch {
		return undefined;
	}
}

/**
 * The lines of the page that carry a limit banner. A free account's usage
 * endpoint has no meter (every window null), but the page still warns:
 * "Over 90% of your 5-hour limit used · Resets at 3:10 AM".
 */
const READ_LIMIT_BANNER_EXPRESSION = `(() => {
	try {
		return document.body.innerText
			.split(String.fromCharCode(10))
			.filter((l) => /5-hour (message )?limit|out of (free )?messages|usage limit|hit your/i.test(l))
			.slice(0, 5)
			.join(String.fromCharCode(10));
	} catch {
		return '';
	}
})()`;

/**
 * The page's own record of the last `message_limit` it saw, kept in
 * localStorage under an obfuscated `claudeai.*` key (seen as
 * `claudeai.ochre_heron_tide.<org>`): `{ resetsAt: epoch s, utilization: 0-1,
 * observedAt }`. A free account has nothing else: its usage endpoint is all
 * null and the banner only shows near the limit. Matched by shape, not name.
 */
const READ_STORED_LIMIT_EXPRESSION = `(() => {
	try {
		let best = null;
		for (const k of Object.keys(localStorage)) {
			if (!k.startsWith('claudeai.')) continue;
			let v;
			try { v = JSON.parse(localStorage.getItem(k) || ''); } catch { continue; }
			if (!v || typeof v.utilization !== 'number' || typeof v.resetsAt !== 'number') continue;
			if (!best || (v.observedAt || 0) > (best.observedAt || 0)) best = v;
		}
		return best ? JSON.stringify(best) : '';
	} catch {
		return '';
	}
})()`;

/** The stored record -> percent and reset; undefined once its window reset. */
export function parseStoredClaudeLimit(
	raw: string,
	now = Date.now(),
): ClaudeSessionStatus | undefined {
	try {
		const v = JSON.parse(raw) as { utilization?: unknown; resetsAt?: unknown };
		const percent = usagePercent(v.utilization);
		if (percent === undefined || typeof v.resetsAt !== "number")
			return undefined;
		const resetMs = v.resetsAt * 1000;
		if (!Number.isFinite(resetMs) || resetMs <= now) return undefined;
		return { percent, resetsAt: new Date(resetMs).toISOString() };
	} catch {
		return undefined;
	}
}

/** How long a turn waits before a limit banner counts as its answer. */
const SPENT_NOTICE_AFTER_MS = 15_000;

/**
 * The line of a limit banner that says the account is spent ("You hit your
 * 5-hour message limit. It resets at 3:10 AM", "You are out of free messages
 * until ..."), or undefined. A warning ("Over 90% ...") is not one.
 */
export function spentLimitNotice(banner: string): string | undefined {
	const lines = banner.split(/\r?\n/).map((l) => l.trim());
	return (
		lines.find((l) => /\bhit your [\w .-]{0,40}limit/i.test(l)) ??
		lines.find((l) => /out of (?:free )?messages/i.test(l))
	);
}

async function readLimitBannerText(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<string> {
	try {
		const result = await cdp.send(
			"Runtime.evaluate",
			{ expression: READ_LIMIT_BANNER_EXPRESSION, returnByValue: true },
			cdpSessionId,
		);
		const raw = result?.result?.value;
		return typeof raw === "string" ? raw : "";
	} catch {
		return "";
	}
}

/** Next time the clock reads `h:mm am/pm` after `now`, as ISO. */
function nextClockTime(clock: string, now: number): string | undefined {
	const m = /(\d{1,2}):(\d{2})\s*([AP]M)?/i.exec(clock);
	if (!m) return undefined;
	let hour = Number(m[1]) % 12;
	if (!m[3]) hour = Number(m[1]);
	else if (m[3].toUpperCase() === "PM") hour += 12;
	if (hour > 23 || Number(m[2]) > 59) return undefined;
	const at = new Date(now);
	at.setHours(hour, Number(m[2]), 0, 0);
	if (at.getTime() <= now) at.setDate(at.getDate() + 1);
	return at.toISOString();
}

/**
 * Claude's limit banner -> percent and reset time. "Over 90% of your 5-hour
 * limit used · Resets at 3:10 AM" reads as 90%; a spent limit ("You are out
 * of free messages until 3:10 AM", "5-hour limit reached") as 100%.
 */
export function parseClaudeLimitBanner(
	text: string,
	now = Date.now(),
): ClaudeSessionStatus | undefined {
	const clock =
		/(?:resets?(?: at)?|until)\s+(?:[A-Z][a-z]{2,8},?\s+)?(\d{1,2}:\d{2}\s*[AP]M|\d{1,2}:\d{2})/i.exec(
			text,
		)?.[1];
	const resetsAt = clock ? nextClockTime(clock, now) : undefined;
	const used = /(\d{1,3})\s*%\s+of your 5-hour limit/i.exec(text);
	let percent: number | undefined;
	if (used) percent = Math.min(Number(used[1]), 100);
	else if (
		/out of (?:free )?messages|5-hour limit (?:reached|hit)|reached your (?:5-hour|usage) limit/i.test(
			text,
		)
	)
		percent = 100;
	if (percent === undefined) return undefined;
	return { percent, ...(resetsAt ? { resetsAt } : {}) };
}

export async function fetchClaudeSessionStatus(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<ClaudeSessionStatus | undefined> {
	const evaluate = async (expression: string): Promise<string> => {
		try {
			const result = await cdp.send(
				"Runtime.evaluate",
				{ expression, returnByValue: true, awaitPromise: true },
				cdpSessionId,
			);
			const raw = result?.result?.value;
			return typeof raw === "string" ? raw : "";
		} catch {
			return "";
		}
	};
	const raw = await evaluate(FETCH_USAGE_EXPRESSION);
	const fromEndpoint = raw ? parseClaudeUsage(raw) : undefined;
	if (fromEndpoint) return fromEndpoint;
	// No meter (a free account): the page's stored reading, then its banner.
	const stored = parseStoredClaudeLimit(
		await evaluate(READ_STORED_LIMIT_EXPRESSION),
	);
	if (stored) return stored;
	return parseClaudeLimitBanner(await evaluate(READ_LIMIT_BANNER_EXPRESSION));
}

export interface PageReplyState {
	count: number;
	streaming: boolean;
	text: string;
}

/**
 * Whether `state` is a finished reply that this turn produced.
 *
 * Node count alone is NOT a usable signal. claude.ai virtualises the
 * transcript: it keeps roughly the last three `[data-is-streaming]` nodes in
 * the DOM and drops the older ones as new replies arrive. Once a chat is long
 * enough for that window to be full, the count stops growing, so a
 * `count > baseline` gate is never satisfied again -- the watchdog stopped
 * rescuing replies in exactly the long manager-mode chats that need it, and
 * the turn hung for the whole `responseTimeoutMs` (20 minutes) with the answer
 * sitting finished on screen.
 *
 * So also accept a changed last-reply text. Only assistant messages carry the
 * attribute, so the text can only change once this turn's reply has rendered;
 * before that the last node is still the previous reply, matching the
 * baseline.
 */
export function isFinishedReply(
	state: PageReplyState | undefined,
	baseline: { count: number; text: string },
): boolean {
	if (!state || state.streaming) return false;
	const text = state.text.trim();
	if (!text) return false;
	return state.count > baseline.count || text !== baseline.text;
}

async function readPageReplyState(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<PageReplyState | undefined> {
	try {
		const result = await cdp.send(
			"Runtime.evaluate",
			{ expression: PAGE_REPLY_STATE_EXPRESSION, returnByValue: true },
			cdpSessionId,
		);
		const raw = result?.result?.value;
		if (typeof raw !== "string") return undefined;
		return JSON.parse(raw) as PageReplyState;
	} catch {
		return undefined;
	}
}

/**
 * Send a prompt to Claude and capture the response body via CDP Network domain.
 *
 * Drives the SAME tab/session `doGenerate` already attached to over CDP,
 * instead of launching a second, disconnected Playwright browser on the same
 * profile dir (the previous approach — that second browser competed for the
 * profile lock and its own "response" listener often never fired, which is
 * what surfaced as "Model returned empty response").
 *
 * Network.responseReceived/loadingFinished listeners are scoped to this
 * call's own cdpSessionId and unregistered in `finally`, so a listener left
 * over from an earlier turn never intercepts a later turn's response.
 */
export async function sendAndCapture(
	cdp: CdpClient,
	cdpSessionId: string,
	prompt: string,
	config: ClaudeWebV2RuntimeConfig,
	logger?: BasicLogger,
	sendOptions?: { think?: boolean },
	_isToolTurn = false,
	signal?: AbortSignal,
): Promise<{
	text: string;
	finishReason: LanguageModelV2FinishReason;
	usage: { inputTokens: number; outputTokens: number; totalTokens: number };
	rateLimited?: boolean;
	/** Raw JSON from a native `ask_user_input_v0` widget, when present. */
	askUserInput?: string;
	sessionStatus?: ClaudeSessionStatus;
	rawBody: string;
}> {
	const debugLog = (msg: string) => {
		if (config.debug) logger?.debug(`[claude-web] ${msg}`);
	};

	let completionRequestId: string | undefined;
	let capturedBody = "";
	let bodyResolve: (() => void) | undefined;
	const bodyCaptured = new Promise<void>((resolve) => {
		bodyResolve = resolve;
	});

	// Two ids, because not every `/chat_conversations/` response is the answer.
	//
	// Opening a brand-new chat mints the conversation as part of the first
	// send, so its create/fetch responses land inside this capture window and
	// hit the same prefix. Taking the first match read that JSON as though it
	// were the SSE stream: a body was captured, it parsed to no text at all,
	// and the turn surfaced as "Model returned empty response" — reliably, on
	// every first message of every new chat, while every later message in the
	// same chat worked.
	//
	// So prefer the completion stream, and fall back to a plain endpoint match
	// only if none was ever seen — that way a rename on Claude's side degrades
	// to the old behaviour instead of capturing nothing.
	const onResponseReceived = (event: unknown, eventSessionId?: string) => {
		if (eventSessionId !== cdpSessionId) return;
		const ev = event as {
			response?: { url?: string; status?: number; mimeType?: string };
			requestId?: string;
		};
		const url: string = ev.response?.url ?? "";
		if (!url.includes(CLAUDE_API_ENDPOINT)) return;
		if (ev.response?.status !== 200) return;
		// An SSE stream on a conversation URL is the answer even if Claude
		// renames the path (e.g. `/retry_completion`).
		if (
			url.includes(CLAUDE_COMPLETION_PATH) ||
			ev.response?.mimeType === "text/event-stream"
		) {
			completionRequestId = ev.requestId;
			debugLog(`completion response received (${url})`);
			return;
		}
		debugLog(`non-completion conversation response ignored for now (${url})`);
	};
	let bodyReadError: string | undefined;
	const readBody = async (requestId: string): Promise<boolean> => {
		try {
			const { body, base64Encoded } = await cdp.send(
				"Network.getResponseBody",
				{ requestId },
				cdpSessionId,
			);
			const text = base64Encoded
				? Buffer.from(body, "base64").toString("utf-8")
				: body;
			if (!text) return false;
			capturedBody = text;
			bodyResolve?.();
			return true;
		} catch (err) {
			bodyReadError = String(err);
			return false;
		}
	};
	const onLoadingFinished = async (event: unknown, eventSessionId?: string) => {
		if (eventSessionId !== cdpSessionId) return;
		const ev = event as { requestId?: string };
		if (!completionRequestId) return;
		if (ev.requestId !== completionRequestId) return;
		debugLog("completion body fully written — reading it");
		if (!(await readBody(ev.requestId))) {
			// Not fatal: the page watchdog below retries, then reads the page.
			logger?.error?.(
				`[claude-web] failed to read response body: ${bodyReadError ?? "empty body"}`,
			);
		}
	};

	cdp.on("Network.responseReceived", onResponseReceived);
	cdp.on("Network.loadingFinished", onLoadingFinished);

	// Enable Network domain once per session, not per turn.
	// This is done in the caller (model.ts) to avoid repeated enable/disable.

	// Snapshot the page before sending, so the watchdog can tell this turn's
	// reply apart from the previous one.
	const before = await readPageReplyState(cdp, cdpSessionId);
	const baseline = {
		count: before?.count ?? 0,
		text: (before?.text ?? "").trim(),
	};

	await installCompletionTee(cdp, cdpSessionId);

	// Build the send script and inject it.
	const script = buildSendScript(prompt, sendOptions);
	try {
		await cdp.send(
			"Runtime.evaluate",
			{ expression: script, returnByValue: true },
			cdpSessionId,
		);
	} catch (err) {
		logger?.error?.(`[claude-web] failed to inject send script: ${err}`);
		throw err;
	}

	// Wait for the body to be captured, with timeout.
	//
	// The network capture alone could hang a turn for the whole timeout: the
	// reply was plainly finished in the browser, but no matching
	// `loadingFinished` arrived or its body could not be read, and nothing
	// else was watching. The watchdog polls the page; once the new reply has
	// stopped streaming for SETTLED_GRACE_MS it retries the body read, and
	// failing that takes the reply text straight from the page.
	const timeoutMs = config.responseTimeoutMs || 1200000;
	let domReplyText: string | undefined;
	let rescueError: string | undefined;
	let watchdogDone = false;
	const waitStarted = Date.now();
	void (async () => {
		let settledSince: number | undefined;
		let unreadablePolls = 0;
		while (!watchdogDone && !capturedBody) {
			await new Promise((resolve) => setTimeout(resolve, PAGE_POLL_MS));
			if (watchdogDone || capturedBody || signal?.aborted) return;
			const state = await readPageReplyState(cdp, cdpSessionId);
			// A page we cannot read at all is not "still streaming" -- it is a
			// dead CDP session, and waiting on it burns the full timeout. Give
			// it a minute, then fail the turn so `/paste` can recover the reply.
			if (state === undefined) {
				unreadablePolls += 1;
				if (unreadablePolls >= MAX_UNREADABLE_POLLS) {
					rescueError = `the page stopped responding to CDP for ${
						(MAX_UNREADABLE_POLLS * PAGE_POLL_MS) / 1000
					}s`;
					logger?.log?.(`[claude-web] ${rescueError}`, { severity: "warn" });
					bodyResolve?.();
					return;
				}
				settledSince = undefined;
				continue;
			}
			unreadablePolls = 0;
			if (!isFinishedReply(state, baseline)) {
				settledSince = undefined;
				// A spent account: the page shows "You hit your 5-hour message
				// limit" and no reply ever comes. Hand that notice back as the
				// reply instead of waiting out the whole timeout.
				if (Date.now() - waitStarted >= SPENT_NOTICE_AFTER_MS) {
					const notice = spentLimitNotice(
						await readLimitBannerText(cdp, cdpSessionId),
					);
					if (notice && !capturedBody && !watchdogDone) {
						domReplyText = notice;
						logger?.log?.(`[claude-web] limit reached: ${notice}`, {
							severity: "warn",
						});
						bodyResolve?.();
						return;
					}
				}
				continue;
			}
			settledSince ??= Date.now();
			if (Date.now() - settledSince < SETTLED_GRACE_MS) continue;
			if (completionRequestId && (await readBody(completionRequestId))) {
				logger?.log?.(
					"[claude-web] reply finished without a completion event; read the body on retry",
				);
				return;
			}
			if (capturedBody || watchdogDone) return;
			const teed = await readCompletionTee(cdp, cdpSessionId);
			if (capturedBody || watchdogDone) return;
			if (teed.trim()) {
				capturedBody = teed;
				debugLog("read the completion stream from the page's own copy");
				bodyResolve?.();
				return;
			}
			const reason = completionRequestId
				? `completion seen, body read failed: ${bodyReadError ?? "empty"}`
				: "no completion response seen";
			const fetched = await fetchLatestReplyMarkdown(cdp, cdpSessionId);
			if (capturedBody || watchdogDone) return;
			if (fetched.text?.trim()) {
				domReplyText = fetched.text;
				logger?.log?.(
					`[claude-web] reply finished in the browser but the network capture never delivered it (${reason}); fetched it from the conversation API`,
					{ severity: "warn" },
				);
			} else {
				rescueError = `${reason}; conversation API fallback failed: ${fetched.error ?? "empty text"}`;
				logger?.log?.(`[claude-web] ${rescueError}`, { severity: "warn" });
			}
			bodyResolve?.();
			return;
		}
	})();
	const timeoutPromise = abortableSleep(timeoutMs, signal);
	try {
		await Promise.race([bodyCaptured, timeoutPromise]);
	} finally {
		// Always unregister: a success used to leave both listeners attached.
		watchdogDone = true;
		cdp.off("Network.responseReceived", onResponseReceived);
		cdp.off("Network.loadingFinished", onLoadingFinished);
	}
	if (!capturedBody && domReplyText !== undefined) {
		const rateLimited = isRateLimitText(domReplyText);
		if (rateLimited) requestClaudeThrottleRecoveryReload();
		return {
			text: domReplyText,
			finishReason: "stop",
			usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
			rateLimited,
			rawBody: "",
		};
	}
	if (!capturedBody && rescueError) {
		// Fail the turn now instead of guessing at the reply. `/paste` recovers it.
		// A page that stopped answering stays frozen: restart its browser.
		requestBrowserRestart(config.debugPort);
		throw new Error(
			`[claude-web] could not read Claude's finished reply (${rescueError}). Copy it from the browser and use /paste.`,
		);
	}
	if (!capturedBody) {
		requestBrowserRestart(config.debugPort);
		throw new Error(
			`[claude-web] timeout waiting for completion response (${timeoutMs}ms)`,
		);
	}

	if (!capturedBody) {
		// Distinguish a real timeout (body never arrived) from a listener
		// gap. An empty captured body is exactly what used to silently
		// surface as "Model returned empty response" on the first message.
		throw new Error(
			`[claude-web] no completion response captured for the last message. ` +
				`${completionRequestId ? "A response was seen but its body could not be read." : "No Claude completion response was observed."} ` +
				"Check that claude.ai is logged in and not rate-limited in the browser profile.",
		);
	}

	let fullText = "";
	let askUserInput: string | undefined;
	let sessionStatus: ClaudeSessionStatus | undefined;
	const finishReason: LanguageModelV2FinishReason = "stop";
	let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
	consumeClaudeSse(
		capturedBody,
		(chunk) => {
			fullText += chunk;
		},
		() => {},
		(err) => {
			logger?.error?.(`[claude-web] SSE parse error: ${err.message}`);
		},
		(nextUsage) => {
			usage = nextUsage;
		},
		(json) => {
			if (json) askUserInput = json;
		},
		(percent, resetsAt, week) => {
			sessionStatus = {
				percent,
				...(resetsAt ? { resetsAt } : {}),
				...(week
					? {
							weekPercent: week.percent,
							...(week.resetsAt ? { weekResetsAt: week.resetsAt } : {}),
						}
					: {}),
			};
			usage = {
				...usage,
				inputTokens: percent,
				totalTokens: percent,
			};
		},
	);

	// Flag a throttled reply so the caller can back off / report it, and
	// arm a one-shot recovery reload so the next turn forces a page
	// refresh to clear the temporarily-blocked composer.
	const rateLimited = isRateLimitText(fullText);
	if (rateLimited) {
		requestClaudeThrottleRecoveryReload();
		logger?.log?.(
			"[claude-web] Claude throttled the request (rate-limit reply detected). " +
				"Next message will reload the page to recover, and sending is paced. " +
				"Consider raising CLAUDE_WEB_MIN/MAX_SEND_DELAY_MS.",
		);
	}
	return {
		text: fullText,
		finishReason,
		usage,
		rateLimited,
		askUserInput,
		sessionStatus,
		rawBody: capturedBody,
	};
}
