/**
 * Closing browsers nobody is using, and restarting one whose page froze.
 *
 * Idle close. A /runbatch rotation leaves the old profile's browser open for
 * hours until its usage resets. Coming back to it, its page could stop
 * answering CDP: the prompt turn failed with "the page stopped responding",
 * and the batches that followed went into a chat that never got the prompt.
 * A browser no provider has used for `idleCloseMs()` is now closed, so the
 * next turn launches it fresh. Logins and cookies stay in the profile.
 *
 * Restart on a frozen page. When a turn fails because the page stopped
 * answering, `requestBrowserRestart` marks the port and the next connect
 * closes that browser first, rather than reattaching to the frozen page.
 *
 * Only clinemin's own browsers are closed: ones this process launched, or
 * ones on a shifted profile port (`sessionPortShift`). A browser on a stock
 * port that something else started (yf43 drives 9222) is never touched.
 */

import { isBrowserBusy } from "./browser-lock";
import {
	listLaunchedBrowsers,
	unregisterLaunchedBrowser,
} from "./browser-processes";
import { closeBrowser, readBrowserVersion } from "./browser-visibility";
import { dropPooledCdp } from "./cdp-pool";
import { processGlobal } from "./process-global";

/** Stock debug ports of the web providers (9222-9229). */
const STOCK_PORTS = { max: 9229 };

/** Default idle time before a browser is closed: 15 minutes. */
export const DEFAULT_IDLE_CLOSE_MS = 15 * 60_000;

/**
 * Idle time before a browser is closed. `CLINE_BROWSER_IDLE_CLOSE_MINUTES`
 * overrides it; 0 turns idle closing off.
 */
export function idleCloseMs(): number {
	const raw = process.env.CLINE_BROWSER_IDLE_CLOSE_MINUTES;
	if (raw !== undefined && raw.trim() !== "") {
		const minutes = Number(raw);
		if (Number.isFinite(minutes) && minutes >= 0) return minutes * 60_000;
	}
	return DEFAULT_IDLE_CLOSE_MS;
}

const SWEEP_MS = 60_000;

interface IdleState {
	/** Port → last time a provider connected to it. */
	lastUse: Map<number, number>;
	/** Port → providers that used it, to drop their pooled connections. */
	providers: Map<number, Set<string>>;
	/** Ports whose page froze: closed before the next connect. */
	restart: Set<number>;
	sweeper?: ReturnType<typeof setInterval>;
}

const state = () =>
	processGlobal<IdleState>("browserIdle", () => ({
		lastUse: new Map(),
		providers: new Map(),
		restart: new Set(),
	}));

/** Record a provider connecting to `port`, and start the idle sweep. */
export function touchBrowser(
	providerId: string,
	port: number,
	now: number = Date.now(),
): void {
	const s = state();
	s.lastUse.set(port, now);
	let set = s.providers.get(port);
	if (!set) {
		set = new Set();
		s.providers.set(port, set);
	}
	set.add(providerId);
	if (!s.sweeper && idleCloseMs() > 0) {
		s.sweeper = setInterval(() => {
			void closeIdleBrowsers();
		}, SWEEP_MS);
		s.sweeper.unref?.();
	}
}

function busy(port: number): boolean {
	for (const providerId of state().providers.get(port) ?? []) {
		if (isBrowserBusy(`${providerId}:${port}`) || isBrowserBusy(providerId)) {
			return true;
		}
	}
	return false;
}

function ownedPid(port: number): number | undefined {
	return listLaunchedBrowsers().find((b) => b.debugPort === port)?.pid;
}

/** Whether clinemin may close the browser on `port`. */
export function isOwnBrowserPort(port: number): boolean {
	if (ownedPid(port) !== undefined) return true;
	// Profile ports sit at least 2000 above the stock ones (11223, 11225...).
	return port > STOCK_PORTS.max + 1000;
}

/** Ports idle for `idleMs` or more, not busy, and ours to close. */
export function idlePorts(
	now: number = Date.now(),
	idleMs: number = idleCloseMs(),
): number[] {
	if (idleMs <= 0) return [];
	const out: number[] = [];
	for (const [port, at] of state().lastUse) {
		if (now - at < idleMs) continue;
		if (busy(port) || !isOwnBrowserPort(port)) continue;
		out.push(port);
	}
	return out;
}

/** Close the browser on `port` and forget the connections to it. */
async function closePort(port: number): Promise<void> {
	const s = state();
	for (const providerId of s.providers.get(port) ?? []) {
		dropPooledCdp(providerId, port);
	}
	const version = await readBrowserVersion(port);
	if (version?.wsUrl) await closeBrowser(port, version.wsUrl);
	const pid = ownedPid(port);
	if (pid !== undefined) unregisterLaunchedBrowser(pid);
}

/** Close every browser idle past the limit. Never throws. */
export async function closeIdleBrowsers(
	now: number = Date.now(),
): Promise<number[]> {
	const ports = idlePorts(now);
	for (const port of ports) {
		state().lastUse.delete(port);
		try {
			await closePort(port);
		} catch {
			// Already gone, or it refused: the next connect handles either.
		}
	}
	return ports;
}

/** Mark `port`'s browser as frozen: the next connect closes it first. */
export function requestBrowserRestart(port: number): void {
	if (isOwnBrowserPort(port)) state().restart.add(port);
}

/**
 * Call before reusing a pooled connection. Closes the browser on `port` when
 * a turn found its page frozen. True when it was closed.
 */
export async function restartBrowserIfRequested(
	port: number,
): Promise<boolean> {
	const s = state();
	if (!s.restart.delete(port)) return false;
	try {
		await closePort(port);
	} catch {
		// Not running any more: the connect launches it.
	}
	return true;
}
