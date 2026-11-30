import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_IDLE_CLOSE_MS,
	idleCloseMs,
	idlePorts,
	isOwnBrowserPort,
	touchBrowser,
} from "./browser-idle";
import { withBrowserLock } from "./browser-lock";

afterEach(() => {
	delete process.env.CLINE_BROWSER_IDLE_CLOSE_MINUTES;
});

describe("browser idle close", () => {
	it("reads the idle time from the environment, 0 turning it off", () => {
		expect(idleCloseMs()).toBe(DEFAULT_IDLE_CLOSE_MS);
		process.env.CLINE_BROWSER_IDLE_CLOSE_MINUTES = "5";
		expect(idleCloseMs()).toBe(5 * 60_000);
		process.env.CLINE_BROWSER_IDLE_CLOSE_MINUTES = "0";
		expect(idleCloseMs()).toBe(0);
		expect(idlePorts(Date.now() + 10 ** 9)).toEqual([]);
	});

	it("never closes a stock-port browser it did not launch", () => {
		expect(isOwnBrowserPort(9222)).toBe(false);
		expect(isOwnBrowserPort(9232)).toBe(false);
		expect(isOwnBrowserPort(11225)).toBe(true);
	});

	it("lists a profile browser once it is idle, and not while a turn holds it", async () => {
		const t = 5_000_000;
		touchBrowser("test-web", 11299, t);
		touchBrowser("test-web", 9299, t);
		expect(idlePorts(t + 60_000, 10 * 60_000)).not.toContain(11299);
		expect(idlePorts(t + 11 * 60_000, 10 * 60_000)).toContain(11299);
		// A stock-range port someone else owns stays.
		expect(idlePorts(t + 11 * 60_000, 10 * 60_000)).not.toContain(9229);
		let inside: number[] = [];
		await withBrowserLock("test-web:11299", undefined, async () => {
			inside = idlePorts(t + 11 * 60_000, 10 * 60_000);
		});
		expect(inside).not.toContain(11299);
	});
});
