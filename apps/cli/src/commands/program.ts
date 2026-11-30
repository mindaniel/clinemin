import { Command, CommanderError, Option } from "commander";
import { getCliDisplayVersion } from "../utils/common";
import {
	CLI_COMPACTION_MODE_OPTION_DESCRIPTION,
	parseCliCompactionMode,
} from "../utils/compaction-mode";
import type { ParsedArgs, RunbatchStart } from "../utils/types";

/** The --runbatch options, or what is wrong with them. */
export function parseRunbatchOptions(
	opts: Record<string, unknown>,
): RunbatchStart | string {
	const dirs = (opts.runbatch as string[] | undefined) ?? [];
	const promptFile =
		typeof opts.batchPrompt === "string" ? opts.batchPrompt.trim() : "";
	if (!promptFile) return "--runbatch needs --batch-prompt <file>";
	const out: RunbatchStart = {
		dirs: dirs.map((d) => d.trim()).filter(Boolean),
		promptFile,
	};
	if (typeof opts.profiles === "string") {
		const list = opts.profiles
			.split(/[\s,]+/)
			.map((x) => x.trim())
			.filter(Boolean);
		if (list.length) out.profiles = list;
	}
	if (opts.rotateAt !== undefined) {
		const n = Number(String(opts.rotateAt).replace(/%$/, ""));
		if (!Number.isInteger(n) || n < 1 || n > 100) {
			return `invalid --rotate-at "${opts.rotateAt}" (expected 1-100)`;
		}
		out.rotateAt = n;
	}
	if (opts.fresh !== undefined) {
		const f = String(opts.fresh).trim().toLowerCase();
		if (f !== "auto" && !/^\d+$/.test(f)) {
			return `invalid --fresh "${opts.fresh}" (expected a number or auto)`;
		}
		out.fresh = f;
	}
	if (opts.esc !== undefined) {
		const e = String(opts.esc).trim().toLowerCase();
		if (e !== "new" && e !== "same") {
			return `invalid --esc "${opts.esc}" (expected new or same)`;
		}
		out.esc = e;
	}
	return out;
}

export { CommanderError };

function normalizeAutoApproveValue(
	value: string | boolean | undefined,
): string {
	if (value === undefined || value === true) {
		return "true";
	}
	return String(value);
}

/**
 * Add the shared root-level options to any command.
 */
export function addRootOptions(cmd: Command): Command {
	return (
		cmd
			.option("-p, --plan", "Run in plan mode")
			.option("--json", "Output messages as JSON instead of styled text")
			.option(
				"--auto-approve <boolean>",
				"Set tool auto-approval for all tools (default: true)",
				normalizeAutoApproveValue,
			)
			.option("-c, --cwd <path>", "Working directory")
			.option(
				"--thinking <level>",
				"Set reasoning effort: none|low|medium|high|xhigh. Bare --thinking uses medium; omitted leaves provider default.",
			)
			.option("--compaction <mode>", CLI_COMPACTION_MODE_OPTION_DESCRIPTION)
			.option(
				"-i, --tui",
				"Open the terminal user interface (TUI) for interactive sessions",
			)
			.option("--id <session-id>", "Resume an existing session by ID")
			.option("-P, --provider <id>", "Provider id (default: cline)")
			.option("-k, --key <api-key>", "API key override for this run")
			.option(
				"-m, --model <model-id>",
				"Model to use for the session with the selected provider",
			)
			.option(
				"-s, --system <system-prompt>",
				"Override the default system prompt",
			)
			.option("-z, --zen", "Start a session that runs in the background hub")
			.option(
				"--retries [value]",
				"Number of maximum consecutive mistakes (retries) before exiting (default: 6)",
			)
			.option(
				"-t, --timeout <seconds>",
				"Optional timeout in seconds (default: 0 for no timeout)",
			)
			.option(
				"--acp",
				"Run in Agent Client Protocol (ACP) mode for editor integration",
			)
			.option("--config <path>", "Configuration directory (default: ~/.cline)")
			.option(
				"--data-dir <path>",
				"Use isolated local state at this directory path (default: ~/.cline/data)",
			)
			.option(
				"--hooks-dir <path>",
				"Directory path to additional hooks for runtime hook injection (default: ~/.cline/hooks)",
			)
			.option(
				"--worktree",
				"Auto-create a detached git worktree under ~/.cline/worktrees/ and run the task there",
			)
			.option("--update", "Check for updates and install if available")
			.option(
				"--runbatch <folder>",
				"Open the TUI and run /runbatch on this folder's unreplied batches (repeat for more folders)",
				(value: string, prev: string[] = []) => [...prev, value],
			)
			.option(
				"--batch-prompt <file>",
				"With --runbatch: the prompt file sent first in each new chat",
			)
			.option(
				"--profiles <names>",
				"With --runbatch: browser profiles to rotate through, comma separated",
			)
			.option(
				"--rotate-at <percent>",
				"With --runbatch: usage % at which the next profile takes over (default 90)",
			)
			.option(
				"--fresh <n|auto>",
				"With --runbatch: new chat every N batches, or auto",
			)
			.option(
				"--esc <new|same>",
				"With --runbatch: go after Esc opens a new chat (new) or carries on (same)",
			)
			.option("-v, --verbose", "Show verbose output")
			// HIDDEN/LEGACY OPTIONS BELOW
			.addOption(
				// Act mode is the default. Keep the legacy flags accepted for users who
				// still pass them, but do not advertise them in help output.
				new Option("-a, --act", "Run in act mode").hideHelp(),
			)
			.addOption(
				// `-y, --yolo` is still accepted (and behaves the same as before) but
				// hidden from `--help` output.
				new Option(
					"-y, --yolo",
					"Enable yolo mode where agents can use tools without approval with only a small set of tools available.",
				).hideHelp(),
			)
			.addOption(
				// TODO: Refactor teams to resume session without team name
				new Option(
					"--team-name <name>",
					"Override the runtime team state name",
				).hideHelp(),
			)
			.addOption(
				new Option(
					"--manager",
					"Run as a team manager: coordinate workers and delegate every step, with no file or shell tools of your own.",
				),
			)
	);
}

export function createProgram(): Command {
	const program = new Command("cline")
		.description("Cline CLI - AI coding assistant in your terminal")
		.version(
			getCliDisplayVersion(),
			"-V, --version",
			"Output the version number",
		)
		.exitOverride() // don't call process.exit
		.configureOutput({
			writeOut: () => {}, // suppress by default; main.ts re-enables for routing
			writeErr: () => {},
		})
		.allowExcessArguments()
		.enablePositionalOptions()
		.argument(
			"[prompt]",
			"Your prompt. Default to start in act mode with auto-approve enabled.",
		);

	addRootOptions(program);

	return program;
}

export function commanderToParsedArgs(program: Command): ParsedArgs {
	const opts = program.opts();

	const result: ParsedArgs = {
		verbose: !!opts.verbose,
		interactive: !!opts.tui,
		outputMode: opts.json ? "json" : "text",
		mode: opts.plan ? "plan" : opts.yolo ? "yolo" : opts.zen ? "zen" : "act",
		modeExplicitlySet: !!(opts.plan || opts.act || opts.yolo || opts.zen),
		sandbox: !!opts.dataDir,
		acpMode: !!opts.acp,
		thinking: false,
		reasoningEffort: undefined,
		defaultToolAutoApprove: true,
		id: opts.id,
	};

	// Approval: last-wins semantics
	if (opts.autoApprove !== undefined) {
		const raw = String(opts.autoApprove).trim().toLowerCase();
		if (raw === "true") {
			result.defaultToolAutoApprove = true;
			result.autoApproveOverride = true;
		} else if (raw === "false") {
			result.defaultToolAutoApprove = false;
			result.autoApproveOverride = false;
		} else if (raw) {
			result.invalidAutoApprove = raw;
		}
	}
	if (opts.yolo) {
		result.defaultToolAutoApprove = true;
		result.autoApproveOverride = true;
	}

	// Timeout validation
	if (opts.timeout !== undefined) {
		const raw = opts.timeout.trim();
		const parsed = Number.parseInt(raw, 10);
		if (raw && Number.isInteger(parsed) && parsed >= 1) {
			result.timeoutSeconds = parsed;
		} else if (raw) {
			result.invalidTimeoutSeconds = raw;
		}
	}

	if (opts.thinking !== undefined) {
		const effort = String(opts.thinking).trim().toLowerCase();
		if (
			effort === "none" ||
			effort === "low" ||
			effort === "medium" ||
			effort === "high" ||
			effort === "xhigh"
		) {
			result.thinkingExplicitlySet = true;
			if (effort === "none") {
				result.thinking = false;
				result.reasoningEffort = undefined;
			} else {
				result.thinking = true;
				result.reasoningEffort = effort;
			}
		} else if (effort) {
			result.invalidThinkingLevel = effort;
		}
	}

	if (opts.compaction !== undefined) {
		const mode = String(opts.compaction).trim().toLowerCase();
		const compactionMode = parseCliCompactionMode(mode);
		if (compactionMode) {
			result.compactionMode = compactionMode;
		} else if (mode) {
			result.invalidCompactionMode = mode;
		}
	}

	// Retries (max consecutive mistakes) validation
	if (opts.retries !== undefined) {
		const raw = opts.retries.trim();
		const parsed = Number.parseInt(raw, 10);
		if (raw && Number.isInteger(parsed) && parsed >= 1) {
			result.retries = parsed;
		} else if (raw) {
			result.invalidRetries = raw;
		}
	}

	// Simple string/number options
	if (opts.dataDir !== undefined) result.dataDir = opts.dataDir;
	if (opts.config !== undefined) result.configDir = opts.config;
	if (opts.hooksDir !== undefined) result.hooksDir = opts.hooksDir;
	if (opts.worktree !== undefined) result.worktree = !!opts.worktree;
	if (opts.cwd !== undefined) result.cwd = opts.cwd;
	if (opts.teamName !== undefined) result.teamName = opts.teamName;
	if (opts.manager !== undefined) result.managerMode = !!opts.manager;
	if (opts.system !== undefined) result.systemPrompt = opts.system;
	if (opts.model !== undefined) result.model = opts.model;
	if (opts.provider !== undefined) result.provider = opts.provider;
	if (opts.key !== undefined) result.key = opts.key;
	else if (opts.apiKey !== undefined) result.key = opts.apiKey;
	if (opts.id !== undefined) result.id = opts.id;

	if (opts.runbatch !== undefined) {
		const parsed = parseRunbatchOptions(opts);
		if (typeof parsed === "string") result.invalidRunbatch = parsed;
		else {
			result.runbatch = parsed;
			result.interactive = true;
		}
	}

	// Positional args → prompt
	const positional = program.args;
	if (positional.length > 0) {
		result.prompt = positional.join(" ");
	}

	return result;
}
