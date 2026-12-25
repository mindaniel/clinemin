import { describe, expect, it } from "vitest";
import { describePasteReply } from "./paste-reply-preview";

describe("describePasteReply", () => {
	it("names a JSON tool call", () => {
		const preview = describePasteReply('<tool>{"name": "read_files"}</tool>');
		expect(preview.looksLikeToolCall).toBe(true);
		expect(preview.toolNames).toContain("read_files");
	});

	it("recognises a manager block", () => {
		// The manager writes delegations as a <manager> block, which carries no
		// tool name anywhere in its text. The preview used to call this a plain
		// text answer, so /paste looked like it had refused the delegation.
		const preview = describePasteReply(
			["<manager>", "TO: extractor", "Read src/index.ts.", "</manager>"].join(
				"\n",
			),
		);
		expect(preview.looksLikeToolCall).toBe(true);
		expect(preview.toolNames).toEqual(["team_run_task"]);
	});

	it("recognises a bare patch block", () => {
		const preview = describePasteReply(
			["*** Begin Patch", "*** Update File: C:/x.ts", "*** End Patch"].join(
				"\n",
			),
		);
		expect(preview.toolNames).toEqual(["apply_patch"]);
	});

	it("recognises a tagged PowerShell fence but not an untagged one", () => {
		const tagged = describePasteReply(
			["```powershell", "ls", "```"].join("\n"),
		);
		expect(tagged.toolNames).toEqual(["run_commands"]);

		// An untagged fence is quoted text to every provider. Around a command,
		// /paste retags it (the user copied the command itself); around output
		// or prose it stays text.
		const untagged = describePasteReply(
			["```", "Total: 3 files", "```"].join("\n"),
		);
		expect(untagged.looksLikeToolCall).toBe(false);
	});

	it("wraps a bare command as a run_commands call", () => {
		const preview = describePasteReply(
			"Get-Content C:\\Users\\quang\\.cline\\browser-profiles.json\n",
		);
		expect(preview.toolNames).toEqual(["run_commands"]);
		expect(preview.text).toBe(
			"```powershell\nGet-Content C:\\Users\\quang\\.cline\\browser-profiles.json\n```",
		);

		expect(describePasteReply("git status\nbun run build").toolNames).toEqual([
			"run_commands",
		]);
		// A sentence starting with a command word is prose, not a command.
		expect(
			describePasteReply("Git is fine, the build passed.").looksLikeToolCall,
		).toBe(false);
	});

	it("wraps a long unfenced PowerShell script", () => {
		const script = [
			"# list big files",
			"$root = 'D:\\data'",
			"Get-ChildItem $root -Recurse -File |",
			"  Sort-Object Length -Descending |",
			"  Select-Object -First 10 FullName, Length",
			"foreach ($f in $files) {",
			"  Write-Output $f",
			"}",
		].join("\n");
		const preview = describePasteReply(script);
		expect(preview.wrappedAsCommand).toBe(true);
		expect(preview.toolNames).toEqual(["run_commands"]);
		expect(preview.text).toBe(`\`\`\`powershell\n${script}\n\`\`\``);
	});

	it("wraps a lower-case cmdlet and an untagged fence around a command", () => {
		expect(
			describePasteReply("get-process | select -first 3").toolNames,
		).toEqual(["run_commands"]);
		const fenced = describePasteReply(["```", "git status", "```"].join("\n"));
		expect(fenced.text).toBe("```powershell\ngit status\n```");
	});

	it("leaves prose alone unless c forces it, and c can force text", () => {
		expect(
			describePasteReply("Well-known issue, fixed.").wrappedAsCommand,
		).toBe(false);
		const forced = describePasteReply("myscript --flag", "command");
		expect(forced.text).toBe("```powershell\nmyscript --flag\n```");
		expect(describePasteReply("git status", "text").text).toBe("git status");
		// A real tool envelope is never rewrapped, even when forced.
		expect(
			describePasteReply('<tool>{"name": "read_files"}</tool>', "command")
				.wrappedAsCommand,
		).toBe(false);
	});

	it("reports plain prose as a text answer", () => {
		const preview = describePasteReply("I read the file and it looks fine.");
		expect(preview.looksLikeToolCall).toBe(false);
		expect(preview.toolNames).toEqual([]);
	});
});
