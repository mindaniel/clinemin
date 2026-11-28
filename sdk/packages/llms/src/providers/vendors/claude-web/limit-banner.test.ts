import { describe, expect, it } from "vitest";
import {
	parseClaudeLimitBanner,
	parseStoredClaudeLimit,
	spentLimitNotice,
} from "./capture";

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

describe("parseStoredClaudeLimit", () => {
	const raw = JSON.stringify({
		resetsAt: 1795921800,
		utilization: 1,
		prevUtilization: 0.99,
		observedAt: 1795905875.077,
	});

	it("reads the page's stored reading", () => {
		const s = parseStoredClaudeLimit(raw, 1795906000_000);
		expect(s).toEqual({
			percent: 100,
			resetsAt: new Date(1795921800_000).toISOString(),
		});
	});

	it("drops a reading whose window has reset", () => {
		expect(parseStoredClaudeLimit(raw, 1795921801_000)).toBeUndefined();
	});
});

describe("spentLimitNotice", () => {
	it("picks the spent line of the banner", () => {
		expect(
			spentLimitNotice(
				"You are out of free messages until tomorrow at 3:10 AM\nYou hit your 5-hour message limit. It resets at 3:10 AM, or you can upgrade for higher limits.",
			),
		).toBe(
			"You hit your 5-hour message limit. It resets at 3:10 AM, or you can upgrade for higher limits.",
		);
	});

	it("ignores a warning", () => {
		expect(
			spentLimitNotice(
				"Over 90% of your 5-hour limit used · Resets at 3:10 AM",
			),
		).toBeUndefined();
	});
});
