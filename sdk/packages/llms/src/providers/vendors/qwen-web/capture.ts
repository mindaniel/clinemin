import type { LanguageModelV2FinishReason } from "@ai-sdk/provider";
import type { BasicLogger } from "@cline/shared";
import { computeSendDelay, isRateLimitText } from "../deepseek-web-v2";
import { abortableSleep, abortRace } from "../tool-pipeline/abort";
import type { CdpClient } from "./browser";
import {
	QWEN_API_ENDPOINT,
	type QwenWebV2RuntimeConfig,
	requestQwenThrottleRecoveryReload,
} from "./config";
import { buildSendScript } from "./send-script";
import { consumeQwenSse } from "./sse";

// ── Send and capture (CDP Network domain — mirrors deepseek-web-v2) ────────────
//
// Drives the SAME tab/session `doGenerate` already attached to over CDP,
// instead of launching a second, disconnected Playwright browser on the same
// profile dir (the previous approach — that second browser competed for the
// profile lock and its own "response" listener often never fired, which is
// what surfaced as "Model returned empty response").
//
// Network.responseReceived/loadingFinished listeners are scoped to this
// call's own cdpSessionId and unregistered in `finally`, so a listener left
// over from an earlier turn never intercepts a later turn's response.

export async function sendAndCapture(
	cdp: CdpClient,
	cdpSessionId: string,
	prompt: string,
	config: QwenWebV2RuntimeConfig,
	logger?: BasicLogger,
	sendOptions?: { model?: string; thinkingMode?: string },
	isToolTurn = false,
	signal?: AbortSignal,
): Promise<{
	text: string;
	finishReason: LanguageModelV2FinishReason;
	usage: { inputTokens: number; outputTokens: number; totalTokens: number };
	rateLimited?: boolean;
	rawBody: string;
	/** The site's error event in place of a reply, if it sent one. */
	serverError?: string;
}> {
	const debugLog = (msg: string) => {
		if (config.debug) logger?.debug(`[qwen-web] ${msg}`);
	};

	let completionRequestId: string | undefined;
	let capturedBody = "";
	// An error in place of a reply: a non-200 answer to the completion
	// request, a failed request, or the page's own "Oops! There was an issue
	// connecting" banner. Without these the turn waited the full response
	// timeout (20 minutes) for a body that was never coming.
	let failedStatus: number | undefined;
	let pageError: string | undefined;
	let bodyResolve: (() => void) | undefined;
	const bodyCaptured = new Promise<void>((resolve) => {
		bodyResolve = resolve;
	});

	const onResponseReceived = (
		event: { response?: { url?: string; status?: number }; requestId?: string },
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		const url: string = event.response?.url ?? "";
		if (!url.includes(QWEN_API_ENDPOINT)) return;
		const status = event.response?.status;
		failedStatus = status === 200 ? undefined : status;
		completionRequestId = event.requestId;
		debugLog(`completion response received (${url})`);
	};
	const onLoadingFinished = async (
		event: { requestId?: string },
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		if (event.requestId !== completionRequestId) return;
		debugLog("completion body fully written — reading it");
		try {
			const { body, base64Encoded } = await cdp.send(
				"Network.getResponseBody",
				{ requestId: event.requestId },
				cdpSessionId,
			);
			capturedBody = base64Encoded
				? Buffer.from(body, "base64").toString("utf-8")
				: body;
			debugLog(`completion body captured (${capturedBody.length} chars)`);
		} catch (err) {
			logger?.error?.(
				`[qwen-web] failed to read response body: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			bodyResolve?.();
		}
	};

	const onLoadingFailed = (
		event: { requestId?: string; errorText?: string; canceled?: boolean },
		eventSessionId?: string,
	) => {
		if (eventSessionId !== cdpSessionId) return;
		if (!completionRequestId || event.requestId !== completionRequestId) return;
		pageError ??= `request failed (${event.errorText ?? "network error"})`;
		bodyResolve?.();
	};

	cdp.on("Network.responseReceived", onResponseReceived);
	cdp.on("Network.loadingFinished", onLoadingFinished);
	cdp.on("Network.loadingFailed", onLoadingFailed);
	let stopBannerWatch = () => {};

	try {
		await cdp.send("Network.enable", {}, cdpSessionId);

		// Randomized human-like pacing before sending, plus an extra random
		// amount on tool-request turns (the fastest back-to-back pattern in an
		// agent run) — dodges chat.qwen.ai's own anti-abuse frequency throttle
		// the same way deepseek-web-v2 dodges DeepSeek's.
		const sendDelay = computeSendDelay(config, { isToolTurn });
		debugLog(
			`pacing: waiting ${sendDelay}ms before send (toolTurn=${String(isToolTurn)})`,
		);
		await abortableSleep(sendDelay, signal);

		const bannersBefore = await countErrorBanners(cdp, cdpSessionId);

		await cdp.send(
			"Runtime.evaluate",
			{
				expression: buildSendScript(prompt, sendOptions),
				returnByValue: true,
				awaitPromise: true,
			},
			cdpSessionId,
		);

		// A cancelled turn has to stop waiting here. Until this returns the CLI
		// still counts the turn as running and refuses the next message, so
		// without the abort in this race Escape looked like it worked and then
		// the input stayed dead until the response timeout fired minutes later.
		const cancelled = abortRace(signal);
		stopBannerWatch = watchErrorBanner(
			cdp,
			cdpSessionId,
			bannersBefore,
			(message) => {
				pageError ??= message;
				bodyResolve?.();
			},
		);
		const timeoutPromise = new Promise<void>((resolve) => {
			setTimeout(resolve, config.responseTimeoutMs);
		});
		try {
			await Promise.race([bodyCaptured, timeoutPromise, cancelled.promise]);
		} finally {
			cancelled.dispose();
			stopBannerWatch();
		}

		const failure =
			failedStatus !== undefined
				? `HTTP ${failedStatus}${capturedBody.trim() ? `: ${capturedBody.trim().slice(0, 200)}` : ""}`
				: !capturedBody
					? pageError
					: undefined;
		if (failure || !capturedBody) {
			if (failure) logger?.error?.(`[qwen-web] no reply: ${failure}`);
			return {
				text: "",
				finishReason: "stop",
				usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
				rawBody: capturedBody,
				...(failure ? { serverError: failure } : {}),
			};
		}

		let fullText = "";
		const finishReason: LanguageModelV2FinishReason = "stop";
		let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
		let serverError: string | undefined;
		consumeQwenSse(
			capturedBody,
			(chunk) => {
				fullText += chunk;
			},
			() => {},
			(err) => {
				logger?.error?.(`[qwen-web] SSE parse error: ${err.message}`);
			},
			(nextUsage) => {
				usage = nextUsage;
			},
			(message) => {
				serverError = message;
			},
		);

		// Flag a throttled reply so the caller can back off / report it, and
		// arm a one-shot recovery reload so the next turn forces a page
		// refresh to clear the temporarily-blocked composer.
		const rateLimited = isRateLimitText(fullText);
		if (rateLimited) {
			requestQwenThrottleRecoveryReload();
			logger?.log?.(
				"[qwen-web] Qwen throttled the request (rate-limit reply detected). " +
					"Next message will reload the page to recover, and sending is paced. " +
					"Consider raising QWEN_WEB_MIN/MAX_SEND_DELAY_MS.",
			);
		}
		return {
			text: fullText,
			finishReason,
			usage,
			rateLimited,
			rawBody: capturedBody,
			...(serverError ? { serverError } : {}),
		};
	} finally {
		stopBannerWatch();
		cdp.off("Network.responseReceived", onResponseReceived);
		cdp.off("Network.loadingFinished", onLoadingFinished);
		cdp.off("Network.loadingFailed", onLoadingFailed);
		await cdp.send("Network.disable", {}, cdpSessionId).catch(() => {});
	}
}

/** The banner Qwen shows in the chat when a turn fails. */
export const QWEN_ERROR_BANNER = "There was an issue connecting";

/** The banner's detail line ("Unknown error", "Invalid input ..."). */
export function bannerDetail(pageText: string): string {
	const at = pageText.lastIndexOf(QWEN_ERROR_BANNER);
	if (at < 0) return "";
	const after = pageText.slice(at).split("\n");
	const detail = (after[1] ?? "").trim();
	return detail || (after[0] ?? "").trim();
}

const bannerScript = (what: "count" | "detail") =>
	`(() => { const t = document.body ? document.body.innerText : ""; ${
		what === "count"
			? `return t.split(${JSON.stringify(QWEN_ERROR_BANNER)}).length - 1;`
			: `const at = t.lastIndexOf(${JSON.stringify(QWEN_ERROR_BANNER)}); return at < 0 ? "" : t.slice(at, at + 400);`
	} })()`;

async function countErrorBanners(
	cdp: CdpClient,
	cdpSessionId: string,
): Promise<number> {
	try {
		const r = await cdp.send(
			"Runtime.evaluate",
			{ expression: bannerScript("count"), returnByValue: true },
			cdpSessionId,
		);
		return Number(r?.result?.value) || 0;
	} catch {
		return 0;
	}
}

/**
 * Poll the page for a new error banner while a turn waits for its reply, and
 * call `onError` with its detail once one appears. A short grace lets a body
 * still on its way win. Returns the stop function.
 */
function watchErrorBanner(
	cdp: CdpClient,
	cdpSessionId: string,
	before: number,
	onError: (message: string) => void,
	everyMs = 3000,
): () => void {
	let stopped = false;
	const tick = async () => {
		if (stopped) return;
		if ((await countErrorBanners(cdp, cdpSessionId)) > before) {
			await new Promise((r) => setTimeout(r, 2000));
			if (stopped) return;
			let detail = "";
			try {
				const r = await cdp.send(
					"Runtime.evaluate",
					{ expression: bannerScript("detail"), returnByValue: true },
					cdpSessionId,
				);
				detail = bannerDetail(String(r?.result?.value ?? ""));
			} catch {}
			onError(`Qwen error: ${detail || "unknown"}`);
			return;
		}
		timer = setTimeout(tick, everyMs);
	};
	let timer: ReturnType<typeof setTimeout> = setTimeout(tick, everyMs);
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}
