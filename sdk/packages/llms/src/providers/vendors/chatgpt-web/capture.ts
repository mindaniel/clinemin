/**
 * Sending one message and capturing the response body off the network.
 */

import type { LanguageModelV2FinishReason } from "@ai-sdk/provider";
import type { BasicLogger } from "@cline/shared";
import { estimateTokens } from "@cline/shared";
import { computeSendDelay, isRateLimitText } from "../deepseek-web-v2";
import { abortableSleep, abortRace } from "../tool-pipeline/abort";
import {
	buildPasteScript,
	splitAttachment,
	typedMessage,
} from "../tool-pipeline/paste-attachment";
import type { CdpClient } from "./browser";
import { chatgptNetworkEnabledSessions } from "./browser";
import {
	CHATGPT_API_ENDPOINT,
	type ChatGPTWebV2RuntimeConfig,
	requestChatGPTThrottleRecoveryReload,
} from "./config";
import { type ChatGPTQuotaSnapshot, pickChatGPTMessageQuota } from "./quota";
import { buildSendScript } from "./send-script";
import { consumeChatGPTSse } from "./sse";

// CDP event types
interface NetworkResponseEvent {
	response?: {
		url?: string;
		status?: number;
		mimeType?: string;
	};
	requestId?: string;
}

interface LoadingFinishedEvent {
	requestId?: string;
}

interface LoadingFailedEvent {
	requestId?: string;
	errorText?: string;
}

interface DataReceivedEvent {
	requestId?: string;
	/** Base64 chunk; present only once `Network.streamResourceContent` is on. */
	data?: string;
}

function decodeBase64(data: string | undefined): string {
	return data ? Buffer.from(data, "base64").toString("utf-8") : "";
}

interface RequestWillBeSentEvent {
	request?: { url?: string };
	requestId?: string;
}

// ── Long prompts as a "Pasted text" attachment ────────────────────────────────

/** The composer: div#prompt-textarea before 2026, a ProseMirror textbox since. */
const CHATGPT_EDITOR_EXPR =
	"document.querySelector('#prompt-textarea') || document.querySelector('.ProseMirror[contenteditable=\"true\"]') || document.querySelector('div[contenteditable=\"true\"][role=\"textbox\"]')";

/** How long chatgpt.com gets to start uploading a paste before it counts as plain text. */
const PASTE_UPLOAD_START_MS = 4_000;
/** How long the upload and processing of a pasted attachment may take. */
const PASTE_FILE_READY_TIMEOUT_MS = 120_000;

/**
 * Paste `text` into the composer the way Ctrl+V does. Past some length (6k
 * chars stays text, 20k does not) chatgpt.com turns the paste into a "Pasted
 * text" attachment: `POST /backend-api/files`, a PUT of the blob, then
 * `POST /backend-api/files/process_upload_stream`, whose stream ends when the
 * file is processed. Resolves true once that stream finishes, false when no
 * upload started — the paste went into the editor as text, and the send
 * script's select-all-and-type replaces it with the full prompt.
 */
async function attachPromptToChatGPT(input: {
	cdp: CdpClient;
	cdpSessionId: string;
	text: string;
	debugLog: (message: string) => void;
}): Promise<boolean> {
	const { cdp, cdpSessionId, text, debugLog } = input;
	let uploadStarted = false;
	let processRequestId: string | undefined;
	let processed = false;
	let failure: string | undefined;
	const onRequest = (
		event: RequestWillBeSentEvent,
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		const url: string = event.request?.url ?? "";
		if (url.includes("/backend-api/files")) uploadStarted = true;
		if (url.includes("/backend-api/files/process_upload_stream")) {
			processRequestId = event.requestId;
		}
	};
	const onResponse = (event: NetworkResponseEvent, eventSessionId?: string) => {
		if (eventSessionId !== cdpSessionId) return;
		const url: string = event.response?.url ?? "";
		const status: number = event.response?.status ?? 0;
		if (url.includes("/backend-api/files") && status >= 400) {
			failure = `HTTP ${status} from ${url.split("?")[0]}`;
		}
	};
	const onFinished = async (
		event: LoadingFinishedEvent,
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		if (!processRequestId || event.requestId !== processRequestId) return;
		try {
			const { body, base64Encoded } = await cdp.send(
				"Network.getResponseBody",
				{ requestId: event.requestId },
				cdpSessionId,
			);
			const raw = base64Encoded
				? Buffer.from(body, "base64").toString("utf-8")
				: body;
			const failedEvent = /"event"\s*:\s*"[^"]*(fail|error)[^"]*"/i.exec(raw);
			if (failedEvent) failure = failedEvent[0];
		} catch {
			// The stream ending is the signal; an unreadable body is not a failure.
		}
		processed = true;
	};
	cdp.on("Network.requestWillBeSent", onRequest);
	cdp.on("Network.responseReceived", onResponse);
	cdp.on("Network.loadingFinished", onFinished);
	try {
		const pasted = await cdp.send(
			"Runtime.evaluate",
			{
				expression: buildPasteScript(CHATGPT_EDITOR_EXPR, text),
				returnByValue: true,
			},
			cdpSessionId,
		);
		if (pasted.result?.value !== true) {
			debugLog("paste not handled by the page; typing the prompt instead");
			return false;
		}
		const startDeadline = Date.now() + PASTE_UPLOAD_START_MS;
		while (!uploadStarted && Date.now() < startDeadline) {
			await new Promise((r) => setTimeout(r, 200));
		}
		if (!uploadStarted) {
			debugLog("paste stayed as text (no upload); typing the prompt instead");
			return false;
		}
		const deadline = Date.now() + PASTE_FILE_READY_TIMEOUT_MS;
		while (!processed && !failure && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 250));
		}
		if (failure) {
			throw new Error(
				`ChatGPT Web: the pasted prompt attachment failed (${failure}).`,
			);
		}
		if (!processed) {
			throw new Error(
				`ChatGPT Web: the pasted prompt attachment was not ready within ${PASTE_FILE_READY_TIMEOUT_MS / 1000}s.`,
			);
		}
		debugLog(`prompt attached as pasted text (${text.length} chars)`);
		return true;
	} finally {
		cdp.off("Network.requestWillBeSent", onRequest);
		cdp.off("Network.responseReceived", onResponse);
		cdp.off("Network.loadingFinished", onFinished);
	}
}

// ── "Context window full" ─────────────────────────────────────────────────────

/**
 * Click the "New chat" button on ChatGPT's "Context window full" banner.
 *
 * A full chat locks sending and offers "Start a new chat with an automatic
 * summary of this conversation". Clicking it branches into a new chat
 * (`is_context_truncation_continuation`) that carries a summary and the
 * message waiting in the composer, and streams the reply there — the same
 * completion stream this file already captures. So the turn goes on, and the
 * page URL afterwards names the new chat for the next turn.
 *
 * Found from the banner's text rather than a class name: the title is the
 * stable part. Text nodes are walked instead of reading `innerText` on every
 * element, which on a long chat is quadratic. The sidebar's own "New chat"
 * (inside `nav`) opens an empty chat and is never clicked.
 *
 * Returns "clicked", "banner" (banner seen, no button found) or "none".
 */
export const CLICK_CONTEXT_FULL_NEW_CHAT_SCRIPT = `(() => {
	const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
	const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
	let banner = false;
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (!norm(n.nodeValue).includes('context window full')) continue;
		const start = n.parentElement;
		if (!start || start.closest('nav')) continue;
		banner = true;
		let box = start;
		for (let up = 0; box && up < 8; up++, box = box.parentElement) {
			const buttons = box.querySelectorAll('button, a, [role="button"]');
			for (const b of buttons) {
				if (b.closest('nav')) continue;
				const label = norm(b.innerText || b.getAttribute('aria-label'));
				if (/^(new chat|continue in (a )?new chat|start (a )?new chat)$/.test(label)) {
					b.click();
					return 'clicked';
				}
			}
		}
	}
	return banner ? 'banner' : 'none';
})()`;

/**
 * Watch for the banner while a turn waits on its reply, and click through it.
 *
 * It starts only once our message is in (the send script returned) or after
 * `startAfterMs`, so it never clicks before the composer holds the message the
 * new chat should carry. One click per turn: a second would branch again.
 */
function watchContextFull(input: {
	cdp: CdpClient;
	cdpSessionId: string;
	startAfter: Promise<unknown>;
	startAfterMs: number;
	debugLog: (msg: string) => void;
	onClicked: () => void;
}): { stop: () => void } {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const poll = async () => {
		if (stopped) return;
		try {
			const r = await input.cdp.send(
				"Runtime.evaluate",
				{ expression: CLICK_CONTEXT_FULL_NEW_CHAT_SCRIPT, returnByValue: true },
				input.cdpSessionId,
			);
			const result = r?.result?.value;
			if (result === "clicked") {
				input.debugLog(
					"context window full: clicked New chat to continue in a summarised chat",
				);
				input.onClicked();
				return;
			}
			if (result === "banner") {
				input.debugLog(
					"context window full banner seen; no New chat button yet",
				);
			}
		} catch {
			// The page may be mid-navigation; try again on the next tick.
		}
		if (!stopped) timer = setTimeout(poll, 2000);
	};
	let started = false;
	const start = () => {
		if (started || stopped) return;
		started = true;
		void poll();
	};
	const delay = setTimeout(start, input.startAfterMs);
	input.startAfter.then(start, start);
	return {
		stop: () => {
			stopped = true;
			clearTimeout(delay);
			if (timer) clearTimeout(timer);
		},
	};
}

// ── Send and capture (CDP Network domain — mirrors deepseek-web-v2) ────────────

export async function sendAndCapture(
	cdp: CdpClient,
	cdpSessionId: string,
	prompt: string,
	config: ChatGPTWebV2RuntimeConfig,
	logger?: BasicLogger,
	sendOptions?: { think?: boolean },
	isToolTurn = false,
	signal?: AbortSignal,
): Promise<{
	text: string;
	finishReason: LanguageModelV2FinishReason;
	usage: { inputTokens: number; outputTokens: number; totalTokens: number };
	rateLimited?: boolean;
	quota?: ChatGPTQuotaSnapshot;
	rawBody: string;
	/** The chat was full and this turn moved into ChatGPT's summarised new chat. */
	continuedInNewChat?: boolean;
}> {
	const debugLog = (msg: string) => {
		if (config.debug) logger?.debug(`[chatgpt-web] ${msg}`);
	};

	let completionRequestId: string | undefined;
	let capturedBody = "";
	let streamedHead = "";
	const streamedChunks: string[] = [];
	let bodyResolve: (() => void) | undefined;
	const bodyCaptured = new Promise<void>((resolve) => {
		bodyResolve = resolve;
	});

	const onResponseReceived = (
		event: NetworkResponseEvent,
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		const url: string = event.response?.url ?? "";
		if (!url.includes(CHATGPT_API_ENDPOINT)) return;
		if (event.response?.status !== 200) return;
		// Only the SSE completion stream carries the answer. ChatGPT fires
		// several calls under /backend-api/f/conversation (create, fetch,
		// rename, ...) on the first message of a new chat, and capturing the
		// first of those — a plain JSON body that parses to no text — is what
		// surfaced as "Model returned empty response". Filter on the SSE
		// content type, exactly like the Python reference automation does.
		const mimeType: string = event.response?.mimeType ?? "";
		if (!mimeType.includes("text/event-stream")) return;
		completionRequestId = event.requestId;
		debugLog(`completion response received (${url})`);
		// Since late 2026 chatgpt.com ends the stream by ABORTING it
		// (`loadingFailed net::ERR_ABORTED`) once its WebSocket reports the turn
		// complete, so `loadingFinished` never fires and the body may be gone.
		// Ask Chrome to hand over the stream as it arrives, so the reply is in
		// hand however the request ends.
		cdp
			.send(
				"Network.streamResourceContent",
				{ requestId: event.requestId },
				cdpSessionId,
			)
			.then((r: { bufferedData?: string }) => {
				streamedHead = decodeBase64(r?.bufferedData);
			})
			.catch(() => {
				// Older Chrome: only the getResponseBody path below is available.
			});
	};
	// Chunks delivered after `streamResourceContent` took over the stream.
	const onDataReceived = (
		event: DataReceivedEvent,
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		if (event.requestId !== completionRequestId || !event.data) return;
		streamedChunks.push(decodeBase64(event.data));
	};
	const finishCapture = async (requestId: string, how: string) => {
		debugLog(`completion stream ${how} — reading it`);
		try {
			const { body, base64Encoded } = await cdp.send(
				"Network.getResponseBody",
				{ requestId },
				cdpSessionId,
			);
			capturedBody = base64Encoded
				? Buffer.from(body, "base64").toString("utf-8")
				: body;
		} catch (err) {
			capturedBody = streamedHead + streamedChunks.join("");
			if (!capturedBody) {
				logger?.error?.(
					`[chatgpt-web] failed to read response body: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		} finally {
			debugLog(`completion body captured (${capturedBody.length} chars)`);
			bodyResolve?.();
		}
	};
	const onLoadingFinished = async (
		event: LoadingFinishedEvent,
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		if (!event.requestId || event.requestId !== completionRequestId) return;
		await finishCapture(event.requestId, "finished");
	};
	const onLoadingFailed = async (
		event: LoadingFailedEvent,
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		if (!event.requestId || event.requestId !== completionRequestId) return;
		await finishCapture(event.requestId, `ended (${event.errorText})`);
	};

	let contextWatch: { stop: () => void } | undefined;
	let continuedInNewChat = false;

	cdp.on("Network.responseReceived", onResponseReceived);
	cdp.on("Network.dataReceived", onDataReceived);
	cdp.on("Network.loadingFinished", onLoadingFinished);
	cdp.on("Network.loadingFailed", onLoadingFailed);

	try {
		// Enable the Network domain ONCE per CDP session and leave it on for
		// the session's lifetime. The old code re-enabled here and re-disabled
		// in `finally` every turn — that toggle churn (plus re-attaching) could
		// drop a completion response and surface as "Model returned empty
		// response". Keeping the domain enabled is stable and harmless: the
		// listeners are still scoped/unregistered per turn.
		if (!chatgptNetworkEnabledSessions.has(cdpSessionId)) {
			await cdp.send("Network.enable", {}, cdpSessionId);
			chatgptNetworkEnabledSessions.add(cdpSessionId);
		}

		// Randomized human-like pacing before sending, plus an extra random
		// amount on tool-request turns (the fastest back-to-back pattern in an
		// agent run) — dodges chatgpt.com's own anti-abuse frequency throttle
		// the same way deepseek-web-v2 dodges DeepSeek's.
		const sendDelay = computeSendDelay(config, { isToolTurn });
		debugLog(
			`pacing: waiting ${sendDelay}ms before send (toolTurn=${String(isToolTurn)})`,
		);
		await abortableSleep(sendDelay, signal);

		// The send script waits on the composer accepting the text and the
		// submit landing, which on a slow or busy chatgpt.com tab runs past the
		// 30s default and failed the turn with `CDP timeout: Runtime.evaluate`.
		// Give it the same budget as the reply itself, so the one knob a user
		// can turn (CHATGPT_WEB_RESPONSE_TIMEOUT_MS) covers both halves.
		// A long prompt goes in as a "Pasted text" attachment and only a
		// pointer to it is typed — what a person gets by pasting a whole file.
		const split = splitAttachment(prompt);
		const attached =
			config.pasteAsFileChars > 0 &&
			split.marked &&
			split.body.length > config.pasteAsFileChars &&
			(await attachPromptToChatGPT({
				cdp,
				cdpSessionId,
				text: split.body,
				debugLog,
			}));
		const typed = typedMessage(prompt, split, attached);
		const sent = cdp.send(
			"Runtime.evaluate",
			{
				expression: buildSendScript(typed, sendOptions),
				returnByValue: true,
				awaitPromise: true,
			},
			cdpSessionId,
			config.responseTimeoutMs,
		);
		// A full chat may refuse the send, so the watch runs alongside it rather
		// than after it: the send script can be waiting on a submit that only the
		// banner's button lets through.
		contextWatch = watchContextFull({
			cdp,
			cdpSessionId,
			startAfter: sent,
			startAfterMs: 8000,
			debugLog,
			onClicked: () => {
				continuedInNewChat = true;
				logger?.log?.(
					"[chatgpt-web] Context window full: continued in a new chat with ChatGPT's summary.",
				);
			},
		});
		await sent;

		// A cancelled turn has to stop waiting here. Until this returns the CLI
		// still counts the turn as running and refuses the next message, so
		// without the abort in this race Escape looked like it worked and then
		// the input stayed dead until the response timeout fired minutes later.
		const cancelled = abortRace(signal);
		const timeoutPromise = new Promise<void>((resolve) => {
			setTimeout(resolve, config.responseTimeoutMs);
		});
		try {
			await Promise.race([bodyCaptured, timeoutPromise, cancelled.promise]);
		} finally {
			cancelled.dispose();
		}

		if (!capturedBody) {
			// Distinguish a real timeout (the body never arrived) from a
			// listener gap. An empty captured body after the wait is exactly the
			// condition that used to be returned as empty text and then bubbled
			// up as the opaque "Model returned empty response".
			throw new Error(
				`[chatgpt-web] no completion response captured for the last message. ` +
					`${completionRequestId ? "A response was seen but its body could not be read." : "No ChatGPT completion response was observed."} ` +
					"Check that chatgpt.com is logged in and not rate-limited in the browser profile.",
			);
		}

		let fullText = "";
		const finishReason: LanguageModelV2FinishReason = "stop";
		let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
		let quota: ChatGPTQuotaSnapshot | undefined;
		consumeChatGPTSse(
			capturedBody,
			(chunk) => {
				fullText += chunk;
			},
			() => {},
			(err) => {
				logger?.error?.(`[chatgpt-web] SSE parse error: ${err.message}`);
			},
			(nextUsage) => {
				usage = nextUsage;
			},
			(q) => {
				quota = q;
			},
		);

		const messageQuota = pickChatGPTMessageQuota(quota);
		if (messageQuota) {
			logger?.log?.(
				`[chatgpt-web] Message quota: ${messageQuota.remaining} remaining` +
					(messageQuota.limitedModel
						? ` on ${messageQuota.limitedModel}`
						: "") +
					(messageQuota.resetsAt ? `, resets at ${messageQuota.resetsAt}` : ""),
			);
		}

		// ChatGPT's web SSE stream often omits a `usage` payload, leaving the
		// numbers at zero. The Python reference automation estimates tokens from
		// the captured text instead (tiktoken cl100k_base, falling back to
		// max(words, chars/4)), and deepseek-web-v2 uses the repo-wide
		// `estimateTokens` (chars / 3). Do the same here so the context bar,
		// per-turn metrics, and session totals show real numbers instead of zeros.
		if (usage.totalTokens === 0) {
			const inputTokens = estimateTokens(prompt.length);
			const outputTokens = estimateTokens(fullText.length);
			usage = {
				inputTokens,
				outputTokens,
				totalTokens: inputTokens + outputTokens,
			};
		}

		// Flag a throttled reply so the caller can back off / report it, and
		// arm a one-shot recovery reload so the next turn forces a page
		// refresh to clear the temporarily-blocked composer.
		const rateLimited = isRateLimitText(fullText);
		if (rateLimited) {
			requestChatGPTThrottleRecoveryReload();
			logger?.log?.(
				"[chatgpt-web] ChatGPT throttled the request (rate-limit reply detected). " +
					"Next message will reload the page to recover, and sending is paced. " +
					"Consider raising CHATGPT_WEB_MIN/MAX_SEND_DELAY_MS.",
			);
		}
		return {
			text: fullText,
			finishReason,
			usage,
			rateLimited,
			quota,
			rawBody: capturedBody,
			...(continuedInNewChat ? { continuedInNewChat } : {}),
		};
	} finally {
		contextWatch?.stop();
		// Unregister only this turn's listeners. Leave the Network domain
		// enabled for the session — disabling it here was the other half of the
		// per-turn toggle that made capture flaky.
		cdp.off("Network.responseReceived", onResponseReceived);
		cdp.off("Network.dataReceived", onDataReceived);
		cdp.off("Network.loadingFinished", onLoadingFinished);
		cdp.off("Network.loadingFailed", onLoadingFailed);
	}
}

export async function waitForComposerReady(
	cdp: CdpClient,
	sessionId: string,
	config: ChatGPTWebV2RuntimeConfig,
	logger?: BasicLogger,
): Promise<void> {
	const pageFullyLoaded = `(() => {
		if (document.readyState !== 'complete') return false;
		// Prioritize the visible ProseMirror div over the hidden fallback textarea
		var ta = document.querySelector('div#prompt-textarea') || 
				 document.querySelector('div[contenteditable="true"][role="textbox"]') || 
				 document.querySelector('textarea:not([style*="display: none"])');
		if (!ta) return false;
		// For divs, ensure they are actually contenteditable
		if (ta.tagName === 'DIV' && !ta.isContentEditable) return false;
		var s = window.getComputedStyle(ta);
		if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
		return true;
	})()`;

	const deadline = Date.now() + config.loginTimeoutMs;
	let hintLogged = false;
	for (;;) {
		let ready = false;
		try {
			const r = await cdp.send(
				"Runtime.evaluate",
				{
					expression: pageFullyLoaded,
					returnByValue: true,
					awaitPromise: true,
				},
				sessionId,
			);
			ready = r.result?.value === true;
		} catch {
			/* ignore */
		}

		if (ready) {
			if (config.debug) logger?.debug("[chatgpt-web] page fully loaded");
			return;
		}

		if (Date.now() >= deadline) {
			throw new Error("Timeout waiting for ChatGPT composer to become ready");
		}

		// Log a hint after 5 seconds if not ready
		if (!hintLogged && Date.now() - (deadline - config.loginTimeoutMs) > 5000) {
			hintLogged = true;
			logger?.log?.(
				"[chatgpt-web] waiting for ChatGPT composer to become ready... " +
					"If the page is not loaded, check your login status or network.",
			);
		}

		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}
