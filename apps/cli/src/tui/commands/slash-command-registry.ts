import { formatUserCommandBlock, GUIDE_AI_COMMAND } from "@cline/shared";
import type { InteractiveSlashCommand } from "../interactive-welcome";

export type SlashCommandSource =
	| "tui"
	| "runtime"
	| "plugin"
	| "skill"
	| "workflow";

export type SlashCommandExecution = "local" | "runtime" | "user-command";

export type LocalSlashCommandName =
	| "settings"
	| "config"
	| "mcp"
	| "plugins"
	| "account"
	| "model"
	| "compact"
	| "autocompact"
	| "skills"
	| "fork"
	| "undo"
	| "clear"
	| "history"
	| "findchat"
	| "workers"
	| "profiles"
	| "manager"
	| "paste"
	| "runbatch"
	| "note"
	| "profile"
	| "telegram"
	| "setupweb"
	| "awake"
	| "temporary"
	| "update"
	| "restart"
	| "login"
	| "watch"
	| "stopworker"
	| "quit"
	| "help";

export interface SlashCommandRegistryEntry {
	name: string;
	description: string;
	instructions: string;
	source: SlashCommandSource;
	kind?: InteractiveSlashCommand["kind"];
	execution: SlashCommandExecution;
	visible: boolean;
	selectable: boolean;
	preserveInput?: boolean;
}

export interface SlashCommandRegistry {
	entries: SlashCommandRegistryEntry[];
	byName: Map<string, SlashCommandRegistryEntry>;
}

const TUI_LOCAL_COMMANDS: Array<{
	name: LocalSlashCommandName;
	description: string;
	visible?: boolean;
	preserveInput?: boolean;
}> = [
	{
		name: "settings",
		description: "Modify agent configuration",
	},
	{
		name: "config",
		description: "Modify agent configuration",
		visible: false,
	},
	{
		name: "model",
		description: "Switch model or provider",
	},
	{
		name: "account",
		description: "View Cline account",
	},
	{
		name: "mcp",
		description: "Manage MCP servers",
	},
	{
		name: "plugins",
		description: "Manage plugins",
	},
	{
		name: "compact",
		description: "Compact context",
	},
	{
		name: "autocompact",
		description:
			"Set auto-compaction context limit (e.g. /autocompact 1000000)",
	},
	{
		name: "skills",
		description: "Browse skills and workflows",
		preserveInput: true,
	},
	{
		name: "fork",
		description: "Create a named fork of the current session",
	},
	{
		name: "undo",
		description: "Restore to a previous checkpoint",
	},
	{
		name: "clear",
		description: "Start a new session",
	},
	{
		name: "history",
		description: "View session history",
	},
	{
		name: "findchat",
		description: "Find and reopen a DeepSeek Web v2 chat (web provider)",
	},
	{
		name: "workers",
		description: "Set up the workers a manager can delegate to",
	},
	{
		name: "profiles",
		description:
			"Set up named connections (provider + account) so two workers can share a provider",
	},
	{
		name: "manager",
		description:
			"Start manager mode (pick a model), /manager <task> to go straight in, /manager off to leave",
		// Only the bare word is handled here. `/manager fix the build` still has
		// to reach the chat runner — the one place that can rebuild the system
		// prompt for a task — so the local action declines it and the input is
		// submitted as a prompt instead.
	},
	{
		name: "paste",
		description:
			"Preview the clipboard, then use it as the model reply (web provider recovery)",
	},
	{
		name: "runbatch",
		description:
			"Batch mode: the prompt, then each batch file in the same chat; replies saved next to the batches; clear starts over in a new chat; profiles a,b,c rotates logins at the usage limit (/runbatch on|off|go|stop|clear|profiles|limit N)",
	},
	{
		name: "note",
		description: "Show or set this project's post-tool continuation note",
	},
	{
		name: "profile",
		description:
			"Switch the browser profile web providers log in with, or sign one out",
	},
	{
		name: "telegram",
		description: "Configure the Telegram connector (token, chat ID, on/off)",
	},
	{
		name: "setupweb",
		description:
			"Set up the phone app (chat from your phone through a private GitHub repo), step by step; run again to start/stop it",
	},
	{
		name: "awake",
		description:
			"Keep the computer awake while Cline runs (/awake on|off, bare /awake toggles)",
	},
	{
		name: "temporary",
		description:
			"Open new web chats as temporary/incognito, out of the account's history (/temporary on|off, bare /temporary toggles)",
	},
	{
		name: "update",
		description:
			"Close other cline windows, restart into the downloaded update and reopen this chat",
	},
	{
		name: "restart",
		description:
			"Restart the hub so it runs the current source; this chat (and /runbatch state) stays, type go after",
	},
	{
		name: "login",
		description:
			"Open the web provider's Chrome on its site to sign in (this profile)",
	},
	{
		name: "watch",
		description:
			"Follow workers live in a new terminal tab (/watch <worker>, /watch auto|off opens one per worker by itself)",
	},
	{
		name: "stopworker",
		description:
			"Stop workers running in the background (/stopworker <worker> for one)",
	},
	{
		name: "help",
		description: "Show help",
	},
	{
		name: "quit",
		description: "Exit Cline",
	},
];

/**
 * Commands the TUI lists but does not handle — they are prompt rewrites.
 *
 * `/guide-ai` is expanded in `buildUserInputMessage`, so that every entry point
 * gets it and not just the chat box. It still belongs in this registry: without
 * an entry it never appears in autocomplete or `/help`, and a command nobody
 * can discover is a command nobody uses. `execution: "runtime"` is what keeps
 * the TUI's hands off it — a "local" entry would be offered to
 * `runLocalSlashCommandAction`, which has no case for it and would decline, and
 * the input would have been cleared by then.
 */
const TUI_PROMPT_COMMANDS: Array<{ name: string; description: string }> = [
	{
		name: GUIDE_AI_COMMAND,
		description:
			"Re-send the session's tool contract with your message, for a web chat that has drifted (/guide-ai patch|tools <message> to force which one)",
	},
];

const SYSTEM_COMMAND_ORDER = [
	"settings",
	"model",
	"account",
	"mcp",
	"plugins",
	"compact",
	"autocompact",
	"skills",
	"fork",
	"undo",
	"clear",
	"team",
	"manager",
	"workers",
	"watch",
	"stopworker",
	"profiles",
	"history",
	"findchat",
	"paste",
	"runbatch",
	"note",
	"profile",
	"login",
	"telegram",
	"setupweb",
	"awake",
	"temporary",
	"update",
	"restart",
	GUIDE_AI_COMMAND,
	"help",
	"quit",
] satisfies ReadonlyArray<LocalSlashCommandName | "team" | "guide-ai">;

const SYSTEM_COMMAND_PRIORITY = new Map<string, number>(
	SYSTEM_COMMAND_ORDER.map((name, index) => [name, index]),
);

function normalizeCommandName(name: string): string {
	return name.trim().replace(/^\/+/, "").toLowerCase();
}

function normalizeCommandDescription(description: string | undefined): string {
	return description?.replace(/\s+/g, " ").trim() ?? "";
}

function addEntry(
	byName: Map<string, SlashCommandRegistryEntry>,
	entry: SlashCommandRegistryEntry,
): void {
	const normalized = normalizeCommandName(entry.name);
	if (!normalized || byName.has(normalized)) {
		return;
	}
	byName.set(normalized, {
		...entry,
		name: normalized,
		description: normalizeCommandDescription(entry.description),
	});
}

function entryFromRuntimeCommand(
	command: InteractiveSlashCommand,
	source: "runtime" | "plugin" | "skill" | "workflow",
): SlashCommandRegistryEntry | undefined {
	const name = normalizeCommandName(command.name);
	if (!name) {
		return undefined;
	}
	const execution: SlashCommandExecution =
		command.kind === "skill" || command.kind === "workflow"
			? "user-command"
			: "runtime";
	return {
		name,
		description: command.description ?? "",
		instructions: command.instructions,
		source,
		kind: command.kind,
		execution,
		visible: true,
		selectable: true,
	};
}

export function buildSlashCommandRegistry(input: {
	workflowSlashCommands?: InteractiveSlashCommand[];
	additionalSlashCommands?: InteractiveSlashCommand[];
	canFork?: boolean;
}): SlashCommandRegistry {
	const byName = new Map<string, SlashCommandRegistryEntry>();

	for (const command of TUI_LOCAL_COMMANDS) {
		const isFork = command.name === "fork";
		const visible =
			(command.visible ?? true) && (!isFork || input.canFork === true);
		addEntry(byName, {
			name: command.name,
			description: command.description,
			instructions: "",
			source: "tui",
			execution: "local",
			visible,
			selectable: visible,
			preserveInput: command.preserveInput,
		});
	}

	for (const command of TUI_PROMPT_COMMANDS) {
		addEntry(byName, {
			name: command.name,
			description: command.description,
			instructions: "",
			source: "tui",
			execution: "runtime",
			visible: true,
			selectable: true,
		});
	}

	for (const command of input.workflowSlashCommands ?? []) {
		const source =
			command.kind === "skill" || command.kind === "workflow"
				? command.kind
				: "runtime";
		const entry = entryFromRuntimeCommand(command, source);
		if (entry) {
			addEntry(byName, entry);
		}
	}

	for (const command of input.additionalSlashCommands ?? []) {
		const entry = entryFromRuntimeCommand(command, "plugin");
		if (entry) {
			addEntry(byName, entry);
		}
	}

	return {
		entries: [...byName.values()],
		byName,
	};
}

export function resolveSlashCommand(
	registry: SlashCommandRegistry,
	commandName: string,
): SlashCommandRegistryEntry | undefined {
	return registry.byName.get(normalizeCommandName(commandName));
}

const USER_COMMAND_SLASH_PATTERN = /(^|\s)\/([a-zA-Z0-9_.-]+)(?=\s|$)/g;

export function formatSlashCommandAutocompleteValue(
	entry: SlashCommandRegistryEntry,
): string {
	return `/${entry.name} `;
}

export function expandUserCommandPrompt(
	input: string,
	registry: SlashCommandRegistry,
): string {
	if (input.includes("<user_command")) {
		return input;
	}

	const expandedSlashCommands = input.replace(
		USER_COMMAND_SLASH_PATTERN,
		(match, prefix: string, name: string) => {
			const command = resolveSlashCommand(registry, name);
			if (command?.execution !== "user-command") {
				return match;
			}
			return `${prefix}${formatUserCommandBlock(command.instructions, command.name)}`;
		},
	);
	if (expandedSlashCommands !== input) {
		return expandedSlashCommands;
	}

	const match = /^\/([a-zA-Z0-9_.-]+)(\s+[\s\S]*)?$/.exec(input.trim());
	if (!match) {
		return input;
	}
	const command = resolveSlashCommand(registry, match[1] ?? "");
	if (!command || command.execution !== "user-command") {
		return input;
	}
	const rest = (match[2] ?? "").trim();
	const block = formatUserCommandBlock(command.instructions, command.name);
	return rest ? `${block} ${rest}` : block;
}

export function getVisibleSystemSlashCommands(
	registry: SlashCommandRegistry,
): SlashCommandRegistryEntry[] {
	const visible = registry.entries.filter(
		(entry) => entry.visible && entry.execution !== "user-command",
	);
	const priorityOf = (name: string) =>
		SYSTEM_COMMAND_PRIORITY.get(name) ?? SYSTEM_COMMAND_ORDER.length;
	return visible
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => {
			const pa = priorityOf(a.entry.name);
			const pb = priorityOf(b.entry.name);
			if (pa !== pb) return pa - pb;
			return a.index - b.index;
		})
		.map(({ entry }) => entry);
}

export function getVisibleUserSlashCommands(
	registry: SlashCommandRegistry,
): SlashCommandRegistryEntry[] {
	return registry.entries.filter(
		(entry) => entry.visible && entry.execution === "user-command",
	);
}

export function getInvokableUserSlashCommands(
	registry: SlashCommandRegistry,
): SlashCommandRegistryEntry[] {
	return registry.entries.filter((entry) => entry.execution === "user-command");
}
