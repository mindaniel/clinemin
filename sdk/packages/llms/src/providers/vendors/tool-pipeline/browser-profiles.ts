import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shutdownLaunchedBrowsers } from "./browser-processes";
import { clineStateFile, readStateFile, writeStateFile } from "./process-file";
import { processGlobal } from "./process-global";

/**
 * Named Chrome profiles for the web providers.
 *
 * Every web provider drives a detached Chrome pinned to a `--user-data-dir`.
 * That directory IS the logged-in account, so one directory means one account
 * per provider. A profile here names an alternative set of those directories,
 * letting the same provider be driven with a different login by selecting a
 * different profile (`/profile` in the CLI).
 *
 * A profile is provider-independent on purpose: selecting "work" points every
 * web provider at its own `work` directory, so one choice switches the whole
 * set rather than needing five separate selections.
 *
 * Two things must vary per profile, not just the directory:
 *   - the user-data-dir, or the two Chromes would fight over one directory;
 *   - the DevTools debug port, or `connectBrowser` would find the OTHER
 *     profile's Chrome already listening and silently drive that instead.
 *
 * `DEFAULT_PROFILE_NAME` keeps the historical layout (`<configDir>/profile`
 * and the provider's stock port) so an existing install stays logged in.
 */

/**
 * Resolved per call rather than once, so a test — or a scripted run that wants
 * its own set of profiles — can point the store elsewhere via
 * `CLINE_BROWSER_PROFILES_FILE` without reloading the module.
 */
function profilesFile(): string {
	return (
		process.env.CLINE_BROWSER_PROFILES_FILE ||
		path.join(os.homedir(), ".cline", "browser-profiles.json")
	);
}

/** The profile every install starts on; maps to the pre-profiles layout. */
export const DEFAULT_PROFILE_NAME = "default";

/**
 * The profile THIS process is on, latched the first time anything asks.
 *
 * The store file holds one `active` name, but it is shared by every running
 * CLI. Without a latch, a `/profile` switch in one terminal silently moves
 * every other terminal's next turn to the new profile — the two terminals then
 * drive the same Chrome, and one terminal's message lands in the other's chat.
 *
 * So the file's `active` is only a *default for new processes*: it is read once
 * here and then frozen. `/profile` re-latches its own process explicitly, which
 * is why a switch still takes effect mid-session in the terminal that ran it.
 *
 * The latch records which store it came from, so pointing
 * `CLINE_BROWSER_PROFILES_FILE` somewhere else (tests, scripted runs) starts
 * over instead of reusing the previous store's answer.
 */
// On `globalThis`, not a module-level `let`: `@cline/llms` is loaded twice in a
// running CLI (see process-global.ts), so `/profile` would otherwise pin the
// copy the slash command sees while the providers read the other one.
const latch = () =>
	processGlobal("browserProfileLatch", () => ({
		profile: undefined as string | undefined,
		file: undefined as string | undefined,
		/** CLI session this process is driving, so `/profile` can re-pin it. */
		sessionId: undefined as string | undefined,
	}));

/**
 * The profile of the turn currently executing, when one has been scoped.
 *
 * The latch above assumes the process that ran `/profile` is the process that
 * drives Chrome. That is false whenever a hub daemon is running: sessions start
 * with `backendMode: "auto"`, so the providers execute in the HUB, which serves
 * every terminal at once. One hub means one latch, latched to whatever the
 * store said the first time any session asked — so two terminals on two
 * profiles both resolved the SAME user-data-dir and the SAME debug port, i.e.
 * one Chrome and one logged-in account. That is the bug this scope fixes.
 *
 * A per-process latch cannot express "this turn is profile A and that turn is
 * profile B" in one process. An async scope can, and it costs the seven
 * providers nothing: they call `resolveActiveProfilePaths()` with no arguments
 * from ~30 places, and every one of those runs inside the scope.
 *
 * On `globalThis` for the usual reason (two copies of `@cline/llms`, see
 * `process-global.ts`): the runtime that opens the scope and the provider that
 * reads it must share one store, or the read always misses.
 */
const profileScope = () =>
	processGlobal("browserProfileScope", () => new AsyncLocalStorage<string>());

/**
 * Run `fn` with `name` as the active profile for everything it awaits.
 *
 * `undefined` runs `fn` unscoped, falling back to the latch — that is the local
 * runtime's case, where the latch is already right.
 */
export function runWithBrowserProfile<T>(
	name: string | undefined,
	fn: () => T,
): T {
	if (!name) return fn();
	return profileScope().run(name, fn);
}

/**
 * Which profile each CLI session is on, for the process that did not choose it.
 *
 * `/profile` runs in the TUI; the provider runs in the hub. The hub needs the
 * answer per session, not per process, so the CLI writes its session's choice
 * here and the runtime reads it back when it opens the scope above. See
 * `process-file.ts`.
 *
 * `{ "01JB...": "minhnq.ctd" }` -- CLI session id to profile name.
 */
const SESSION_PROFILES_FILE = clineStateFile("browser-profile-sessions.json");

/**
 * A CLI that is killed rather than exited never clears its entry, so the file
 * is trimmed on write instead of growing without bound. `JSON.stringify` keeps
 * insertion order, so the oldest keys are the first ones.
 */
const MAX_SESSION_PROFILES = 100;

type SessionProfiles = Record<string, string>;

function readSessionProfiles(): SessionProfiles {
	const parsed = readStateFile<SessionProfiles>(SESSION_PROFILES_FILE);
	if (!parsed || Array.isArray(parsed)) return {};
	const pins: SessionProfiles = {};
	for (const [sessionId, name] of Object.entries(parsed)) {
		if (typeof name === "string" && name) pins[sessionId] = name;
	}
	return pins;
}

function writeSessionProfiles(pins: SessionProfiles): void {
	writeStateFile(
		SESSION_PROFILES_FILE,
		Object.fromEntries(Object.entries(pins).slice(-MAX_SESSION_PROFILES)),
	);
}

/**
 * Record that `sessionId` runs on `name`, and remember the session so a later
 * `/profile` switch in this process can move it without the caller having to
 * pass the id again.
 */
export function pinSessionBrowserProfile(
	sessionId: string,
	name: string,
): void {
	if (!sessionId) return;
	latch().sessionId = sessionId;
	const pins = readSessionProfiles();
	// Delete first so a re-pin moves the session to the end of the file and
	// survives the trim above, rather than ageing out while it is still running.
	delete pins[sessionId];
	pins[sessionId] = name;
	writeSessionProfiles(pins);
}

/** Forget a session's profile (it ended, or is being restarted). */
export function clearSessionBrowserProfile(sessionId: string): void {
	if (!sessionId) return;
	const slot = latch();
	if (slot.sessionId === sessionId) slot.sessionId = undefined;
	const pins = readSessionProfiles();
	if (pins[sessionId] === undefined) return;
	delete pins[sessionId];
	writeSessionProfiles(pins);
}

/** The profile `sessionId` was started on, if the CLI recorded one. */
export function getSessionBrowserProfile(
	sessionId: string | undefined,
): string | undefined {
	if (!sessionId) return undefined;
	return readSessionProfiles()[sessionId];
}

/**
 * Pins this process to `name` for the rest of its life. Call after changing the
 * active profile so the switch applies here without leaking to other terminals.
 */
export function pinBrowserProfile(name: string): void {
	const slot = latch();
	slot.profile = name;
	slot.file = profilesFile();
}

/** Drops the latch so the next read takes the store's `active` again. */
export function resetBrowserProfilePin(): void {
	const slot = latch();
	slot.profile = undefined;
	slot.file = undefined;
}

/**
 * Ports are spaced by this much per profile.
 *
 * The providers' stock ports are consecutive — 9222-9228 for the seven in
 * `WEB_PROVIDER_BROWSERS` — so the step has to be at least as large as that
 * range. A step of 1 would put profile 1's DeepSeek (9222+1) on profile 0's
 * Qwen (9223), and the collision is silent: the second Chrome finds a live
 * DevTools endpoint on the port and attaches to it instead of launching, so
 * two profiles end up on one browser and one logged-in account.
 *
 * 10 leaves room for 3 more providers. Adding a fourth means raising this,
 * which renumbers every non-default profile's ports — harmless in itself
 * (`--user-data-dir` is keyed by profile NAME, not port) but it strands any
 * Chrome already running on an old port until it is closed by hand.
 */
const PORT_STEP = 10;

/**
 * Ports added per Windows session above the console session.
 *
 * DevTools ports belong to the machine, `~/.cline` belongs to the user. On a
 * server with several people signed in over RDP, everyone's DeepSeek resolved
 * 9222. Whoever launched first owned it, and every other user's
 * `connectBrowser` found a live endpoint there and attached: they drove a
 * browser in somebody else's session (invisible to them, so it "looked
 * headless"), on somebody else's login, and `/login` and the Tab toggle acted
 * on a window they could not see. Each session gets its own port range, so
 * that can no longer happen. The console session (and every other OS) keeps
 * the stock ports.
 */
const SESSION_PORT_STEP = 1000;

let cachedSessionShift: number | undefined;

/**
 * Windows session of this process, or undefined when unknown.
 *
 * `name` is "Console" for whoever sits at the machine and "RDP-Tcp#N" for a
 * remote desktop user. The console is NOT always session 1: every sign-out or
 * fast user switch hands out a new id, so after a while the one person on a
 * Home PC sits in session 7 (or 12, ...). Shifting on the id alone moved that
 * user's ports to 15222 while any process whose `tasklist` call failed kept
 * 9222, and the two launched Chrome on one profile on different ports.
 */
function windowsSession(): { name: string; id: number } | undefined {
	try {
		const out = execFileSync(
			"tasklist",
			["/FI", `PID eq ${process.pid}`, "/FO", "CSV", "/NH"],
			{ encoding: "utf8", timeout: 5000, windowsHide: true },
		);
		// "bun.exe","1234","RDP-Tcp#1","3","120,000 K"
		const fields = out.trim().split('","');
		const id = Number(fields[3]);
		if (!Number.isInteger(id) || id < 0) return undefined;
		return { name: fields[2] ?? "", id };
	} catch {
		return undefined;
	}
}

/**
 * How far this session's debug ports sit above the stock ones. Override with
 * CLINE_BROWSER_SESSION_PORT_SHIFT (0 turns it off).
 */
export function sessionPortShift(): number {
	const override = process.env.CLINE_BROWSER_SESSION_PORT_SHIFT;
	if (override !== undefined && override.trim() !== "") {
		const value = Number(override);
		return Number.isInteger(value) && value >= 0 ? value : 0;
	}
	if (cachedSessionShift !== undefined) return cachedSessionShift;
	let shift = 0;
	if (process.platform === "win32") {
		const session = windowsSession();
		// The console keeps the stock ports whatever its id; only remote
		// sessions (which never share a console with it) are moved.
		if (
			session !== undefined &&
			session.id > 1 &&
			session.name.toLowerCase() !== "console"
		) {
			// Keep the highest profile port under 65535.
			shift = ((session.id - 1) % 50) * SESSION_PORT_STEP;
		}
	}
	cachedSessionShift = shift;
	return shift;
}

export interface BrowserProfile {
	name: string;
	/**
	 * Multiplied by `PORT_STEP` and added to each provider's stock debug port.
	 * Stored rather than derived from list order so deleting a profile cannot
	 * renumber the others and strand their running Chromes.
	 */
	portOffset: number;
	createdAt: string;
	/**
	 * The account signed in under this profile, recorded the first time a web
	 * provider sees one (`/login` keeps the email typed on the login page).
	 * Display only: the name stays the directory key, so it is never renamed.
	 */
	account?: string;
	/**
	 * Name the user gave the profile in `/profile`. Display only, like
	 * `account`: renaming `name` would move every provider's Chrome directory
	 * (the logins) and strand any Chrome still running on the old one.
	 */
	label?: string;
	/**
	 * Show the account as the profile's name, following it as it changes (a
	 * masked email becomes the full one after `/login`). `label` wins.
	 */
	autoLabel?: boolean;
	/**
	 * The email each web provider is actually signed in with under this
	 * profile, read from the site after a login or a turn (`providerId` ->
	 * email; DeepSeek's may be masked). `account` is the one the profile is
	 * meant to use; an entry here that differs is a profile mixing accounts.
	 */
	accounts?: Record<string, string>;
}

interface ProfileStore {
	profiles: BrowserProfile[];
	/** What THIS process is on — the latch, not necessarily what the file says. */
	active: string;
	/**
	 * What the file says. Writes that are not themselves a profile switch carry
	 * this back, so adding or forgetting a profile here cannot drag another
	 * terminal's selection along with it.
	 */
	storedActive: string;
}

function defaultStore(): ProfileStore {
	return {
		profiles: [
			{
				name: DEFAULT_PROFILE_NAME,
				portOffset: 0,
				createdAt: new Date().toISOString(),
			},
		],
		active: DEFAULT_PROFILE_NAME,
		storedActive: DEFAULT_PROFILE_NAME,
	};
}

function readStore(): ProfileStore {
	let parsed: Partial<ProfileStore>;
	try {
		parsed = JSON.parse(fs.readFileSync(profilesFile(), "utf-8"));
	} catch {
		const fresh = defaultStore();
		return {
			...fresh,
			active: latchActive(fresh.profiles, fresh.active),
			storedActive: fresh.active,
		};
	}
	const profiles = Array.isArray(parsed.profiles)
		? parsed.profiles.filter(
				(entry): entry is BrowserProfile =>
					typeof entry?.name === "string" && entry.name.length > 0,
			)
		: [];
	// The default profile is implicit: it is what the pre-profiles layout used,
	// so it exists whether or not the file lists it.
	if (!profiles.some((entry) => entry.name === DEFAULT_PROFILE_NAME)) {
		profiles.unshift(defaultStore().profiles[0]);
	}
	const stored =
		typeof parsed.active === "string" &&
		profiles.some((entry) => entry.name === parsed.active)
			? parsed.active
			: DEFAULT_PROFILE_NAME;
	return {
		profiles,
		active: latchActive(profiles, stored),
		storedActive: stored,
	};
}

/**
 * The file's `active` is this process's starting profile, not a live channel
 * other terminals can push changes down. Latch it on first read; after that the
 * only thing that moves this process is `pinBrowserProfile`.
 */
function latchActive(profiles: BrowserProfile[], stored: string): string {
	// A scoped turn answers for itself and leaves the latch alone: the hub runs
	// turns for several terminals, so letting one of them latch the process
	// would hand its profile to the next terminal's turn.
	const scoped = profileScope().getStore();
	if (scoped && profiles.some((entry) => entry.name === scoped)) {
		return scoped;
	}
	const slot = latch();
	const file = profilesFile();
	if (slot.file !== file) {
		slot.profile = undefined;
		slot.file = file;
	}
	// A latched profile that has since been deleted elsewhere is no longer
	// usable, so fall back rather than resolving paths for a dead entry.
	const pinned = slot.profile;
	if (pinned && profiles.some((entry) => entry.name === pinned)) {
		return pinned;
	}
	slot.profile = stored;
	return stored;
}

function writeStore(profiles: BrowserProfile[], active: string): void {
	const file = profilesFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify({ profiles, active }, null, 2)}\n`);
}

/**
 * Profile names become directory names, so keep them to something a filesystem
 * and a shell both handle without quoting.
 */
export function normalizeProfileName(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
}

export function listBrowserProfiles(): BrowserProfile[] {
	return readStore().profiles;
}

export function getActiveBrowserProfile(): string {
	return readStore().active;
}

/** Throws when `name` is not a known profile, so a typo cannot silently no-op. */
export function setActiveBrowserProfile(name: string): void {
	const store = readStore();
	if (!store.profiles.some((entry) => entry.name === name)) {
		throw new Error(`Unknown browser profile "${name}".`);
	}
	writeStore(store.profiles, name);
	const sessionId = latch().sessionId;
	// The file is only the default for processes that start later; this process
	// moves because it pins itself here.
	pinBrowserProfile(name);
	// A TUI process drives one session, so the session it recorded at startup is
	// the one the user just switched. Move that too, or the switch applies only
	// to whatever runs locally and the hub keeps driving the old profile's
	// Chrome for the rest of the session.
	if (sessionId) pinSessionBrowserProfile(sessionId, name);
}

/**
 * Creates the profile if it is new and returns it either way, so calling twice
 * with the same name is not an error — it just selects the existing one.
 */
export function createBrowserProfile(rawName: string): BrowserProfile {
	const name = normalizeProfileName(rawName);
	if (!name) {
		throw new Error("Profile name must contain at least one letter or number.");
	}
	const store = readStore();
	const existing = store.profiles.find((entry) => entry.name === name);
	if (existing) return existing;

	const maxOffset = store.profiles.reduce(
		(max, entry) => Math.max(max, entry.portOffset ?? 0),
		0,
	);
	const created: BrowserProfile = {
		name,
		portOffset: maxOffset + 1,
		createdAt: new Date().toISOString(),
		// Named after its DeepSeek login until the user gives it a name.
		autoLabel: true,
	};
	writeStore([...store.profiles, created], store.storedActive);
	return created;
}

/**
 * Record the account signed in under `name`. Only the first one sticks unless
 * `overwrite` is set, so a profile keeps the email it was first logged in with.
 */
export function setBrowserProfileAccount(
	name: string,
	account: string,
	options: { overwrite?: boolean } = {},
): boolean {
	const value = account.trim();
	if (!value) return false;
	const store = readStore();
	const entry = store.profiles.find((profile) => profile.name === name);
	if (!entry) return false;
	// A masked address (`q***@x.com`, all a provider API may report) gives
	// way to the full one once a login form shows it.
	const upgradesMasked =
		entry.account?.includes("*") === true && !value.includes("*");
	if (entry.account && !options.overwrite && !upgradesMasked) return false;
	if (entry.account === value) return false;
	const profiles = store.profiles.map((profile) =>
		profile.name === name ? { ...profile, account: value } : profile,
	);
	writeStore(profiles, store.storedActive);
	return true;
}

/**
 * True when two addresses can be the same account. Either may be masked the
 * way DeepSeek reports it (`q***@x.com`: each run of `*` stands for at least
 * one character).
 */
export function sameAccountEmail(a: string, b: string): boolean {
	const x = a.trim().toLowerCase();
	const y = b.trim().toLowerCase();
	if (!x || !y) return false;
	if (x === y) return true;
	const fits = (masked: string, full: string) => {
		if (!masked.includes("*") || full.includes("*")) return false;
		const pattern = masked
			.split(/\*+/)
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".+");
		return new RegExp(`^${pattern}$`).test(full);
	};
	return fits(x, y) || fits(y, x);
}

/**
 * The provider whose login names the profile: signing DeepSeek in with
 * another email moves the profile's `account` (and so its auto name) to it.
 */
export const MAIN_ACCOUNT_PROVIDER = "deepseek-web-v2";

/**
 * Record the email `providerId` is signed in with under `name`, as read from
 * the site. Always the live value, so a re-login with another account shows.
 * A masked reading does not replace a full address it matches. The profile's
 * own `account` follows the main provider's login; any other provider only
 * fills it in when it has none yet.
 */
export function setBrowserProfileProviderAccount(
	name: string,
	providerId: string,
	email: string,
): boolean {
	const value = email.trim();
	if (!value) return false;
	const store = readStore();
	const entry = store.profiles.find((profile) => profile.name === name);
	if (!entry) return false;
	const keepsFull = (old: string | undefined) =>
		!!old &&
		value.includes("*") &&
		!old.includes("*") &&
		sameAccountEmail(old, value);
	const old = entry.accounts?.[providerId];
	const nextProvider = old === value || keepsFull(old) ? old : value;
	const main = providerId === MAIN_ACCOUNT_PROVIDER;
	const nextAccount = !entry.account
		? value
		: entry.account === value || keepsFull(entry.account)
			? entry.account
			: main ||
					(entry.account.includes("*") &&
						!value.includes("*") &&
						sameAccountEmail(entry.account, value))
				? value
				: entry.account;
	if (nextProvider === old && nextAccount === entry.account) return false;
	const updated: BrowserProfile = {
		...entry,
		accounts: { ...entry.accounts, [providerId]: nextProvider ?? value },
		account: nextAccount,
	};
	writeStore(
		store.profiles.map((profile) =>
			profile.name === name ? updated : profile,
		),
		store.storedActive,
	);
	return true;
}

/**
 * Forget the recorded logins of `providerIds` under `name` (they were signed
 * out). `clearAccount` also drops the profile's own `account`, so the next
 * login names it afresh.
 */
export function clearBrowserProfileProviderAccounts(
	name: string,
	providerIds: readonly string[],
	options: { clearAccount?: boolean } = {},
): void {
	const store = readStore();
	const entry = store.profiles.find((profile) => profile.name === name);
	if (!entry) return;
	const accounts = { ...entry.accounts };
	for (const id of providerIds) delete accounts[id];
	const { accounts: _accounts, account: _account, ...rest } = entry;
	const updated: BrowserProfile = {
		...rest,
		...(!options.clearAccount && entry.account !== undefined
			? { account: entry.account }
			: {}),
		...(Object.keys(accounts).length ? { accounts } : {}),
	};
	writeStore(
		store.profiles.map((profile) =>
			profile.name === name ? updated : profile,
		),
		store.storedActive,
	);
}

/**
 * Set or clear (`undefined`) the name `/profile` shows for `name`. `"auto"`
 * names it after its account instead. Throws for an unknown profile.
 */
export function setBrowserProfileLabel(
	name: string,
	label: string | undefined | "auto",
): BrowserProfile {
	const store = readStore();
	const entry = store.profiles.find((profile) => profile.name === name);
	if (!entry) throw new Error(`Unknown browser profile "${name}".`);
	const { label: _label, autoLabel: _auto, ...rest } = entry;
	const trimmed = label === "auto" ? undefined : label?.trim().slice(0, 60);
	const updated: BrowserProfile = {
		...rest,
		...(trimmed ? { label: trimmed } : {}),
		...(label === "auto" ? { autoLabel: true } : {}),
	};
	writeStore(
		store.profiles.map((profile) =>
			profile.name === name ? updated : profile,
		),
		store.storedActive,
	);
	return updated;
}

/** What the user calls the profile: its label, its account if auto, else its name. */
export function browserProfileDisplayName(
	profile: Pick<BrowserProfile, "name" | "account" | "label" | "autoLabel">,
): string {
	return (
		profile.label ||
		(profile.autoLabel && profile.account ? profile.account : profile.name)
	);
}

/** `display name (account)` when an account is known and not already shown. */
export function describeBrowserProfile(
	profile: Pick<BrowserProfile, "name" | "account" | "label" | "autoLabel">,
): string {
	const shown = browserProfileDisplayName(profile);
	return profile.account && profile.account !== shown
		? `${shown} (${profile.account})`
		: shown;
}

/**
 * Forgets the profile. The Chrome user-data directories are left on disk: they
 * hold real logins, and deleting a list entry should not silently sign the user
 * out of five services. Selecting the name again reuses them.
 */
export function deleteBrowserProfile(name: string): void {
	if (name === DEFAULT_PROFILE_NAME) {
		throw new Error("The default profile cannot be deleted.");
	}
	const store = readStore();
	const profiles = store.profiles.filter((entry) => entry.name !== name);
	writeStore(
		profiles,
		store.storedActive === name ? DEFAULT_PROFILE_NAME : store.storedActive,
	);
	// Deleting the profile this process is on leaves it with nothing to resolve,
	// so move it home; other terminals keep their own selection.
	if (store.active === name) {
		const sessionId = latch().sessionId;
		pinBrowserProfile(DEFAULT_PROFILE_NAME);
		if (sessionId) {
			pinSessionBrowserProfile(sessionId, DEFAULT_PROFILE_NAME);
		}
	}
}

export interface ResolvedProfilePaths {
	profileName: string;
	/** Value for Chrome's `--user-data-dir`. */
	profileDir: string;
	/** Provider debug port, shifted so two profiles never share one browser. */
	debugPort: number;
	/**
	 * Per-profile chat registry. Chat ids belong to the account that created
	 * them, so a profile switch must not offer the other account's chats.
	 */
	chatsFile: string;
}

/**
 * Where the active profile puts one provider's browser state.
 *
 * `configDir` is the provider's `~/.cline/<provider>` directory and
 * `defaultDebugPort` its stock port. On the default profile both come back
 * exactly as they were before profiles existed.
 */
/**
 * Every browser-driven provider, with the debug port it uses on the default
 * profile.
 *
 * The ports live on the providers themselves; this table repeats them because
 * resetting a profile has to reach all seven directories at once, and importing
 * seven provider modules to read one constant each would drag their Chrome
 * launch machinery in with it. `browser-profiles.reset.test.ts` reads the
 * provider sources and fails if the two ever disagree, so the copy cannot rot
 * silently.
 */
export const WEB_PROVIDER_BROWSERS = [
	{ providerId: "deepseek-web-v2", defaultDebugPort: 9222 },
	{ providerId: "qwen-web", defaultDebugPort: 9223 },
	{ providerId: "chatgpt-web", defaultDebugPort: 9224 },
	{ providerId: "claude-web", defaultDebugPort: 9225 },
	{ providerId: "gemini-web", defaultDebugPort: 9226 },
	{ providerId: "kimi-web", defaultDebugPort: 9227 },
	{ providerId: "grok-web", defaultDebugPort: 9228 },
	{ providerId: "copilot-web", defaultDebugPort: 9229 },
] as const;

/** Where one provider keeps its browser state under a NAMED profile. */
export interface ProfileBrowserTarget extends ResolvedProfilePaths {
	providerId: string;
}

function profileConfigDir(providerId: string): string {
	return path.join(os.homedir(), ".cline", providerId);
}

/**
 * Resolve one provider's paths for `name`, whether or not it is active.
 *
 * `resolveActiveProfilePaths` answers for the profile this process is on, which
 * is the right question at turn time and the wrong one for `/profile`, where
 * the user is pointing at a row that is usually NOT the active profile.
 */
export function resolveProfilePaths(
	name: string,
	configDir: string,
	defaultDebugPort: number,
): ResolvedProfilePaths {
	if (name === DEFAULT_PROFILE_NAME) {
		return {
			profileName: name,
			profileDir: path.join(configDir, "profile"),
			debugPort: defaultDebugPort + sessionPortShift(),
			chatsFile: path.join(configDir, "chats.json"),
		};
	}
	const store = readStore();
	const entry = store.profiles.find((profile) => profile.name === name);
	const base = path.join(configDir, "profiles", name);
	return {
		profileName: name,
		profileDir: path.join(base, "profile"),
		debugPort:
			defaultDebugPort +
			sessionPortShift() +
			(entry?.portOffset ?? 0) * PORT_STEP,
		chatsFile: path.join(base, "chats.json"),
	};
}

/** Every provider's browser state for `name`. */
export function listProfileBrowserTargets(
	name: string,
): ProfileBrowserTarget[] {
	return WEB_PROVIDER_BROWSERS.map((browser) => ({
		providerId: browser.providerId,
		...resolveProfilePaths(
			name,
			profileConfigDir(browser.providerId),
			browser.defaultDebugPort,
		),
	}));
}

/** Is something still listening on this provider's DevTools port? */
async function isDebugPortUp(port: number): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: AbortSignal.timeout(600),
		});
		return response.ok;
	} catch {
		return false;
	}
}

export interface ProfileResetResult {
	/** Directories and files actually removed. */
	removed: string[];
	/** Providers whose browser for this profile was closed first. */
	closed: string[];
	/**
	 * Providers left alone because their Chrome was still listening. Deleting a
	 * live `--user-data-dir` does not sign the user out — Chrome holds the
	 * profile in memory, rewrites parts of it, and the next launch comes back on
	 * a half-written directory.
	 */
	busy: { providerId: string; debugPort: number }[];
}

/**
 * Sign a profile out of every web provider by deleting its Chrome directories.
 *
 * The `--user-data-dir` IS the login, so this is the only way to clear cookies
 * short of doing it inside each browser by hand. It is deliberately separate
 * from `deleteBrowserProfile`, which only forgets the list entry: one is "I do
 * not use this profile any more", the other is "sign me out".
 *
 * Browsers this process launched are closed first. One the user started
 * themselves is not ours to kill, so its provider is reported as busy and its
 * directory is left intact rather than corrupted.
 */
export async function resetBrowserProfileData(
	name: string,
	options: { includeChats?: boolean; providers?: readonly string[] } = {},
): Promise<ProfileResetResult> {
	await shutdownLaunchedBrowsers();

	const removed: string[] = [];
	const closed: string[] = [];
	const busy: ProfileResetResult["busy"] = [];
	const only = options.providers ? new Set(options.providers) : undefined;
	const targets = listProfileBrowserTargets(name).filter(
		(target) => !only || only.has(target.providerId),
	);

	for (const target of targets) {
		if (await isDebugPortUp(target.debugPort)) {
			// A Chrome another process launched (the hub, or /login) on this
			// profile's own directory is ours to close: its DevToolsActivePort
			// file names the port. Anything else on the port is left alone.
			if (
				ownsDebugPort(target.profileDir, target.debugPort) &&
				(await closeDebugPortBrowser(target.debugPort))
			) {
				closed.push(target.providerId);
			} else {
				busy.push({
					providerId: target.providerId,
					debugPort: target.debugPort,
				});
				continue;
			}
		}
		for (const victim of [
			target.profileDir,
			...(options.includeChats ? [target.chatsFile] : []),
		]) {
			if (!fs.existsSync(victim)) continue;
			fs.rmSync(victim, { recursive: true, force: true });
			removed.push(victim);
		}
	}

	const busyIds = new Set(busy.map((entry) => entry.providerId));
	const cleared = targets
		.map((target) => target.providerId)
		.filter((id) => !busyIds.has(id));
	const all =
		!only || WEB_PROVIDER_BROWSERS.every((b) => only.has(b.providerId));
	clearBrowserProfileProviderAccounts(name, cleared, {
		clearAccount:
			(all && busy.length === 0) || cleared.includes(MAIN_ACCOUNT_PROVIDER),
	});
	return { removed, closed, busy };
}

/** Does the Chrome on `port` use `profileDir`? Chrome writes the port there. */
function ownsDebugPort(profileDir: string, port: number): boolean {
	try {
		const first = fs
			.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8")
			.split(/\r?\n/)[0];
		return Number(first) === port;
	} catch {
		return false;
	}
}

/** Ask the Chrome on `port` to quit and wait until the port is free. */
async function closeDebugPortBrowser(port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
			signal: AbortSignal.timeout(800),
		});
		const body = (await res.json()) as Record<string, unknown>;
		const wsUrl = String(body.webSocketDebuggerUrl ?? "");
		if (!wsUrl) return false;
		await new Promise<void>((resolve) => {
			const done = setTimeout(resolve, 3_000);
			try {
				const ws = new WebSocket(wsUrl);
				ws.onopen = () =>
					ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
				ws.onclose = () => {
					clearTimeout(done);
					resolve();
				};
				ws.onerror = () => {
					clearTimeout(done);
					resolve();
				};
			} catch {
				clearTimeout(done);
				resolve();
			}
		});
	} catch {
		return false;
	}
	for (let i = 0; i < 20; i++) {
		if (!(await isDebugPortUp(port))) {
			// Chrome lets go of its files a moment after the port closes.
			await new Promise((r) => setTimeout(r, 700));
			return true;
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

export function resolveActiveProfilePaths(
	configDir: string,
	defaultDebugPort: number,
): ResolvedProfilePaths {
	const store = readStore();
	const active =
		store.profiles.find((entry) => entry.name === store.active) ??
		store.profiles[0];

	if (active.name === DEFAULT_PROFILE_NAME) {
		return {
			profileName: active.name,
			profileDir: path.join(configDir, "profile"),
			debugPort: defaultDebugPort + sessionPortShift(),
			chatsFile: path.join(configDir, "chats.json"),
		};
	}
	const base = path.join(configDir, "profiles", active.name);
	return {
		profileName: active.name,
		profileDir: path.join(base, "profile"),
		debugPort:
			defaultDebugPort +
			sessionPortShift() +
			(active.portOffset ?? 0) * PORT_STEP,
		chatsFile: path.join(base, "chats.json"),
	};
}

/**
 * Apply the active profile's port offset to a base debug port.
 *
 * Every provider resolves its port as "env var, else config.json, else the
 * stock default". `resolveActiveProfilePaths().debugPort` was only ever the
 * LAST of those, so a `debugPort` written into `~/.cline/<provider>/config.json`
 * won outright and the profile offset was never applied: two profiles resolved
 * the same port, the second found Chrome already listening there and attached
 * to it, and both sessions drove one browser and one logged-in account. The
 * user-data-dir still differed, so the second profile's directory was simply
 * never used.
 *
 * The offset is a property of the profile, not of the default port, so it has
 * to be applied on top of whichever base the provider picked. Providers call
 * this instead of falling back to `profile.debugPort`.
 */
export function resolveProfileDebugPort(basePort: number): number {
	const store = readStore();
	const active =
		store.profiles.find((entry) => entry.name === store.active) ??
		store.profiles[0];
	return basePort + sessionPortShift() + (active?.portOffset ?? 0) * PORT_STEP;
}
