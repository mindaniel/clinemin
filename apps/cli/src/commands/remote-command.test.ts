import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runRemoteClineCommand, splitCommandLine } from "./remote-command";

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "runbatch-remote-"));
	mkdirSync(join(dir, "batches"));
	writeFileSync(join(dir, "prompt.txt"), "hi");
	return dir;
}

const okOpen = () => ({ ok: true }) as const;

describe("splitCommandLine", () => {
	it("keeps backslashes and groups quoted words", () => {
		expect(
			splitCommandLine(
				'cline --runbatch "D:\\my batches" --batch-prompt D:\\p.txt',
			),
		).toEqual([
			"cline",
			"--runbatch",
			"D:\\my batches",
			"--batch-prompt",
			"D:\\p.txt",
		]);
		expect(splitCommandLine('cline "open')).toBe('unclosed " quote');
	});

	it("undoes phone autocorrect and joins wrapped lines", () => {
		expect(
			splitCommandLine(
				"Cline \u2014runbatch \u201cD:\\a b\u201d \\\n  \u2013esc same",
			),
		).toEqual(["Cline", "--runbatch", "D:\\a b", "--esc", "same"]);
	});
});

describe("runRemoteClineCommand", () => {
	it("opens --runbatch in a new terminal in the chat folder", () => {
		const cwd = setup();
		const opened: Array<{ args: string[]; cwd?: string }> = [];
		const result = runRemoteClineCommand(
			"cline --runbatch batches --batch-prompt prompt.txt -P claude-web --profiles default,nn",
			{
				cwd,
				open: (_title, args, options) => {
					opened.push({ args, cwd: options.cwd });
					return { ok: true };
				},
			},
		);
		expect(result.ok).toBe(true);
		expect(result.message).toContain(join(cwd, "batches"));
		expect(opened).toEqual([
			{
				args: [
					"--runbatch",
					"batches",
					"--batch-prompt",
					"prompt.txt",
					"-P",
					"claude-web",
					"--profiles",
					"default,nn",
				],
				cwd,
			},
		]);
	});

	it("refuses anything but runbatch", () => {
		expect(
			runRemoteClineCommand("cline do something", { open: okOpen }).ok,
		).toBe(false);
		expect(
			runRemoteClineCommand("cline --runbatch b --batch-prompt p --yolo", {
				open: okOpen,
			}).ok,
		).toBe(false);
	});

	it("reports bad options and missing files", () => {
		const cwd = setup();
		const run = (text: string) =>
			runRemoteClineCommand(text, { cwd, open: okOpen }).message;
		expect(run("cline --runbatch batches")).toBe(
			"--runbatch needs --batch-prompt <file>",
		);
		expect(run("cline --runbatch nope --batch-prompt prompt.txt")).toMatch(
			/Batch folder not found/,
		);
		expect(run("cline --runbatch batches --batch-prompt nope.txt")).toMatch(
			/Prompt file not found/,
		);
		expect(
			run("cline --runbatch batches --batch-prompt prompt.txt --esc x"),
		).toMatch(/invalid --esc/);
	});
});
