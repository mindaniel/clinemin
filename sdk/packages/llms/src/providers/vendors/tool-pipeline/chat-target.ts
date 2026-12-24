/**
 * Chat routing override for the browser-driven web providers.
 *
 * These providers normally pick which web chat to send to by hashing the
 * conversation's first user message (`chatKeyFromPrompt`): same first message,
 * same key, same chat. That works for ordinary turns, where the prompt really
 * is the ongoing conversation.
 *
 * Compaction is the exception. It sends a standalone "summarize what we've
 * discussed" request, whose text hashes to a key of its own — so the provider
 * would open a fresh, empty chat and the model would answer that it has no
 * history to summarize, which is the opposite of what compaction needs. Trying
 * to make the hash line up (by prepending the original first message) is
 * fragile: any drift between the stored message and the one actually sent
 * silently misroutes the request.
 *
 * So instead of matching by hash, compaction says explicitly: send the next
 * request to whatever chat the last real turn used.
 *
 * ## The whole /compact hand-off, end to end
 *
 * Three stages, each in a different package. All three must work or the
 * summary is silently lost — which is what made this fiddly to debug.
 *
 *  1. ASK THE OLD CHAT (core -> llms)
 *     `runStatefulWebChatCompaction` (core/extensions/context/agentic-compaction.ts)
 *     calls `generateSummary({ reuseActiveChat: true })`, which arms
 *     `useLastChatForNextCall()` here. The provider then sends the summarize
 *     request into the chat that holds the real history instead of deriving a
 *     chat from the request's own text. Without this the request opens an empty
 *     chat and the model answers "there's nothing to summarize".
 *
 *  2. KEEP THE SUMMARY (cli)
 *     The summary comes back as a `compaction_summary` message ("Context
 *     summary: ..."), stored in a `SessionCompactionState` and applied by
 *     restarting the session. The restart MUST pass the full canonical
 *     transcript: `projectSessionCompactionState` refuses to project unless at
 *     least `source_message_count` source messages are present, and a failed
 *     projection drops the summary without an error. See the restart call in
 *     apps/cli/src/runtime/interactive/session-runtime.ts.
 *
 *  3. SEED THE NEW CHAT (llms)
 *     The summary is now the conversation's first user message, so the chat key
 *     changes and the next turn opens a fresh web chat. `buildPrompt` is called
 *     with `preserveCompactionContext = isNewChat`, which keeps that leading
 *     summary in the prompt (`buildLeanConversation` drops it on later turns,
 *     since by then the web chat holds it server-side).
 *
 * Auto-compaction runs the same three stages; it just triggers on a token
 * threshold rather than on the `/compact` command.
 *
 * ## Adding another web provider
 *
 * Wire the provider into stages 1 and 3 (stage 2 is provider-agnostic):
 *
 *   - Add its id to `isStatefulWebChatProvider`
 *     (core/extensions/context/compaction-shared.ts) so compaction takes this
 *     path at all rather than the generic transcript-replay one.
 *   - In its completion function, replace the bare `chatKeyFromPrompt(...)`
 *     with the override-aware pair, passing its own provider id:
 *
 *         const routedChatKey = consumeChatKeyOverride("<provider-id>");
 *         const chatKey = routedChatKey ?? chatKeyFromPrompt(options.prompt);
 *         if (!routedChatKey) recordActiveChatKey("<provider-id>", chatKey);
 *
 *   - Make sure its prompt builder keeps the leading `Context summary:` message
 *     when it is opening a fresh chat (deepseek-web-v2's
 *     `buildLeanConversation` is the reference implementation; qwen-web reuses
 *     it directly).
 *
 * Keys are tracked per provider id, so two web providers used in one session
 * never route into each other's chats.
 *
 * ## Sticky `/findchat` bindings
 *
 * The hash works as long as the CLI conversation and the web chat were created
 * together. Resuming an old CLI session from `/history` and wanting it to talk
 * to a specific existing web chat is the case it cannot express — so `/findchat`
 * pins the pair explicitly: `bindChatKey(providerId, chatKey, sessionId)` makes
 * every subsequent turn of that CLI session go to that chat, hash ignored.
 * Pins are per CLI session: other sessions on the same provider, including the
 * fresh one `/clear` starts, keep hashing to their own chats.
 *
 * The binding is one-to-one. Binding a web chat that another CLI session
 * already claimed takes it over; the CLI side (apps/cli/src/utils/chat-binding.ts)
 * drops the loser's record so two sessions never write into one chat.
 *
 * Compaction deliberately moves the conversation into a FRESH web chat, so a
 * binding must not survive it — the CLI clears it as part of the compaction
 * restart. Re-run `/findchat` afterwards to pin the new session to a chat.
 */

import { getCurrentCliSessionId } from "./cli-session-scope";
import { clineStateFile, readStateFile, writeStateFile } from "./process-file";
import { processGlobal } from "./process-global";

/**
 * Where `/findchat` pins are written so the OTHER PROCESS can read them.
 *
 * `/findchat` runs in the CLI process; the provider that has to honour the pin
 * usually runs in the hub daemon (`backendMode: "auto"` prefers a running hub).
 * `globalThis` does not cross that boundary, so the in-memory binding below was
 * invisible to the provider and every pinned turn still hashed its way into a
 * brand-new web chat. See `process-file.ts`.
 *
 * Keyed by provider id, then by CLI session id. One hub serves every terminal,
 * so a pin keyed by provider alone captured every session on that provider: a
 * terminal resuming a pinned old session re-pinned the file, and a fresh chat
 * in another terminal (or the same one after `/clear`) went into the old chat.
 *
 * `{ "chatgpt-web": { "1787775431786_af60e": "b92d63df78076b1340c03089" } }`
 *
 * The old flat layout (`{ "chatgpt-web": "<chatKey>" }`) is ignored: a pin with
 * no session behind it is exactly the leak this layout removes.
 */
const PINS_FILE = clineStateFile("chat-pins.json");

/** Pins kept per provider; older sessions' pins are dropped first. */
const MAX_PINS_PER_PROVIDER = 50;

type PinsFile = Record<string, Record<string, string>>;

function readPins(): PinsFile {
	const parsed = readStateFile<Record<string, unknown>>(PINS_FILE);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const pins: PinsFile = {};
	for (const [providerId, bySession] of Object.entries(parsed)) {
		if (!bySession || typeof bySession !== "object" || Array.isArray(bySession))
			continue;
		const entries: Record<string, string> = {};
		for (const [sessionId, chatKey] of Object.entries(bySession)) {
			if (typeof chatKey === "string" && chatKey) entries[sessionId] = chatKey;
		}
		if (Object.keys(entries).length > 0) pins[providerId] = entries;
	}
	return pins;
}

type ActiveKeysFile = Record<string, string>;

/**
 * Where the last ordinary turn's chat key is written so the OTHER PROCESS can
 * read it. Ordinary turns run in the hub daemon, but a manual `/compact` builds
 * its own handler in the CLI process — whose in-memory map is empty. Without
 * this file the armed override found no chat, the summarize request hashed its
 * way into a brand-new empty chat, and the model's "nothing to summarize" reply
 * was stored as the summary.
 *
 * `{ "deepseek-web-v2": "b92d63df78076b1340c03089" }` -- provider id to chat key.
 */
const ACTIVE_FILE = clineStateFile("chat-active.json");

function readActiveKeys(): ActiveKeysFile {
	const parsed = readStateFile<ActiveKeysFile>(ACTIVE_FILE);
	if (!parsed || Array.isArray(parsed)) return {};
	const keys: ActiveKeysFile = {};
	for (const [providerId, chatKey] of Object.entries(parsed)) {
		if (typeof chatKey === "string" && chatKey) keys[providerId] = chatKey;
	}
	return keys;
}

// Process-wide so every copy of `@cline/llms` in the process shares one view of
// which chat is active; see `process-global.ts`.
const state = () =>
	processGlobal("chatTarget", () => ({
		/** chatKey of the most recent ordinary turn, per provider id. */
		lastActiveChatKeys: new Map<string, string>(),
		/** Set when the next call must reuse the last chat instead of hashing. */
		reuseLastChat: false,
		/** Sticky `/findchat` binding, per `pinSlot(provider, session)`. */
		boundChatKeys: new Map<string, string>(),
	}));

/**
 * The chat this process last routed an ordinary turn to, if any. Providers use
 * it to keep a running conversation on its own chat when the prompt hash alone
 * cannot tell two conversations apart.
 */
export function getActiveChatKey(providerId: string): string | undefined {
	return state().lastActiveChatKeys.get(providerId);
}

/** Record the chat an ordinary turn just used (in memory and on disk). */
export function recordActiveChatKey(providerId: string, chatKey: string): void {
	state().lastActiveChatKeys.set(providerId, chatKey);
	const keys = readActiveKeys();
	if (keys[providerId] !== chatKey) {
		writeStateFile(ACTIVE_FILE, { ...keys, [providerId]: chatKey });
	}
}

/**
 * The last ordinary turn's chat across processes: the file wins (the hub
 * writes it every turn), the in-memory map is the fallback for when the file
 * could not be written.
 */
function lastChatKeyAnyProcess(providerId: string): string | undefined {
	return (
		readActiveKeys()[providerId] ?? state().lastActiveChatKeys.get(providerId)
	);
}

/**
 * Route the next web-provider request into the chat the last ordinary turn
 * used, instead of deriving a chat from the request's own text.
 */
export function useLastChatForNextCall(): void {
	state().reuseLastChat = true;
}

/**
 * Resolve the chat key for a call. Returns the last active chat when the
 * override is armed (consuming it), otherwise `undefined` so the caller falls
 * back to hashing the prompt as usual.
 */
export function consumeChatKeyOverride(providerId: string): string | undefined {
	const slot = state();
	if (!slot.reuseLastChat) {
		return undefined;
	}
	slot.reuseLastChat = false;
	const chatKey = lastChatKeyAnyProcess(providerId);
	if (!chatKey) {
		// Falling back to the prompt hash here would open an empty chat and
		// store the model's "nothing to summarize" reply as the summary.
		throw new Error(
			`Cannot compact: no active ${providerId} chat found. Send a message first, then compact.`,
		);
	}
	return chatKey;
}

/** Drop a pending override (e.g. compaction bailed before sending). */
export function clearChatKeyOverride(): void {
	state().reuseLastChat = false;
}

/** In-memory slot for a pin: provider and CLI session together. */
function pinSlot(providerId: string, sessionId: string | undefined): string {
	return `${providerId}\u0000${sessionId ?? ""}`;
}

/**
 * Pin a CLI session's turns to one web chat, ignoring the prompt hash (see
 * "Sticky `/findchat` bindings" above). Replaces any existing binding of that
 * session on the provider; other sessions keep theirs.
 *
 * `sessionId` defaults to the CLI session of the current run. The CLI calls
 * this outside any run, so it passes the id explicitly.
 */
export function bindChatKey(
	providerId: string,
	chatKey: string,
	sessionId: string | undefined = getCurrentCliSessionId(),
): void {
	state().boundChatKeys.set(pinSlot(providerId, sessionId), chatKey);
	if (!sessionId) return;
	const pins = readPins();
	const bySession = { ...(pins[providerId] ?? {}) };
	// Delete first so a re-pin moves to the end and survives the trim.
	delete bySession[sessionId];
	bySession[sessionId] = chatKey;
	pins[providerId] = Object.fromEntries(
		Object.entries(bySession).slice(-MAX_PINS_PER_PROVIDER),
	);
	writeStateFile(PINS_FILE, pins);
}

/** Drop a session's sticky binding, returning it to hash-derived routing. */
export function clearChatKeyBinding(
	providerId: string,
	sessionId: string | undefined = getCurrentCliSessionId(),
): void {
	state().boundChatKeys.delete(pinSlot(providerId, sessionId));
	if (!sessionId) return;
	const pins = readPins();
	if (pins[providerId]?.[sessionId] === undefined) return;
	delete pins[providerId][sessionId];
	if (Object.keys(pins[providerId]).length === 0) delete pins[providerId];
	writeStateFile(PINS_FILE, pins);
}

/**
 * The sticky binding `/findchat` set for this CLI session, if any.
 *
 * The pin file wins, and is re-read every turn. `/findchat` runs in the CLI
 * process while the provider usually runs in the hub daemon, so the in-memory
 * map is only ever populated on one side of that boundary; and caching the file
 * value would leave a hub-side session honouring a pin the CLI had already
 * dropped (session switch, compaction). The map stays as the fallback for when
 * the file cannot be written.
 */
export function getBoundChatKey(
	providerId: string,
	sessionId: string | undefined = getCurrentCliSessionId(),
): string | undefined {
	const fromFile = sessionId ? readPins()[providerId]?.[sessionId] : undefined;
	return fromFile ?? state().boundChatKeys.get(pinSlot(providerId, sessionId));
}

/**
 * The single entry point a provider uses to decide which web chat a call goes
 * to. Precedence, highest first:
 *
 *  1. The one-shot compaction override (`useLastChatForNextCall`), which must
 *     win so a summarize request reaches the chat holding the real history.
 *  2. A sticky `/findchat` binding for this CLI session.
 *  3. `deriveFromPrompt()` — the usual hash of the conversation's first user
 *     message.
 *
 * Also records the resolved key as the provider's last active chat, EXCEPT when
 * it came from the one-shot override: a compaction request is not an ordinary
 * turn, and letting it overwrite the last-active key would leave the next
 * compaction pointing at itself.
 */
export function resolveChatKey(
	providerId: string,
	deriveFromPrompt: () => string,
): string {
	const routed = consumeChatKeyOverride(providerId);
	if (routed) {
		return routed;
	}
	const chatKey = getBoundChatKey(providerId) ?? deriveFromPrompt();
	recordActiveChatKey(providerId, chatKey);
	return chatKey;
}
