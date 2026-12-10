import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { CommanderError } from "commander";
import {
	type OpenTerminalOptions,
	type OpenTerminalResult,
	openInNewTerminal,
} from "../utils/open-terminal";
import { commanderToParsedArgs, createProgram } from "./program";

/**
 * `cline ...` lines sent from the phone (the GitHub bridge). Only --runbatch
 * is accepted: it needs a TUI, so it opens in a new terminal on this machine,
 * exactly as if the line had been typed there.
 */

export interface RemoteCommandResult {
	ok: boolean;
	message: string;
}

/** Options a remote `cline ...` line may set. */
const ALLOWED_OPTIONS = new Set([
	"runbatch",
	"batchPrompt",
	"profiles",
	"rotateAt",
	"fresh",
	"esc",
	"provider",
	"model",
]);

export const REMOTE_COMMAND_USAGE =
	"Only runbatch can run from here: `cline --runbatch <folder> --batch-prompt <file> [-P provider] [-m model] [--profiles a,b] [--rotate-at N] [--fresh N|auto] [--esc new|same]`";

/**
 * Split a command line into arguments. Double or single quotes group words;
 * backslashes are kept, so Windows paths need no escaping. Line breaks count
 * as spaces, so a long command can be wrapped (a trailing `\` or `^` is dropped).
 */
export function splitCommandLine(text: string): string[] | string {
	const out: string[] = [];
	let current = "";
	let inWord = false;
	let quote: string | undefined;
	// Phones turn -- into a dash and quotes into curly ones.
	const flat = text
		.replace(/[\\^`]?\r?\n/g, " ")
		.replace(/(^|\s)[–—]/g, "$1--")
		.replace(/[“”]/g, '"')
		.replace(/[‘’]/g, "'");
	for (const ch of flat) {
		if (quote) {
			if (ch === quote) quote = undefined;
			else current += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			inWord = true;
		} else if (/\s/.test(ch)) {
			if (inWord) out.push(current);
			current = "";
			inWord = false;
		} else {
			current += ch;
			inWord = true;
		}
	}
	if (quote) return `unclosed ${quote} quote`;
	if (inWord) out.push(current);
	return out;
}

export interface RemoteCommandDeps {
	/** Folder relative paths are read from, and the terminal starts in. */
	cwd?: string;
	open?: (
		title: string,
		args: string[],
		options: OpenTerminalOptions,
	) => OpenTerminalResult;
	env?: NodeJS.ProcessEnv;
}

/** Run one `cline ...` line (the whole text, starting with "cline"). */
export function runRemoteClineCommand(
	text: string,
	deps: RemoteCommandDeps = {},
): RemoteCommandResult {
	const parts = splitCommandLine(text.trim());
	if (typeof parts === "string") return { ok: false, message: parts };
	if (parts[0]?.toLowerCase() !== "cline")
		return { ok: false, message: REMOTE_COMMAND_USAGE };
	const argv = parts.slice(1);

	const program = createProgram();
	try {
		program.parse(argv, { from: "user" });
	} catch (error) {
		const message =
			error instanceof CommanderError || error instanceof Error
				? error.message.replace(/^error:\s*/, "")
				: String(error);
		return { ok: false, message };
	}
	const opts = program.opts();
	const extra = Object.keys(opts).filter(
		(key) =>
			program.getOptionValueSource(key) === "cli" && !ALLOWED_OPTIONS.has(key),
	);
	if (!opts.runbatch || program.args.length > 0 || extra.length > 0) {
		return { ok: false, message: REMOTE_COMMAND_USAGE };
	}

	const args = commanderToParsedArgs(program);
	if (args.invalidRunbatch) return { ok: false, message: args.invalidRunbatch };
	const start = args.runbatch;
	if (!start) return { ok: false, message: REMOTE_COMMAND_USAGE };

	const cwd = resolve(deps.cwd ?? process.cwd());
	const promptPath = resolve(cwd, start.promptFile);
	if (!existsSync(promptPath) || !statSync(promptPath).isFile()) {
		return { ok: false, message: `Prompt file not found: ${promptPath}` };
	}
	const dirs = start.dirs.map((dir) => resolve(cwd, dir));
	for (const dir of dirs) {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) {
			return { ok: false, message: `Batch folder not found: ${dir}` };
		}
	}

	const opened = (deps.open ?? openInNewTerminal)("cline runbatch", argv, {
		cwd,
		env: deps.env,
	});
	if (!opened.ok) {
		return {
			ok: false,
			message: `Could not open a terminal (${opened.error}). Run it by hand:\n${opened.command}`,
		};
	}
	return {
		ok: true,
		message: [
			"Runbatch started in a new terminal on the PC.",
			`Prompt: ${promptPath}`,
			...dirs.map((dir) => `Folder: ${dir}`),
			"Replies are saved as <name>_reply.txt next to each batch; the log is ~/.cline/data/logs/runbatch.log.",
		].join("\n"),
	};
}
