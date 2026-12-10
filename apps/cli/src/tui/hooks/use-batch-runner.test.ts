import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractRawWebMessage, RAW_WEB_MESSAGE_MARKER } from "@cline/shared";
import { describe, expect, it } from "vitest";
import type { ChatEntry } from "../types";
import {
	batchMessage,
	byFileName,
	earliestFree,
	errorsAfter,
	estimateTokens,
	failedUntil,
	isChatEndedError,
	isContextOverflowError,
	isLimitNotice,
	isPageFailureError,
	PAGE_FAILURE_PAUSE_MS,
	parsePathList,
	pickProfile,
	RESET_MARGIN_MS,
	readLimitNotice,
	refusedUntil,
	replyAfter,
	replyPathFor,
	spentUntil,
	unrepliedBatches,
	webChatFreshTokens,
	wrongReplyReason,
} from "./use-batch-runner";

describe("runbatch helpers", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "runbatch "));
	const a = path.join(dir, "batch_01.txt");
	const b = path.join(dir, "batch_02.txt");
	writeFileSync(a, "x");
	writeFileSync(b, "y");

	it("parses dragged paths: quoted, one per line or several on a line", () => {
		expect(parsePathList(`"${a}"\n"${b}"`)).toEqual([a, b]);
		expect(parsePathList(`"${a}" "${b}"`)).toEqual([a, b]);
		// unquoted path with a space in the folder name, whole line
		expect(parsePathList(a)).toEqual([a]);
	});

	it("names replies next to the batch without overwriting", () => {
		const first = replyPathFor(a);
		expect(first).toBe(path.join(dir, "batch_01_reply.txt"));
		writeFileSync(first, "r");
		expect(replyPathFor(a)).toBe(path.join(dir, "batch_01_reply_2.txt"));
	});

	it("marks web messages to be sent verbatim", () => {
		expect(batchMessage(" B ", false)).toBe("B");
		expect(batchMessage(" B ", true)).toBe(`${RAW_WEB_MESSAGE_MARKER}\nB`);
		const wrapped = `<user_input mode="act">${batchMessage("P", true)}</user_input>`;
		expect(
			extractRawWebMessage([
				{ role: "system", content: "SYSTEM PROMPT" },
				{ role: "user", content: [{ type: "text", text: wrapped }] },
			]),
		).toBe("P");
		expect(
			extractRawWebMessage([{ role: "user", content: "plain" }]),
		).toBeUndefined();
		// a chat tag changes the message (so a new web chat opens), not the text sent
		const tagged = batchMessage("P", true, "k1");
		expect(tagged).not.toBe(batchMessage("P", true));
		expect(extractRawWebMessage([{ role: "user", content: tagged }])).toBe("P");
	});

	it("collects assistant text after the marker only", () => {
		const marker: ChatEntry = { kind: "status", text: "m" };
		const entries = [
			{ kind: "assistant_text", text: "old", streaming: false },
			marker,
			{ kind: "assistant_text", text: "one", streaming: false },
			{ kind: "status", text: "x" },
			{ kind: "assistant_text", text: "two", streaming: false },
		] as ChatEntry[];
		expect(replyAfter(entries, marker)).toBe("one\n\ntwo");
		// a copy of the marker (appendEntry stamps the mode) still matches
		expect(replyAfter(entries, { kind: "status", text: "m" })).toBe(
			"one\n\ntwo",
		);
		expect(replyAfter(entries, { kind: "status", text: "other" })).toBe("");
	});
});

describe("isLimitNotice", () => {
	it("spots a site's limit notice but not an answer", () => {
		expect(
			isLimitNotice(
				"You've reached your daily limit. Get more usage now or check back at 12:00 AM.",
			),
		).toBe(true);
		expect(
			isLimitNotice(
				"You've reached today's chat limit. Upgrade your membership to unlock more chats.",
			),
		).toBe(true);
		expect(isLimitNotice('{"report_id": "1", "forecasts": []}')).toBe(false);
	});
});

describe("batch order and folders", () => {
	it("sorts batch files by number", () => {
		const list = ["b/batch_0010.txt", "b/batch_0009.txt", "a/batch_0100.txt"];
		expect([...list].sort(byFileName)).toEqual([
			"a/batch_0100.txt",
			"b/batch_0009.txt",
			"b/batch_0010.txt",
		]);
	});

	it("queues only the batches in a folder that have no reply", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "rb-"));
		const part = path.join(dir, "part01");
		mkdirSync(part);
		for (const n of ["batch_0002.txt", "batch_0010.txt", "batch_0001.txt"])
			writeFileSync(path.join(part, n), "x");
		writeFileSync(path.join(part, "batch_0001_reply.txt"), "y");
		writeFileSync(path.join(part, "batch_0010_reply_2.txt"), "y");
		writeFileSync(path.join(part, "batch_0002_reply.limit-notice.txt"), "y");
		expect(unrepliedBatches(dir).map((p) => path.basename(p))).toEqual([
			"batch_0002.txt",
		]);
	});
});

describe("wrongReplyReason", () => {
	const batch =
		"=== REPORT 4493 | ABC | SSI | 2023-01-01 ===\ntext\n=== REPORT 4491 | XYZ | VCSC | 2023-01-02 ===\n";
	const own =
		'{"report_id": "4493", "forecasts": []}\n{"report_id": "4491", "forecasts": []}';
	const stale =
		'{"report_id": "4455", "forecasts": []}\n{"report_id": "4458", "forecasts": []}';

	it("accepts the batch's own answer", () => {
		expect(wrongReplyReason(batch, own, stale)).toBeUndefined();
		expect(wrongReplyReason(batch, own, null)).toBeUndefined();
	});

	it("rejects the previous reply handed back again", () => {
		expect(wrongReplyReason(batch, `${stale}\n`, stale)).toMatch(/same as/);
	});

	it("rejects a reply for other reports", () => {
		expect(wrongReplyReason(batch, stale, null)).toMatch(/other reports/);
	});

	it("does not judge replies without report IDs", () => {
		expect(
			wrongReplyReason("plain batch", "plain answer", "other"),
		).toBeUndefined();
	});
});

describe("profile rotation", () => {
	const now = Date.parse("2026-11-28T10:00:00Z");
	const later = (min: number) => now + min * 60_000;

	it("is not spent under the threshold", () => {
		expect(spentUntil({ percent: 89 }, 90, now)).toBeUndefined();
	});

	it("is spent until the reset plus the margin", () => {
		expect(
			spentUntil(
				{ percent: 91, resetsAt: new Date(later(120)).toISOString() },
				90,
				now,
			),
		).toBe(later(120) + RESET_MARGIN_MS);
	});

	it("waits for the week when the week is spent", () => {
		expect(
			spentUntil(
				{
					percent: 40,
					resetsAt: new Date(later(60)).toISOString(),
					weekPercent: 95,
					weekResetsAt: new Date(later(3000)).toISOString(),
				},
				90,
				now,
			),
		).toBe(later(3000) + RESET_MARGIN_MS);
	});

	it("never frees a spent profile at once on a stale reset", () => {
		expect(
			spentUntil(
				{ percent: 100, resetsAt: new Date(later(-30)).toISOString() },
				90,
				now,
			),
		).toBe(later(1));
	});

	it("stays on the current profile, else takes the next free one", () => {
		const list = ["a", "b", "c"];
		expect(pickProfile(list, "a", {}, now)).toBe("a");
		expect(pickProfile(list, "b", { b: { fullUntil: later(5) } }, now)).toBe(
			"c",
		);
		expect(
			pickProfile(
				list,
				"c",
				{ c: { fullUntil: later(5) }, a: { fullUntil: later(5) } },
				now,
			),
		).toBe("b");
		// Outside the list: the first free one.
		expect(pickProfile(list, "x", {}, now)).toBe("a");
		// A profile whose time has passed is free again.
		expect(pickProfile(list, "a", { a: { fullUntil: later(-1) } }, now)).toBe(
			"a",
		);
	});

	it("waits for the earliest reset when all are spent", () => {
		const usage = {
			a: { fullUntil: later(50) },
			b: { fullUntil: later(20) },
			c: { fullUntil: later(90) },
		};
		expect(pickProfile(["a", "b", "c"], "a", usage, now)).toBeUndefined();
		expect(earliestFree(["a", "b", "c"], usage)).toEqual({
			name: "b",
			at: later(20),
		});
	});
});

describe("weekly limit", () => {
	// Saturday 28 Nov 2026, 10:00 local time.
	const now = new Date(2026, 10, 28, 10, 0).getTime();
	const local = (d: number, h: number, m = 0) =>
		new Date(2026, 10, d, h, m).getTime();

	it("reads weekly notices and their reset time", () => {
		expect(
			readLimitNotice("You've hit your weekly limit. Resets Mon 9:00 AM", now),
		).toEqual({ weekly: true, resetAt: local(30, 9) });
		expect(readLimitNotice("5-hour limit reached ∙ resets 3pm", now)).toEqual({
			weekly: false,
			resetAt: local(28, 15),
		});
		// A time already past today is tomorrow's.
		expect(
			readLimitNotice(
				"You've reached your daily limit. check back at 8:00 AM",
				now,
			).resetAt,
		).toBe(local(29, 8));
		expect(readLimitNotice("usage limit, resets in 3 hours", now).resetAt).toBe(
			now + 3 * 3_600_000,
		);
		// A day's limit with no time: spent until midnight.
		expect(
			readLimitNotice("You've reached today's chat limit.", now).resetAt,
		).toBe(local(29, 0));
		expect(readLimitNotice("usage limit reached", now)).toEqual({
			weekly: false,
		});
	});

	it("waits for the named reset of a weekly notice", () => {
		const r = refusedUntil(
			{ percent: 20 },
			"Weekly limit reached, resets Mon 9:00 AM",
			90,
			now,
		);
		expect(r.weekly).toBe(true);
		expect(r.until).toBe(local(30, 9) + RESET_MARGIN_MS);
	});

	it("waits a day for a weekly notice with no time", () => {
		const r = refusedUntil(
			{},
			"You've reached your weekly usage limit",
			90,
			now,
		);
		expect(r).toMatchObject({ weekly: true, until: now + 24 * 3_600_000 });
	});

	it("uses the week reset from the reading", () => {
		const weekResetsAt = new Date(local(2 + 30, 6)).toISOString();
		const r = refusedUntil(
			{ percent: 30, weekPercent: 100, weekResetsAt },
			"",
			90,
			now,
		);
		expect(r.until).toBe(Date.parse(weekResetsAt) + RESET_MARGIN_MS);
	});

	it("backs off when refused again right after a reset", () => {
		const resetsAt = new Date(now + 60 * 60_000).toISOString();
		const first = refusedUntil({ resetsAt }, "", 90, now);
		expect(first).toMatchObject({ weekly: false, refusals: 1 });
		expect(first.until).toBe(Date.parse(resetsAt) + RESET_MARGIN_MS);
		const second = refusedUntil({ refusals: 1, resetsAt }, "", 90, now);
		expect(second).toMatchObject({ weekly: true, refusals: 2 });
		expect(second.until).toBe(now + 12 * 3_600_000);
		const third = refusedUntil({ refusals: 2 }, "", 90, now);
		expect(third.until).toBe(now + 24 * 3_600_000);
	});
});

describe("a web chat that grew too long", () => {
	it("renews a Qwen chat at 400k tokens and leaves other providers alone", () => {
		expect(webChatFreshTokens("qwen-web")).toBe(400_000);
		expect(webChatFreshTokens("claude-web")).toBeUndefined();
	});

	it("reads Qwen's ended chat as an ended chat, not a limit", () => {
		const marker: ChatEntry = { kind: "status", text: "/runbatch ▶ b.txt" };
		const entries: ChatEntry[] = [
			{ kind: "error", text: "older error" },
			marker,
			{
				kind: "error",
				text: 'qwen-web: Qwen sent no reply, only "The request is ended!" (chat ended).',
			},
		];
		const errors = errorsAfter(entries, marker);
		expect(errors).not.toContain("older error");
		expect(isChatEndedError(errors)).toBe(true);
		expect(isLimitNotice(errors)).toBe(false);
		expect(isChatEndedError("Model returned empty response")).toBe(false);
	});

	it("reads a full context window as out of context", () => {
		for (const text of [
			"request (133844 tokens) exceeds the available context size (131072 tokens), try increasing it",
			"Model reached the maximum output token limit before completing the turn",
		]) {
			expect(isContextOverflowError(text)).toBe(true);
		}
		expect(isContextOverflowError("Model returned empty response")).toBe(false);
	});

	it("estimates about 3 characters a token", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("abcdefg")).toBe(3);
	});

	it("reads a frozen page or capture failure as a page failure, not a spent account", () => {
		for (const text of [
			"[claude-web] could not read Claude's finished reply (the page stopped responding to CDP for 60s). Copy it from the browser and use /paste.",
			"[claude-web] could not read Claude's finished reply (no completion response seen; conversation API fallback failed: Error: CDP timeout: Runtime.evaluate).",
			"[claude-web] timeout waiting for completion response (1200000ms)",
			"Qwen error: Oops! There was an issue connecting to Qwen3.7-Plus. Unknown error",
			"qwen-web: Qwen page did not send the message: no request within 90s. Page says: New chat",
			"qwen-web: Qwen page did not send the message: message box not found",
			"Could not connect to Chrome DevTools at http://127.0.0.1:11253 within 30s: ECONNREFUSED",
		]) {
			expect(isPageFailureError(text)).toBe(true);
		}
		expect(isPageFailureError("Model returned empty response")).toBe(false);
		expect(isPageFailureError("You've reached your usage limit")).toBe(false);
		// An unsent message whose page shows a limit notice is a limit.
		expect(
			isLimitNotice(
				"qwen-web: Qwen page did not send the message: no request within 90s. Page says: You have reached today's chat limit.",
			),
		).toBe(true);
	});
});

describe("failedUntil", () => {
	const now = Date.parse("2026-12-01T10:45:00Z");
	it("only pauses a profile whose browser failed, however often", () => {
		const err =
			"Could not connect to Chrome DevTools at http://127.0.0.1:11253 within 30s";
		const a = failedUntil({}, err, now);
		expect(a).toEqual({
			kind: "paused",
			until: now + PAGE_FAILURE_PAUSE_MS,
			blanks: 0,
		});
		expect(failedUntil({ blanks: 1 }, err, now).kind).toBe("paused");
	});
	it("pauses on the first unexplained blank and refuses on the second", () => {
		const a = failedUntil({}, "", now);
		expect(a).toEqual({
			kind: "paused",
			until: now + PAGE_FAILURE_PAUSE_MS,
			blanks: 1,
		});
		expect(failedUntil({ blanks: 1 }, "", now)).toEqual({ kind: "refused" });
	});
	it("reads a limit notice as a refusal", () => {
		expect(
			failedUntil({}, "Page says: You have reached today's chat limit.", now),
		).toEqual({ kind: "refused" });
	});
});
