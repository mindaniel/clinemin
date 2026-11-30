import { describe, expect, it } from "vitest";
import {
	commanderToParsedArgs,
	createProgram,
	parseRunbatchOptions,
} from "./program";

describe("--runbatch", () => {
	it("needs a prompt file", () => {
		expect(parseRunbatchOptions({ runbatch: ["D:/b"] })).toBe(
			"--runbatch needs --batch-prompt <file>",
		);
	});

	it("reads every setting and opens the TUI", () => {
		const program = createProgram();
		program.parse(
			[
				"--runbatch",
				"D:/a",
				"--runbatch",
				"D:/b",
				"--batch-prompt",
				"p.txt",
				"--profiles",
				"default, nn,m",
				"--rotate-at",
				"85%",
				"--fresh",
				"auto",
				"--esc",
				"same",
				"-P",
				"claude-web",
			],
			{ from: "user" },
		);
		const args = commanderToParsedArgs(program);
		expect(args.interactive).toBe(true);
		expect(args.provider).toBe("claude-web");
		expect(args.runbatch).toEqual({
			dirs: ["D:/a", "D:/b"],
			promptFile: "p.txt",
			profiles: ["default", "nn", "m"],
			rotateAt: 85,
			fresh: "auto",
			esc: "same",
		});
	});

	it("rejects bad values", () => {
		const base = { runbatch: ["d"], batchPrompt: "p" };
		expect(parseRunbatchOptions({ ...base, rotateAt: "150" })).toMatch(
			/rotate-at/,
		);
		expect(parseRunbatchOptions({ ...base, fresh: "x" })).toMatch(/fresh/);
		expect(parseRunbatchOptions({ ...base, esc: "maybe" })).toMatch(/esc/);
	});
});
