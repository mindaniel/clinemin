import { existsSync, readdirSync, statSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	getActiveBrowserProfile,
	listBrowserProfiles,
	setActiveBrowserProfile,
} from "@cline/llms";
import { RAW_WEB_MESSAGE_MARKER } from "@cline/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSession } from "../contexts/session-context";
import type { ChatEntry, WebSessionStatus } from "../types";

/**
 * `/runbatch`: send the prompt as the first message, then each batch file as
 * its own message, and save each batch's reply next to the batch file.
 *
 * Every message carries `RAW_WEB_MESSAGE_MARKER`, so the model receives
 * exactly the prompt and batch text: no system prompt, no tool contract, no
 * history labels. A web chat gets each message alone; a local or API model
 * gets the plain conversation so far (see `toPlainChatRequest`).
 *
 * While batch mode is on, what the user submits fills the two panes instead
 * of going to the model: file paths (typed, pasted or dragged in, quoted or
 * not, several per line) become batches; a folder queues every batch .txt in
 * it (sub-folders too) that has no reply yet. The list is kept in file-name
 * order, so batch_0009 runs before batch_0010. A single file path while no prompt
 * is set, or any other text, becomes the prompt. `go`/`start` runs the
 * pending batches; Esc stops the current turn and pauses the run.
 *
 * The prompt opens a new chat and every batch follows in that chat. `go`
 * after a stop carries on there; `clear` (or `off`, `new`) makes the next
 * `go` open a new chat with the prompt, so the model does not reread the old
 * one. `/runbatch fresh N` also starts a new chat every N batches.
 *
 * By default (`fresh auto`) every provider stays in one chat. A web chat
 * keeps its history on the site. A local or API model is sent the whole
 * conversation every turn, but caches the part it has already read, so each
 * batch costs about its own text; that chat only grows. Once it fills
 * `AUTO_FRESH_CONTEXT_RATIO` of the model's input budget, the next batch opens
 * a new chat with the prompt instead. Compaction never runs on these marked
 * messages, so the prompt is not summarised away first.
 *
 * Profile rotation (`/runbatch profiles a,b,c`): each profile is a different
 * web login. After every turn the provider's usage readout (Claude Web: the
 * five-hour and seven-day windows) is recorded for the profile in use. Once it
 * reaches `rotateAt` percent (90 by default), or the site answers with its
 * limit notice, the run switches to the next profile in the list that is not
 * spent, opens a new chat there and sends the prompt again. When every profile
 * is spent the run waits until the earliest reset (plus a margin), then
 * carries on in a new chat on that profile. `/runbatch stop` ends the wait.
 *
 * Every status line, plus each turn's usage reading, is appended to
 * `~/.cline/data/logs/runbatch.log`, so a run left alone can be checked later.
 */

/** Share of the model's input budget at which auto mode opens a new chat. */
export const AUTO_FRESH_CONTEXT_RATIO = 0.9;

/**
 * Input tokens at which a web chat is renewed, by provider. A web chat keeps
 * its history on the site and its input grows with every batch. Qwen gets slow
 * well before it ends a chat outright with "The request is ended!" (seen at
 * 585k to 630k), so it starts over at 400k.
 */
const WEB_CHAT_FRESH_TOKENS: Record<string, number> = {
	"qwen-web": 400_000,
};

/** The input size at which /runbatch renews `providerId`'s web chat, if any. */
export function webChatFreshTokens(providerId: string): number | undefined {
	return WEB_CHAT_FRESH_TOKENS[providerId];
}

/**
 * A turn error saying the site ended the chat (too long), not that the
 * account is spent. See `qwenChatEndedMessage` in qwen-web.
 */
export function isChatEndedError(text: string): boolean {
	return /\(chat ended\)|the request is ended/i.test(text);
}

/**
 * A turn that ran out of context: the request did not fit the model's window
 * (llama-server: "request (133844 tokens) exceeds the available context size"),
 * or the reply was cut off when the window filled ("maximum output token
 * limit"). The chat is full, not the account: new chat, same batch.
 */
export function isContextOverflowError(text: string): boolean {
	return /exceeds the (available )?context size|maximum output token limit|context[_ ]length[_ ]exceeded|maximum context length|prompt is too long/i.test(
		text,
	);
}

/** Rough token count of `text` (about 3 characters a token, on the high side). */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 3);
}

/**
 * A turn that failed in the browser (a frozen page, a capture timeout, the
 * site's connection error) rather than on the account. The profile is not
 * spent, and the provider restarts a frozen browser, so the batch is tried
 * again in a new chat on the same profile.
 */
export function isPageFailureError(text: string): boolean {
	return /could not read \w+'s finished reply|stopped responding to CDP|CDP timeout|timeout waiting for completion|issue connecting to|Qwen error|did not send the message|Could not connect to Chrome DevTools/i.test(
		text,
	);
}

/**
 * A profile whose page failed twice in a row (not its account) is set aside
 * this long, without counting as a refusal, so a broken page does not get
 * the account marked spent for hours or a week.
 */
export const PAGE_FAILURE_PAUSE_MS = 15 * 60_000;

/** Usage share at which a rotating run moves to the next profile. */
export const DEFAULT_ROTATE_PERCENT = 90;
/** Wait this long past a reset time before using the profile again. */
export const RESET_MARGIN_MS = 2 * 60_000;
const FIVE_HOURS_MS = 5 * 60 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
/** A spent profile whose reset time is unknown (or past) is retried after this. */
const UNKNOWN_RESET_RETRY_MS = 60 * 60_000;

export const RUNBATCH_LOG_FILE = path.join(
	os.homedir(),
	".cline",
	"data",
	"logs",
	"runbatch.log",
);

/** Last usage seen on one profile, and until when it is spent. */
export interface ProfileUsage {
	percent?: number;
	resetsAt?: string;
	weekPercent?: number;
	weekResetsAt?: string;
	/** Epoch ms before which the profile is not used. */
	fullUntil?: number;
	/** Epoch ms of the reading. */
	checkedAt?: number;
	/** Turns refused in a row with no batch saved in between. */
	refusals?: number;
	/**
	 * Blank turns in a row (no reply, no limit notice, no known browser
	 * error) with no batch saved in between. See `failedUntil`.
	 */
	blanks?: number;
}

function parseTime(iso: string | undefined): number | undefined {
	if (!iso) return undefined;
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : undefined;
}

/**
 * When a profile at or over `threshold` may be used again (reset plus the
 * margin), or undefined while it is under. A spent week outranks five hours.
 */
export function spentUntil(
	u: ProfileUsage,
	threshold: number,
	now: number,
): number | undefined {
	const times: number[] = [];
	if ((u.weekPercent ?? 0) >= threshold) {
		times.push(parseTime(u.weekResetsAt) ?? now + ONE_DAY_MS);
	}
	if ((u.percent ?? 0) >= threshold) {
		times.push(parseTime(u.resetsAt) ?? now + FIVE_HOURS_MS);
	}
	if (times.length === 0) return undefined;
	// A reset time already past means the reading is stale: try again soon
	// rather than at once, so a refusing site cannot spin the loop.
	return Math.max(Math.max(...times) + RESET_MARGIN_MS, now + 60_000);
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * What a limit notice says: whether it is the weekly cap, and the reset time
 * it names, if any ("resets Mon 9:00 AM", "check back at 5 PM", "resets in 3
 * hours"). Times are local; a time already past today means the next one.
 */
export function readLimitNotice(
	text: string,
	now: number,
): { weekly: boolean; resetAt?: number } {
	const t = text.toLowerCase();
	const weekly = /week|7[- ]day|seven[- ]day/.test(t);
	const inHours =
		/\bin\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m)\b/.exec(t);
	if (inHours) {
		const n = Number(inHours[1]);
		const ms = /^m/.test(inHours[2] as string) ? n * 60_000 : n * 3_600_000;
		return { weekly, resetAt: now + ms };
	}
	const m =
		/(?:resets?|reset at|until|back at|back on|available|try again)[^0-9]{0,24}?(?:\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+)?(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/.exec(
			t,
		);
	if (!m) {
		// "today's chat limit" (Qwen) names no time: the day is spent, so wait
		// for local midnight.
		if (!weekly && /today['’]?s|daily/.test(t)) {
			const d = new Date(now);
			d.setHours(24, 0, 0, 0);
			return { weekly, resetAt: d.getTime() };
		}
		return { weekly };
	}
	let hour = Number(m[2]);
	const min = Number(m[3] ?? 0);
	const ampm = m[4];
	if (ampm === "pm" && hour < 12) hour += 12;
	if (ampm === "am" && hour === 12) hour = 0;
	if (!ampm && !m[3]) return { weekly }; // a bare number is not a time
	if (hour > 23 || min > 59) return { weekly };
	const d = new Date(now);
	d.setHours(hour, min, 0, 0);
	const day = m[1] ? WEEKDAYS.indexOf(m[1]) : -1;
	if (day >= 0) {
		let add = (day - d.getDay() + 7) % 7;
		if (add === 0 && d.getTime() <= now) add = 7;
		d.setDate(d.getDate() + add);
	} else if (d.getTime() <= now) {
		d.setDate(d.getDate() + 1);
	}
	return { weekly, resetAt: d.getTime() };
}

/**
 * When a profile that refused a turn may be tried again.
 *
 * In order: the reset the notice names; a weekly cap (said by the notice or
 * by the reading) waits for the week's reset, or a day when unknown; otherwise
 * the five-hour reset. A profile refused again with no batch saved since its
 * last free time is probably on its weekly cap even when nothing says so, so
 * each repeat waits longer (12 h, then 24 h) instead of retrying every five
 * hours all week.
 */
export function refusedUntil(
	u: ProfileUsage,
	notice: string,
	threshold: number,
	now: number,
): { until: number; weekly: boolean; refusals: number } {
	const refusals = (u.refusals ?? 0) + 1;
	const said = readLimitNotice(notice, now);
	const weekReset = parseTime(u.weekResetsAt);
	const weekly =
		said.weekly ||
		(u.weekPercent ?? 0) >= threshold ||
		// Refused straight after the five-hour window reset: the week is out.
		refusals >= 2;
	let until: number;
	if (said.resetAt && said.resetAt > now) {
		until = said.resetAt + RESET_MARGIN_MS;
	} else if (weekly && weekReset && weekReset > now) {
		until = weekReset + RESET_MARGIN_MS;
	} else if (said.weekly || (u.weekPercent ?? 0) >= threshold) {
		until = now + ONE_DAY_MS;
	} else {
		const reset = parseTime(u.resetsAt);
		until =
			reset && reset > now
				? reset + RESET_MARGIN_MS
				: now + UNKNOWN_RESET_RETRY_MS;
	}
	if (refusals >= 2 && !said.resetAt) {
		const floor = now + (refusals === 2 ? 12 : 24) * 60 * 60_000;
		until = Math.max(until, floor);
	}
	return { until: Math.max(until, now + 60_000), weekly, refusals };
}

/**
 * What to do with a profile whose turn failed twice with no reply text
 * (`errors` is the first error line, if any): a limit notice in it is a
 * refusal; a known browser failure (no connection to Chrome, the page did
 * not send) only pauses the profile for PAGE_FAILURE_PAUSE_MS, however often;
 * an unexplained blank pauses it the first time and is read as a refusal (a
 * spent account that shows no notice) when it happens again with no batch
 * saved in between.
 */
export function failedUntil(
	u: ProfileUsage,
	errors: string,
	now: number,
): { kind: "refused" } | { kind: "paused"; until: number; blanks: number } {
	if (isLimitNotice(errors)) return { kind: "refused" };
	const page = isPageFailureError(errors);
	const blanks = page ? (u.blanks ?? 0) : (u.blanks ?? 0) + 1;
	if (!page && blanks >= 2) return { kind: "refused" };
	return {
		kind: "paused",
		until: Math.max(now + PAGE_FAILURE_PAUSE_MS, u.fullUntil ?? 0),
		blanks,
	};
}

function usable(u: ProfileUsage | undefined, now: number): boolean {
	return !(u?.fullUntil && u.fullUntil > now);
}

/**
 * The profile to use now: `current` if it is in the list and not spent,
 * otherwise the first one after it (wrapping) that is not spent.
 */
export function pickProfile(
	rotation: string[],
	current: string,
	usage: Record<string, ProfileUsage>,
	now: number,
): string | undefined {
	const at = rotation.indexOf(current);
	if (at >= 0 && usable(usage[current], now)) return current;
	for (let i = 1; i <= rotation.length; i++) {
		const name = rotation[(at + i + rotation.length) % rotation.length];
		if (name && usable(usage[name], now)) return name;
	}
	return undefined;
}

/** The spent profile that frees up first. */
export function earliestFree(
	rotation: string[],
	usage: Record<string, ProfileUsage>,
): { name: string; at: number } | undefined {
	let best: { name: string; at: number } | undefined;
	for (const name of rotation) {
		const at = usage[name]?.fullUntil;
		if (at && (!best || at < best.at)) best = { name, at };
	}
	return best;
}

/** `63% (week 20%)`, or `?` before any reading. */
export function describeUsage(u: ProfileUsage | undefined): string {
	if (typeof u?.percent !== "number") return "?";
	return `${Math.round(u.percent)}%${typeof u.weekPercent === "number" ? ` (week ${Math.round(u.weekPercent)}%)` : ""}`;
}

/** `15:30`, or `Sat 15:30` when not today. */
export function clockTime(ms: number): string {
	const d = new Date(ms);
	const sameDay = d.toDateString() === new Date().toDateString();
	return sameDay
		? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
		: d.toLocaleString([], {
				weekday: "short",
				hour: "2-digit",
				minute: "2-digit",
			});
}

export type BatchStatus = "pending" | "running" | "done" | "error";

export interface BatchItem {
	path: string;
	status: BatchStatus;
	outPath?: string;
	detail?: string;
}

export interface BatchPrompt {
	text: string;
	source?: string;
}

export function parsePathList(text: string): string[] {
	const out: string[] = [];
	const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		// A whole line that is one existing path may contain spaces without quotes.
		const bare = trimmed.replace(/^["']|["']$/g, "");
		if (isFile(bare)) {
			out.push(bare);
			continue;
		}
		for (const m of trimmed.matchAll(re)) {
			out.push(m[1] ?? m[2] ?? m[3] ?? "");
		}
	}
	return out.filter(Boolean);
}

function isFile(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isFile();
	} catch {
		return false;
	}
}

function isDir(p: string): boolean {
	try {
		return existsSync(p) && statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** A reply file this runner wrote (`<stem>_reply.txt`, `_reply_2.txt` ...). */
function isReplyFile(name: string): boolean {
	return /_reply(_\d+)?\.txt$/i.test(name);
}

/**
 * The batch .txt files under a folder (recursively) that have no reply yet,
 * in file-name order: what is left to run there.
 */
export function unrepliedBatches(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		let names: string[];
		try {
			names = readdirSync(d);
		} catch {
			return;
		}
		const replied = new Set(
			names
				.filter(isReplyFile)
				.map((n) => n.replace(/_reply(_\d+)?\.txt$/i, "").toLowerCase()),
		);
		for (const n of names) {
			const full = path.join(d, n);
			if (isDir(full)) walk(full);
			else if (
				/\.txt$/i.test(n) &&
				!isReplyFile(n) &&
				// A reply kept aside under another name (`x_reply.old.txt`) is
				// not a batch either.
				!/_reply(?![a-z])/i.test(n) &&
				!replied.has(n.replace(/\.txt$/i, "").toLowerCase())
			)
				out.push(full);
		}
	};
	walk(dir);
	return out.sort(byFileName);
}

/** Natural path order: batch_9 before batch_10, case ignored. */
export function byFileName(a: string, b: string): number {
	return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

/** `<dir>/<stem>_reply.txt`, or `_reply_2`, `_reply_3` ... when taken. */
export function replyPathFor(batchPath: string): string {
	const dir = path.dirname(batchPath);
	const stem = path.basename(batchPath, path.extname(batchPath));
	let candidate = path.join(dir, `${stem}_reply.txt`);
	for (let n = 2; existsSync(candidate); n++) {
		candidate = path.join(dir, `${stem}_reply_${n}.txt`);
	}
	return candidate;
}

/**
 * What a local or API model is told when it calls ask_question during a run:
 * the batches arrive as the next messages, so it should answer, not ask.
 */
export const BATCH_AUTO_ANSWER =
	"No questions during this batch run; nobody is there to answer. The batches arrive as the next messages. Reply to each one exactly as the first message asks, with no questions.";

/**
 * The message as sent. Marked (`verbatim`, always true in a run) it reaches
 * the model as written: a web chat gets just this text, and a local or API
 * model a plain chat with no system prompt and no tools (`toPlainChatRequest`).
 * `chatTag` (on a chat's first message) makes the web provider open a new chat
 * even though the prompt text is the same as last time.
 */
export function batchMessage(
	text: string,
	verbatim: boolean,
	chatTag?: string,
): string {
	if (!verbatim) return text.trim();
	return `${RAW_WEB_MESSAGE_MARKER}${chatTag ? `#${chatTag}` : ""}\n${text.trim()}`;
}

/**
 * A reply that is the site's usage-limit notice ("You've reached your daily
 * limit. ... check back at 12:00 AM", Qwen's "You've reached today's chat
 * limit") rather than an answer. Short replies
 * only, so a batch whose answer mentions limits is not mistaken for one.
 */
export function isLimitNotice(reply: string): boolean {
	const t = reply.trim();
	return (
		t.length > 0 &&
		t.length < 600 &&
		/(reached|hit) (your|the|today['’]?s) [\w .-]{0,40}limit|usage limit|daily limit|chat limit|out of (free )?messages/i.test(
			t,
		)
	);
}

/** IDs a batch names (`=== REPORT <id> | ...`). */
function batchIds(content: string): Set<string> {
	return new Set(
		[...content.matchAll(/^=== REPORT ([^\s|=]+)/gm)].map(
			(m) => m[1] as string,
		),
	);
}

/** IDs a reply answers for (`"report_id": "<id>"`). */
function replyIds(reply: string): string[] {
	return [...reply.matchAll(/"report_id"\s*:\s*"?([^",}\s]+)/g)].map(
		(m) => m[1] as string,
	);
}

/**
 * Why a reply is not this batch's answer, or undefined when it looks right.
 * When the site refuses a turn (a spent daily limit) the page can hand back
 * the previous reply again, so a reply identical to the last one saved, or one
 * whose report IDs are all from another batch, is not saved.
 */
export function wrongReplyReason(
	batchContent: string,
	reply: string,
	lastReply: string | null,
): string | undefined {
	const t = reply.trim();
	if (lastReply !== null && t.length > 0 && t === lastReply.trim()) {
		return "the reply is the same as the previous batch's (the site probably refused the turn)";
	}
	const want = batchIds(batchContent);
	const got = replyIds(t);
	if (want.size > 0 && got.length > 0 && !got.some((id) => want.has(id))) {
		return `the reply answers other reports (${got.slice(0, 3).join(", ")}), not this batch's`;
	}
	return undefined;
}

/** Index of `marker` in `entries` (the newest match), or -1. */
function markerIndex(entries: ChatEntry[], marker: ChatEntry): number {
	// appendEntry stores a copy (it stamps the mode), so match by kind and text
	// too; the newest match wins when a batch is run again.
	const same = (e: ChatEntry) =>
		e === marker ||
		(e.kind === marker.kind &&
			"text" in e &&
			"text" in marker &&
			e.text === marker.text);
	let start = entries.length - 1;
	while (start >= 0 && !same(entries[start] as ChatEntry)) start--;
	return start;
}

/** Error text written after `marker`. */
export function errorsAfter(entries: ChatEntry[], marker: ChatEntry): string {
	const start = markerIndex(entries, marker);
	if (start < 0) return "";
	return entries
		.slice(start + 1)
		.filter(
			(e): e is Extract<ChatEntry, { kind: "error" }> => e.kind === "error",
		)
		.map((e) => e.text)
		.join("\n");
}

/** Assistant text written after `marker` (an entry object in the list). */
export function replyAfter(entries: ChatEntry[], marker: ChatEntry): string {
	const start = markerIndex(entries, marker);
	if (start < 0) return "";
	return entries
		.slice(start + 1)
		.filter(
			(e): e is Extract<ChatEntry, { kind: "assistant_text" }> =>
				e.kind === "assistant_text",
		)
		.map((e) => e.text.trim())
		.filter(Boolean)
		.join("\n\n");
}

export function useBatchRunner(input: {
	/** Runs one turn with `text` and resolves when it has finished. */
	runTurnRef: { current: ((text: string) => Promise<void>) | null };
	setChatView: () => void;
	/** Web provider: send messages verbatim (no system prompt or labels). */
	verbatim: boolean;
	/**
	 * The provider in use. Usage readings belong to one provider (a profile
	 * spent on Qwen is fresh on Gemini), so they are dropped when it changes.
	 */
	providerId?: string;
	/** Start a new chat (what /clear does). */
	newChat: () => Promise<void>;
	/** The model's input budget in tokens, when known (not used on web chats). */
	maxInputTokens?: number;
	/** Web chats: input tokens at which the next batch opens a new chat. */
	webChatTokenLimit?: number;
	/**
	 * Opens the tick-box dialog for the rotation; resolves the profiles ticked
	 * (in order) and the threshold, or null when cancelled.
	 */
	pickProfiles?: (state: {
		profiles: { name: string; label?: string }[];
		rotation: string[];
		rotateAt: number;
		current: string;
		usage: Record<string, ProfileUsage>;
		newChatAfterEsc: boolean;
	}) => Promise<{
		rotation: string[];
		rotateAt: number;
		newChatAfterEsc: boolean;
	} | null>;
}) {
	const session = useSession();
	const [enabled, setEnabled] = useState(false);
	const [prompt, setPrompt] = useState<BatchPrompt | null>(null);
	const [batches, setBatches] = useState<BatchItem[]>([]);
	const [running, setRunning] = useState(false);

	const entriesRef = useRef(session.entries);
	entriesRef.current = session.entries;
	const abortRef = useRef(session.abortRequested);
	abortRef.current = session.abortRequested;
	const promptRef = useRef(prompt);
	promptRef.current = prompt;
	const batchesRef = useRef(batches);
	batchesRef.current = batches;
	const runningRef = useRef(false);
	const stopRef = useRef(false);
	// The prompt text already sent as this chat's first message.
	const promptSentRef = useRef<string | null>(null);
	// New chat every N batches (0 = one chat); batches sent in the current chat.
	// `null` is auto: one chat, renewed when it nears the context limit.
	const [freshOverride, setFreshEvery] = useState<number | null>(null);
	const freshEvery = freshOverride ?? 0;
	const autoRef = useRef(true);
	autoRef.current = freshOverride === null;
	const contextRef = useRef({ used: 0, max: input.maxInputTokens });
	contextRef.current = {
		used: session.lastTotalTokens,
		max: input.maxInputTokens,
	};
	const freshEveryRef = useRef(freshEvery);
	freshEveryRef.current = freshEvery;
	const inChatRef = useRef(0);
	// The batch a "chat ended" error already moved to a new chat, so a second
	// one in the new chat is read the usual way.
	const endedRetryRef = useRef<string | null>(null);
	// Prompt turns in a row that got no reply. The prompt is sent again in a
	// new chat once; a second failure counts the profile as refused.
	const promptFailsRef = useRef(0);
	// `go` after an Esc stop opens a new chat (Esc usually means the chat went
	// wrong). A tick box in the profiles dialog, or `esc new|same`.
	const [newChatAfterEsc, setNewChatAfterEsc] = useState(true);
	const newChatAfterEscRef = useRef(newChatAfterEsc);
	newChatAfterEscRef.current = newChatAfterEsc;
	const escStoppedRef = useRef(false);
	// The last reply saved, to catch the page handing it back again.
	const lastReplyRef = useRef<string | null>(null);
	// Profile rotation: the order, the usage seen on each, the threshold.
	const [rotation, setRotation] = useState<string[]>([]);
	const rotationRef = useRef(rotation);
	rotationRef.current = rotation;
	const [usage, setUsage] = useState<Record<string, ProfileUsage>>({});
	const usageRef = useRef(usage);
	const [rotateAt, setRotateAt] = useState(DEFAULT_ROTATE_PERCENT);
	const rotateAtRef = useRef(rotateAt);
	rotateAtRef.current = rotateAt;
	const activeProfile = useCallback((): string => {
		try {
			return getActiveBrowserProfile();
		} catch {
			return "default";
		}
	}, []);
	const [currentProfile, setCurrentProfile] = useState<string>(activeProfile);
	const [waitUntil, setWaitUntil] = useState<number | null>(null);
	const statusRef = useRef<WebSessionStatus | null>(session.webSessionStatus);
	statusRef.current = session.webSessionStatus;

	const log = useCallback((text: string) => {
		const line = `${new Date().toISOString()} ${text.replace(/\r?\n/g, " ")}\n`;
		void mkdir(path.dirname(RUNBATCH_LOG_FILE), { recursive: true })
			.then(() => appendFile(RUNBATCH_LOG_FILE, line, "utf8"))
			.catch(() => {});
	}, []);

	const note = useCallback(
		(text: string) => {
			log(text);
			session.appendEntry({ kind: "status", text });
		},
		[log, session],
	);

	// The provider the usage readings were taken on.
	const usageProviderRef = useRef(input.providerId);
	const syncProvider = useCallback(() => {
		const id = input.providerId;
		if (id === usageProviderRef.current) return;
		const had = Object.keys(usageRef.current).length > 0;
		usageProviderRef.current = id;
		usageRef.current = {};
		setUsage({});
		if (had)
			log(
				`provider now ${id ?? "?"}: usage readings from the last one cleared`,
			);
	}, [input.providerId, log]);
	useEffect(syncProvider, [syncProvider]);

	const putUsage = useCallback((name: string, u: ProfileUsage) => {
		usageRef.current = { ...usageRef.current, [name]: u };
		setUsage(usageRef.current);
	}, []);

	const update = useCallback((p: string, patch: Partial<BatchItem>) => {
		setBatches((list) =>
			list.map((b) => (b.path === p ? { ...b, ...patch } : b)),
		);
	}, []);

	const addBatches = useCallback((paths: string[]) => {
		setBatches((old) => {
			// Finished rows make way once new files come in; a file dropped
			// again is queued again.
			const want = new Set(paths.map((p) => p.toLowerCase()));
			const list = old.some(
				(b) => b.status === "pending" || b.status === "running",
			)
				? old
				: [];
			const kept = list.map((b) =>
				want.has(b.path.toLowerCase()) && b.status !== "running"
					? { path: b.path, status: "pending" as const }
					: b,
			);
			const have = new Set(kept.map((b) => b.path.toLowerCase()));
			const fresh = paths
				.filter((p) => !have.has(p.toLowerCase()))
				.map((p): BatchItem => ({ path: p, status: "pending" }));
			return [...kept, ...fresh].sort((a, b) => byFileName(a.path, b.path));
		});
	}, []);

	/** Forget the prompt, the batches and the chat they went to. */
	const reset = useCallback(() => {
		stopRef.current = true;
		setBatches([]);
		setPrompt(null);
		promptSentRef.current = null;
		inChatRef.current = 0;
	}, []);

	const start = useCallback(async () => {
		if (runningRef.current) return;
		const p = promptRef.current;
		if (!p?.text.trim()) {
			note(
				"/runbatch: set the prompt first (type or paste it, or drag the prompt .txt in).",
			);
			return;
		}
		if (!batchesRef.current.some((b) => b.status === "pending")) {
			note("/runbatch: no pending batches. Drag batch files in first.");
			return;
		}
		runningRef.current = true;
		stopRef.current = false;
		setRunning(true);
		if (escStoppedRef.current && newChatAfterEscRef.current) {
			promptSentRef.current = null;
			note("/runbatch: carrying on after Esc in a new chat with the prompt.");
		}
		escStoppedRef.current = false;
		syncProvider();
		let done = 0;
		const rotating = () => rotationRef.current.length > 0;
		setCurrentProfile(activeProfile());
		log(
			`run start: ${batchesRef.current.filter((b) => b.status === "pending").length} pending, profile ${activeProfile()}${rotating() ? `, rotation ${rotationRef.current.join(",")} at ${rotateAtRef.current}%` : ""}`,
		);

		/**
		 * Record the usage reading the last turn produced for the profile in
		 * use, when it produced one (`before` is the reading from before it).
		 * Returns true when that profile is now spent.
		 */
		const recordUsage = (before: WebSessionStatus | null): boolean => {
			const name = activeProfile();
			const st = statusRef.current;
			const now = Date.now();
			if (st && st !== before && typeof st.percent === "number") {
				const u: ProfileUsage = {
					percent: st.percent,
					...(st.resetsAt ? { resetsAt: st.resetsAt } : {}),
					...(typeof st.weekPercent === "number"
						? { weekPercent: st.weekPercent }
						: {}),
					...(st.weekResetsAt ? { weekResetsAt: st.weekResetsAt } : {}),
					checkedAt: now,
				};
				const until = rotating()
					? spentUntil(u, rotateAtRef.current, now)
					: undefined;
				if (until) u.fullUntil = until;
				putUsage(name, u);
				log(
					`usage ${name}: ${describeUsage(u)}${u.resetsAt ? ` resets ${u.resetsAt}` : ""}${u.weekResetsAt ? ` week resets ${u.weekResetsAt}` : ""}`,
				);
				if (until) {
					note(
						`/runbatch: profile ${name} at ${describeUsage(u)}, over ${rotateAtRef.current}%; free again at ${clockTime(until)}.`,
					);
					return true;
				}
				return false;
			}
			if (!st || st === before) log(`usage ${name}: no new reading`);
			return !usable(usageRef.current[name], now);
		};

		/**
		 * Mark the profile in use spent after the site refused a turn
		 * (`notice` is the reply text, when any). Weekly caps and repeat
		 * refusals wait longer; see `refusedUntil`.
		 */
		const markRefused = (notice: string) => {
			const name = activeProfile();
			const now = Date.now();
			const old = usageRef.current[name] ?? {};
			const r = refusedUntil(old, notice, rotateAtRef.current, now);
			// A reading taken this turn may already set a later time.
			const until = Math.max(r.until, old.fullUntil ?? 0);
			putUsage(name, {
				...old,
				fullUntil: until,
				refusals: r.refusals,
				...(r.weekly && typeof old.weekPercent !== "number"
					? { weekPercent: 100 }
					: {}),
			});
			const why = notice.trim()
				? `"${notice.trim().replace(/\s+/g, " ").slice(0, 120)}"`
				: "no reply";
			note(
				`/runbatch: profile ${name} refused the turn (${why})${r.weekly ? `, weekly limit${r.refusals >= 2 && !readLimitNotice(notice, now).weekly ? " likely (refused again after its reset)" : ""}` : ""}; free again at ${clockTime(until)}.`,
			);
		};

		/**
		 * The turn failed twice in the browser, not on the account (`errors`
		 * is the first error line). A limit notice in it counts as a refusal;
		 * anything else sets the profile aside for PAGE_FAILURE_PAUSE_MS and
		 * leaves its refusal count alone.
		 */
		const markFailed = (errors: string) => {
			const name = activeProfile();
			const now = Date.now();
			const old = usageRef.current[name] ?? {};
			const f = failedUntil(old, errors, now);
			if (f.kind === "refused") {
				putUsage(name, { ...old, blanks: 0 });
				markRefused(isLimitNotice(errors) ? errors : "");
				return;
			}
			putUsage(name, { ...old, fullUntil: f.until, blanks: f.blanks });
			note(
				`/runbatch: no reply on profile ${name} (${errors.slice(0, 200) || "no error shown"}); not read as a limit. Trying it again at ${clockTime(f.until)}.`,
			);
		};

		/**
		 * With rotation on, move to a profile that is not spent, waiting for
		 * the earliest reset when all are. A switch (or a wait) makes the next
		 * batch open a new chat with the prompt. False when stopped meanwhile.
		 */
		const ensureProfile = async (): Promise<boolean> => {
			if (!rotating()) return true;
			const list = rotationRef.current;
			const cur = activeProfile();
			let pick = pickProfile(list, cur, usageRef.current, Date.now());
			if (pick === cur) return true;
			if (!pick) {
				const free = earliestFree(list, usageRef.current);
				if (!free) return true;
				note(
					`/runbatch: every profile is spent (${list.map((n) => `${n} ${describeUsage(usageRef.current[n])}`).join(", ")}). Waiting until ${clockTime(free.at)} for ${free.name}; /runbatch stop cancels.`,
				);
				setWaitUntil(free.at);
				while (Date.now() < free.at) {
					if (stopRef.current) {
						setWaitUntil(null);
						note("/runbatch: wait cancelled. Type go to carry on.");
						return false;
					}
					await new Promise((r) => setTimeout(r, 1000));
				}
				setWaitUntil(null);
				// Its window has reset: forget the old reading.
				{
					const old = usageRef.current[free.name] ?? {};
					const weekReset = parseTime(old.weekResetsAt);
					const weekOver = !weekReset || weekReset <= Date.now();
					putUsage(free.name, {
						checkedAt: Date.now(),
						// The refusal streak stays, so a refusal right after this
						// reset is read as the weekly cap.
						...(old.refusals ? { refusals: old.refusals } : {}),
						...(old.blanks ? { blanks: old.blanks } : {}),
						...(!weekOver && typeof old.weekPercent === "number"
							? {
									weekPercent: old.weekPercent,
									weekResetsAt: old.weekResetsAt,
								}
							: {}),
					});
				}
				pick = free.name;
				note(`/runbatch: ${free.name} has reset, carrying on.`);
			}
			if (pick !== cur) {
				try {
					setActiveBrowserProfile(pick);
				} catch (e) {
					note(
						`/runbatch: stopped, could not switch to profile ${pick}: ${e instanceof Error ? e.message : String(e)}`,
					);
					return false;
				}
				setCurrentProfile(pick);
				note(
					`/runbatch: switched to profile ${pick} (${describeUsage(usageRef.current[pick])}). If it is signed out, its Chrome waits for a login.`,
				);
			}
			// A new chat with the prompt on the profile now in use.
			promptSentRef.current = null;
			return true;
		};

		try {
			// One chat until clear/off/new: `go` after a stop carries on in it.
			// `fresh N` also starts a new chat (prompt again) every N batches.
			for (;;) {
				const item = batchesRef.current.find((b) => b.status === "pending");
				if (!item || stopRef.current) break;
				if (!(await ensureProfile())) break;
				if (stopRef.current) break;
				let content: string;
				try {
					content = await readFile(item.path, "utf8");
				} catch (e) {
					update(item.path, { status: "error", detail: String(e) });
					continue;
				}
				const every = freshEveryRef.current;
				const { used, max } = contextRef.current;
				// The next turn adds this batch and a reply about the size of the
				// last one; a chat that would not hold them starts over first.
				const projected =
					used +
					estimateTokens(content) +
					estimateTokens(lastReplyRef.current ?? content);
				const contextFull =
					autoRef.current &&
					!input.verbatim &&
					inChatRef.current > 0 &&
					typeof max === "number" &&
					max > 0 &&
					(used >= max * AUTO_FRESH_CONTEXT_RATIO || projected >= max);
				const webCap = input.webChatTokenLimit;
				const webChatFull =
					input.verbatim &&
					inChatRef.current > 0 &&
					typeof webCap === "number" &&
					used >= webCap;
				if (contextFull) {
					note(
						`/runbatch: context at ${Math.round((used / max) * 100)}%, starting a new chat with the prompt.`,
					);
				} else if (webChatFull) {
					note(
						`/runbatch: chat at ${Math.round(used / 1000)}k tokens (limit ${Math.round(webCap / 1000)}k), starting a new chat with the prompt.`,
					);
				}
				if (
					promptSentRef.current === null ||
					promptSentRef.current !== p.text ||
					(every > 0 && inChatRef.current >= every) ||
					contextFull ||
					webChatFull
				) {
					await input.newChat();
					input.setChatView();
					inChatRef.current = 0;
					const first = input.runTurnRef.current;
					if (!first) break;
					const promptMarker: ChatEntry = {
						kind: "status",
						text: `/runbatch ▶ new chat, sending the prompt (${new Date().toLocaleTimeString()})`,
					};
					session.appendEntry(promptMarker);
					log(`prompt sent (new chat) on profile ${activeProfile()}`);
					const ackBefore = statusRef.current;
					await first(batchMessage(p.text, true, Date.now().toString(36)));
					if (abortRef.current) {
						escStoppedRef.current = true;
						note(
							"/runbatch: stopped (Esc) before the batch. Type go to carry on.",
						);
						break;
					}
					await new Promise((r) => setTimeout(r, 300));
					const ack = replyAfter(entriesRef.current, promptMarker);
					const ackSpent = recordUsage(ackBefore);
					if (rotating() && (isLimitNotice(ack) || (!ack && ackSpent))) {
						// The prompt was refused: the next profile sends it again.
						markRefused(ack);
						continue;
					}
					if (isLimitNotice(ack)) {
						// The prompt was refused, so the next go sends it again.
						note(
							`/runbatch: stopped, the usage limit is reached ("${ack.trim()}"). Type go once it resets.`,
						);
						break;
					}
					if (!ack.trim()) {
						// No reply to the prompt (a frozen page, a capture error).
						// The batches must not go on without it: the chat may not
						// hold the prompt at all. New chat, prompt again.
						const why =
							errorsAfter(entriesRef.current, promptMarker)
								.split("\n")[0]
								?.slice(0, 160) || "no reply";
						log(`prompt got no reply on profile ${activeProfile()}: ${why}`);
						promptFailsRef.current++;
						if (promptFailsRef.current < 2) {
							note(
								`/runbatch: the prompt got no reply (${why}); new chat, sending it again.`,
							);
							continue;
						}
						promptFailsRef.current = 0;
						if (rotating()) {
							markFailed(why);
							continue;
						}
						note(
							`/runbatch: stopped, the prompt got no reply twice (${why}). Type go to try again.`,
						);
						break;
					}
					promptFailsRef.current = 0;
					promptSentRef.current = p.text;
				}
				const runTurn = input.runTurnRef.current;
				if (!runTurn) break;
				update(item.path, { status: "running" });
				const name = path.basename(item.path);
				const marker: ChatEntry = {
					kind: "status",
					text: `/runbatch ▶ ${name} (${done + 1} of ${batchesRef.current.filter((b) => b.status !== "done").length})`,
				};
				session.appendEntry(marker);
				log(`batch ${item.path} on profile ${activeProfile()}`);
				const before = statusRef.current;
				try {
					await runTurn(batchMessage(content, true));
					inChatRef.current++;
				} catch (e) {
					update(item.path, { status: "error", detail: String(e) });
					note(`/runbatch: stopped, ${name} failed: ${String(e)}`);
					break;
				}
				// let the last streamed entries reach state
				await new Promise((r) => setTimeout(r, 300));
				const reply = replyAfter(entriesRef.current, marker);
				const spent = recordUsage(before);
				// Esc clears its flag as the turn ends; stopRef keeps it, so an
				// empty reply after a stop is the stop, not a spent account.
				if (abortRef.current || (stopRef.current && !reply)) {
					update(item.path, { status: "pending" });
					escStoppedRef.current = true;
					note(
						"/runbatch: stopped (Esc). Type go to carry on from this batch.",
					);
					break;
				}
				const allErrors = errorsAfter(entriesRef.current, marker);
				const turnErrors = !reply ? allErrors : "";
				if (isContextOverflowError(allErrors)) {
					// The chat ran out of context: the request did not fit, or the
					// reply was cut off. A part reply is not saved.
					update(item.path, { status: "pending" });
					promptSentRef.current = null;
					const first = allErrors
						.split("\n")
						.find((l) => isContextOverflowError(l))
						?.slice(0, 160);
					if (endedRetryRef.current !== item.path || inChatRef.current > 1) {
						endedRetryRef.current = item.path;
						log(
							`batch ${name}: out of context (${first}); retrying in a new chat`,
						);
						note(
							`/runbatch: ${name} ran out of context (${first}); new chat with the prompt, same batch.`,
						);
						continue;
					}
					note(
						`/runbatch: stopped, ${name} ran out of context even in a new chat (${first}). The prompt and batch are too big for the model's context; it is still pending.`,
					);
					break;
				}
				if (
					!reply &&
					endedRetryRef.current !== item.path &&
					(isChatEndedError(turnErrors) || isPageFailureError(turnErrors))
				) {
					// The site ended a chat that grew too long, or the page failed.
					// The profile is not spent: same profile, new chat with the
					// prompt, same batch.
					endedRetryRef.current = item.path;
					update(item.path, { status: "pending" });
					promptSentRef.current = null;
					const what = isChatEndedError(turnErrors)
						? "the site ended the chat (too long)"
						: `the page failed (${turnErrors.split("\n")[0]?.slice(0, 120)})`;
					log(`batch ${name}: ${what}; retrying in a new chat`);
					note(
						`/runbatch: ${what} on ${name}; new chat with the prompt on profile ${activeProfile()}, same batch.`,
					);
					continue;
				}
				const wrongNow = reply
					? wrongReplyReason(content, reply, lastReplyRef.current)
					: undefined;
				if (
					rotating() &&
					// No reply at all while rotating: the account is spent even
					// when it reports no meter (a free plan), so try the next.
					(isLimitNotice(reply) || !reply || (wrongNow && spent))
				) {
					// Refused by the site: the batch stays pending and runs on the
					// next profile, in a new chat with the prompt.
					update(item.path, { status: "pending" });
					const firstError = turnErrors.split("\n")[0]?.slice(0, 200) ?? "";
					log(
						`batch ${name} not saved (${isLimitNotice(reply) ? "limit notice" : reply ? wrongNow : `no reply${firstError ? `: ${firstError}` : ""}`}); rotating`,
					);
					if (isLimitNotice(reply)) markRefused(reply);
					else if (!reply) markFailed(firstError);
					else markRefused("");
					continue;
				}
				if (isLimitNotice(reply)) {
					update(item.path, { status: "pending" });
					note(
						`/runbatch: stopped, the usage limit is reached ("${reply.trim()}"). ${name} is still pending; type go once it resets.`,
					);
					break;
				}
				if (!reply) {
					// An empty reply is what a spent daily limit (or a dropped
					// connection) looks like when the site sends no notice text.
					// Stop rather than burn through the rest of the list.
					update(item.path, { status: "pending" });
					note(
						`/runbatch: stopped, ${name} got no reply text (usage limit or connection). It is still pending; type go to try again (after the limit resets).`,
					);
					break;
				}
				const wrong = wrongReplyReason(content, reply, lastReplyRef.current);
				if (wrong) {
					update(item.path, { status: "pending" });
					note(
						`/runbatch: stopped, ${name} not saved: ${wrong}. It is still pending; type go to try again (after the limit resets).`,
					);
					break;
				}
				const out = replyPathFor(item.path);
				try {
					await writeFile(out, `${reply}\n`, "utf8");
					lastReplyRef.current = reply;
					{
						const prof = activeProfile();
						const u = usageRef.current[prof];
						if (u?.refusals || u?.blanks)
							putUsage(prof, { ...u, refusals: 0, blanks: 0 });
					}
					update(item.path, { status: "done", outPath: out });
					note(
						`/runbatch ✓ ${name} → ${path.basename(out)} (${reply.length} chars)${rotating() ? ` · ${activeProfile()} ${describeUsage(usageRef.current[activeProfile()])}` : ""}`,
					);
					done++;
				} catch (e) {
					update(item.path, { status: "error", detail: String(e) });
					note(`/runbatch: ${name} reply not saved: ${String(e)}`);
				}
			}
		} catch (e) {
			note(
				`/runbatch: stopped by an error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
			);
		} finally {
			runningRef.current = false;
			setRunning(false);
			setWaitUntil(null);
			const left = batchesRef.current.filter(
				(b) => b.status === "pending",
			).length;
			note(`/runbatch: ${done} saved this run, ${left} pending.`);
		}
	}, [
		activeProfile,
		input,
		log,
		note,
		putUsage,
		session,
		syncProvider,
		update,
	]);

	/** The tick-box dialog: pick the profiles to rotate and the threshold. */
	const openPicker = useCallback(async () => {
		const pick = input.pickProfiles;
		if (!pick) return;
		let profiles: { name: string; label?: string }[] = [];
		try {
			profiles = listBrowserProfiles().map((x) => ({
				name: x.name,
				label: x.label || x.account,
			}));
		} catch (e) {
			note(`/runbatch: could not read the profiles: ${String(e)}`);
			return;
		}
		const result = await pick({
			profiles,
			rotation: rotationRef.current,
			rotateAt: rotateAtRef.current,
			current: activeProfile(),
			usage: usageRef.current,
			newChatAfterEsc: newChatAfterEscRef.current,
		});
		if (!result) return;
		if (result.newChatAfterEsc !== newChatAfterEscRef.current) {
			setNewChatAfterEsc(result.newChatAfterEsc);
			newChatAfterEscRef.current = result.newChatAfterEsc;
			note(
				result.newChatAfterEsc
					? "/runbatch: go after Esc opens a new chat with the prompt."
					: "/runbatch: go after Esc carries on in the same chat.",
			);
		}
		setRotateAt(result.rotateAt);
		rotateAtRef.current = result.rotateAt;
		setRotation(result.rotation);
		rotationRef.current = result.rotation;
		note(
			result.rotation.length
				? `/runbatch: rotating ${result.rotation.join(" → ")} at ${result.rotateAt}% usage (or a limit notice); when all are spent the run waits for the first reset. Log: ${RUNBATCH_LOG_FILE}`
				: "/runbatch: profile rotation off; the run stays on one profile.",
		);
	}, [activeProfile, input, note]);

	/** `/runbatch [on|off|start|stop|clear|prompt|retry]`. */
	const handleCommand = useCallback(
		(arg: string) => {
			const a = arg.trim().toLowerCase();
			if (a === "off" || (a === "" && enabled)) {
				reset();
				setEnabled(false);
				note(
					"/runbatch: off; prompt and batch list cleared. Messages go to the model as usual.",
				);
				return;
			}
			if (a === "on" || a === "") {
				if (!runningRef.current) reset();
				setEnabled(true);
				input.setChatView();
				note(
					"/runbatch: on. Type or paste the prompt (or drag its .txt), then drag the batch files in and press Enter. Type go to run, /runbatch off to leave.",
				);
				return;
			}
			if (a === "start" || a === "go") {
				void start();
				return;
			}
			if (a === "stop" || a === "pause") {
				stopRef.current = true;
				note("/runbatch: will stop after the current batch.");
				return;
			}
			if (a === "clear" || a === "reset") {
				if (runningRef.current) return note("/runbatch: stop the run first.");
				reset();
				note(
					"/runbatch: prompt and batch list cleared. Paste the prompt, drag the batches in, then go: it opens a new chat.",
				);
				return;
			}
			if (a === "new") {
				if (runningRef.current) return note("/runbatch: stop the run first.");
				promptSentRef.current = null;
				note("/runbatch: the next batch starts a new chat with the prompt.");
				return;
			}
			if (a === "fresh auto") {
				setFreshEvery(null);
				note(
					`/runbatch: auto (one chat${input.verbatim ? "" : `, a new one with the prompt at ${AUTO_FRESH_CONTEXT_RATIO * 100}% context`}).`,
				);
				return;
			}
			const fm = /^fresh(?:\s+(\d+))?$/.exec(a);
			if (fm) {
				const n = fm[1] === undefined ? 1 : Number(fm[1]);
				setFreshEvery(n);
				note(
					n === 0
						? "/runbatch: one chat for the whole run (the prompt is sent once)."
						: `/runbatch: new chat with the prompt every ${n === 1 ? "batch" : `${n} batches`}.`,
				);
				return;
			}
			const em = /^esc(?:\s+(new|same|on|off))?$/.exec(a);
			if (em) {
				const on =
					em[1] === undefined
						? !newChatAfterEscRef.current
						: em[1] === "new" || em[1] === "on";
				setNewChatAfterEsc(on);
				newChatAfterEscRef.current = on;
				note(
					on
						? "/runbatch: go after Esc opens a new chat with the prompt."
						: "/runbatch: go after Esc carries on in the same chat.",
				);
				return;
			}
			const pm = /^profiles?(?:\s+(.*))?$/.exec(a);
			if (pm) {
				const known = listBrowserProfiles().map((x) => x.name);
				const want = (pm[1] ?? "")
					.split(/[\s,]+/)
					.map((x) => x.trim())
					.filter(Boolean);
				if (want.length === 0) {
					if (input.pickProfiles) {
						void openPicker();
						return;
					}
					note(
						rotationRef.current.length
							? `/runbatch: rotating ${rotationRef.current.join(" → ")} at ${rotateAtRef.current}%. /runbatch profiles off stops rotating. Known profiles: ${known.join(", ")}.`
							: `/runbatch: no rotation. /runbatch profiles ${known.join(",")} rotates through them.`,
					);
					return;
				}
				if (want.length === 1 && /^(off|none|clear)$/.test(want[0] as string)) {
					setRotation([]);
					rotationRef.current = [];
					note(
						"/runbatch: profile rotation off; the run stays on one profile.",
					);
					return;
				}
				const unknown = want.filter((x) => !known.includes(x));
				if (unknown.length) {
					note(
						`/runbatch: unknown profile(s) ${unknown.join(", ")}. Known: ${known.join(", ")} (/profile creates one).`,
					);
					return;
				}
				const list = [...new Set(want)];
				setRotation(list);
				rotationRef.current = list;
				note(
					`/runbatch: rotating ${list.join(" → ")}: at ${rotateAtRef.current}% usage (or a limit notice) the next profile takes over in a new chat with the prompt; when all are spent the run waits for the first reset. Log: ${RUNBATCH_LOG_FILE}`,
				);
				return;
			}
			const lm = /^(?:limit|rotate)\s+(\d{1,3})%?$/.exec(a);
			if (lm) {
				const n = Math.max(1, Math.min(100, Number(lm[1])));
				setRotateAt(n);
				rotateAtRef.current = n;
				note(`/runbatch: rotate to the next profile at ${n}% usage.`);
				return;
			}
			if (a === "prompt") {
				setPrompt(null);
				note(
					"/runbatch: prompt cleared; the next text or file you enter becomes the prompt.",
				);
				return;
			}
			if (a === "retry") {
				setBatches((l) =>
					l.map((b) =>
						b.status === "error" ? { ...b, status: "pending" } : b,
					),
				);
				return;
			}
			note(
				"/runbatch on|off|go|stop|clear|new|fresh [N|auto]|esc [new|same]|profiles a,b,c|profiles off|limit N|prompt|retry",
			);
		},
		[enabled, input, note, openPicker, reset, start],
	);

	/** Input submitted while batch mode is on. Returns true when consumed. */
	const handleInput = useCallback(
		(text: string): boolean => {
			if (!enabled) return false;
			const t = text.trim();
			if (!t) return true;
			if (/^(go|start|run)$/i.test(t)) {
				void start();
				return true;
			}
			if (
				/^(clear|reset|off|stop|new|fresh(\s+(\d+|auto))?|esc(\s+(new|same|on|off))?|profiles?(\s+.*)?|limit\s+\d{1,3}%?)$/i.test(
					t,
				)
			) {
				handleCommand(t);
				return true;
			}
			if (runningRef.current) {
				note("/runbatch: a run is in progress. /runbatch stop pauses it.");
				return true;
			}
			const listed = parsePathList(t);
			// Only when every word is a path, so prompt text that happens to
			// contain "." or a folder name is still taken as the prompt.
			const dirs = listed.filter(isDir);
			if (dirs.length > 0 && listed.every((p) => isDir(p) || isFile(p))) {
				const found = dirs.flatMap(unrepliedBatches);
				note(
					found.length
						? `/runbatch: ${found.length} batch file(s) with no reply queued from ${dirs.map((d) => path.basename(d)).join(", ")}.`
						: `/runbatch: every batch in ${dirs.map((d) => path.basename(d)).join(", ")} has a reply.`,
				);
				if (found.length) addBatches(found);
				if (dirs.length === listed.length) return true;
			}
			const paths =
				dirs.length > 0 && listed.every((p) => isDir(p) || isFile(p))
					? listed.filter((p) => !isDir(p))
					: listed;
			const allFiles = paths.length > 0 && paths.every(isFile);
			if (allFiles) {
				if (!promptRef.current && paths.length === 1) {
					const src = paths[0] as string;
					void readFile(src, "utf8").then(
						(body) => setPrompt({ text: body, source: src }),
						(e) => note(`/runbatch: could not read ${src}: ${e}`),
					);
					return true;
				}
				addBatches(paths);
				return true;
			}
			if (paths.length > 0 && paths.some(isFile)) {
				const missing = paths.filter((p) => !isFile(p));
				note(`/runbatch: not found: ${missing.join(", ")}`);
				addBatches(paths.filter(isFile));
				return true;
			}
			setPrompt({ text: t });
			return true;
		},
		[addBatches, enabled, handleCommand, note, start],
	);

	// Esc during a turn pauses the whole run, not just that batch.
	useEffect(() => {
		if (session.abortRequested && runningRef.current) stopRef.current = true;
	}, [session.abortRequested]);

	return {
		enabled,
		prompt,
		batches,
		running,
		freshEvery,
		freshAuto: freshOverride === null,
		rotation,
		usage,
		rotateAt,
		newChatAfterEsc,
		currentProfile,
		waitUntil,
		handleCommand,
		handleInput,
	};
}

export type BatchRunner = ReturnType<typeof useBatchRunner>;
