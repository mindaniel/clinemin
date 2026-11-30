import { describe, expect, it } from "vitest";
import { bannerDetail } from "./capture";
import { qwenChatEndedMessage } from "./model";

describe("Qwen error banner", () => {
	it("reads the detail line under the newest banner", () => {
		const page =
			"old\nOops! There was an issue connecting to Qwen3.7-Plus.\nUnknown error\nmore\nOops! There was an issue connecting to Qwen3.7-Plus.\nInvalid input chat parent_id x is not exist.\nFast";
		expect(bannerDetail(page)).toBe(
			"Invalid input chat parent_id x is not exist.",
		);
		expect(bannerDetail("no banner")).toBe("");
	});

	it("words every site error as a chat that ended", () => {
		expect(qwenChatEndedMessage("Qwen error: Unknown error")).toContain(
			"(chat ended)",
		);
		expect(qwenChatEndedMessage("The request is ended!")).toContain("too long");
	});
});
