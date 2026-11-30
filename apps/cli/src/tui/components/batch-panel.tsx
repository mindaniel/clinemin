import path from "node:path";
import {
	type BatchItem,
	type BatchPrompt,
	clockTime,
	describeUsage,
	type ProfileUsage,
} from "../hooks/use-batch-runner";
import { palette } from "../palette";

const MARK: Record<BatchItem["status"], string> = {
	pending: "○",
	running: "▶",
	done: "✓",
	error: "✗",
};

const COLOR: Record<BatchItem["status"], string> = {
	pending: "gray",
	running: "yellow",
	done: "green",
	error: "red",
};

const MAX_ROWS = 8;

/** `/runbatch` panes: the prompt on the left, the batch files on the right. */
export function BatchPanel(props: {
	prompt: BatchPrompt | null;
	batches: BatchItem[];
	running: boolean;
	/** New chat every N batches (0 = one chat for the run). */
	freshEvery: number;
	/** The interval follows the provider (no `fresh N` given). */
	freshAuto?: boolean;
	/** Profiles the run rotates through, in order (empty: no rotation). */
	rotation?: string[];
	usage?: Record<string, ProfileUsage>;
	rotateAt?: number;
	/** `go` after an Esc stop opens a new chat. */
	newChatAfterEsc?: boolean;
	currentProfile?: string;
	/** Epoch ms the run is waiting for (every profile spent). */
	waitUntil?: number | null;
}) {
	const { prompt, batches, running, freshEvery, freshAuto } = props;
	const rotation = props.rotation ?? [];
	const now = Date.now();
	const chats =
		freshEvery === 0
			? "same chat until clear"
			: freshEvery === 1
				? "new chat per batch"
				: `new chat every ${freshEvery} batches`;
	const chatsLabel = `${freshAuto ? "one chat (auto)" : chats}${props.newChatAfterEsc ? ", new chat after Esc" : ""}`;
	const preview = (prompt?.text ?? "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
		.slice(0, MAX_ROWS - 2);
	const done = batches.filter((b) => b.status === "done").length;
	const failed = batches.filter((b) => b.status === "error").length;
	const next = batches.find((b) => b.status === "pending");
	const firstShown = Math.max(
		0,
		Math.min(
			batches.findIndex(
				(b) => b.status === "running" || b.status === "pending",
			),
			batches.length - MAX_ROWS,
		),
	);
	const shown = batches.slice(firstShown, firstShown + MAX_ROWS);
	const hint = running
		? "Running. Esc stops the current batch; /runbatch stop pauses after it."
		: !prompt
			? "Type or paste the prompt, or drag the prompt .txt in, then Enter."
			: batches.length === 0
				? "Drag the batch files in (several at once is fine), then Enter."
				: `Type go to run (${chatsLabel}). Drop more files to queue them; clear empties the lists and the next go opens a new chat.`;

	return (
		<box flexDirection="column" flexShrink={0}>
			<box flexDirection="row">
				<box
					flexDirection="column"
					border
					borderStyle="rounded"
					borderColor={prompt ? "gray" : palette.selection}
					paddingX={1}
					width="50%"
				>
					<text fg="gray">
						<em>
							Prompt
							{prompt
								? ` · ${prompt.source ? path.basename(prompt.source) : "typed"} · ${prompt.text.length} chars`
								: " · empty"}
						</em>
					</text>
					{preview.length === 0 ? (
						<text fg="gray">(none yet)</text>
					) : (
						preview.map((line, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: static preview lines
							<text key={i}>
								{line.length > 70 ? `${line.slice(0, 70)}…` : line}
							</text>
						))
					)}
				</box>
				<box
					flexDirection="column"
					border
					borderStyle="rounded"
					borderColor={
						prompt && batches.length === 0 ? palette.selection : "gray"
					}
					paddingX={1}
					width="50%"
				>
					<text fg="gray">
						<em>
							Batches · {done}/{batches.length} saved
							{failed ? ` · ${failed} failed (retry)` : ""}
							{next ? ` · next ${path.basename(next.path)}` : ""}
						</em>
					</text>
					{batches.length === 0 ? (
						<text fg="gray">(none yet)</text>
					) : (
						shown.map((b) => (
							<text key={b.path} fg={COLOR[b.status]}>
								{MARK[b.status]} {path.basename(b.path)}
								{b.outPath ? ` → ${path.basename(b.outPath)}` : ""}
								{b.status === "error" && b.detail
									? ` (${b.detail.slice(0, 40)})`
									: ""}
							</text>
						))
					)}
					{batches.length > shown.length && (
						<text fg="gray">… {batches.length - shown.length} more</text>
					)}
				</box>
			</box>
			<box
				flexDirection="column"
				border
				borderStyle="rounded"
				borderColor={props.waitUntil ? "yellow" : "gray"}
				paddingX={1}
			>
				<text fg="gray">
					<em>
						Profiles
						{rotation.length
							? ` · rotate at ${props.rotateAt ?? 90}%`
							: " · off"}
						{props.waitUntil
							? ` · all spent, waiting until ${clockTime(props.waitUntil)}`
							: ""}
					</em>
				</text>
				{rotation.length === 0 ? (
					<text fg="gray">
						(one profile: {props.currentProfile ?? "default"}) · type profiles
						to tick the logins to rotate through
					</text>
				) : (
					<text>
						{rotation.map((name, i) => {
							const u = props.usage?.[name];
							const spent = u?.fullUntil && u.fullUntil > now;
							const label = `${name} ${describeUsage(u)}${spent ? ` spent→${clockTime(u.fullUntil as number)}` : ""}`;
							const gap = i > 0 ? "   " : "";
							// The profile in use stands out: highlighted and marked "in use".
							return name === props.currentProfile ? (
								<span key={name}>
									{gap}
									<span bg={palette.selection} fg={palette.textOnSelection}>
										{` ▶ ${label} `}
									</span>
									<span fg={palette.selection}> in use</span>
								</span>
							) : (
								<span key={name} fg={spent ? "gray" : undefined}>
									{`${gap}${label}`}
								</span>
							);
						})}
					</text>
				)}
			</box>
			<text fg="gray">
				<em> {hint}</em>
			</text>
		</box>
	);
}
