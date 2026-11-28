import { describe, expect, it } from "vitest";
import { parseClaudeLimitBanner } from "./capture";

describe("parseClaudeLimitBanner", () => {
	const now = new Date(2026, 10, 28, 22, 30).getTime();

	it("reads a free account's warning banner", () => {
		const s = parseClaudeLimitBanner(
			"Over 90% of your 5-hour limit used · Resets at 3:10 AMUpgrade",
			now,
		);
		expect(s?.percent).toBe(90);
		// 3:10 AM is next morning, not this one.
		expect(new Date(s?.resetsAt as string).getTime()).toBe(
			new Date(2026, 10, 29, 3, 10).getTime(),
		);
	});

	it("reads a spent limit as 100%", () => {
		expect(
			parseClaudeLimitBanner("You are out of free messages until 11:00 PM", now)
				?.percent,
		).toBe(100);
	});

	it("ignores a page with no banner", () => {
		expect(parseClaudeLimitBanner("Upgrade", now)).toBeUndefined();
	});
});
