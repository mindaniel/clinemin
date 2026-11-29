import type { ChoiceContext } from "@opentui-ui/dialog";
import { useDialogKeyboard } from "@opentui-ui/dialog/react";
import { useState } from "react";
import {
	clockTime,
	describeUsage,
	type ProfileUsage,
} from "../../hooks/use-batch-runner";
import { palette } from "../../palette";

/**
 * `/runbatch` profile rotation as tick boxes: Space ticks a profile, the order
 * ticked is the order the run rotates in, ←/→ set the usage threshold. Enter
 * saves; ticking none turns rotation off.
 */

export interface RotationProfile {
	name: string;
	/** Account or label shown beside the name. */
	label?: string;
}

export interface RotationResult {
	rotation: string[];
	rotateAt: number;
	/** `go` after an Esc stop opens a new chat. */
	newChatAfterEsc: boolean;
}

export function RotationDialogContent(
	props: ChoiceContext<RotationResult | null> & {
		profiles: RotationProfile[];
		rotation: string[];
		rotateAt: number;
		current?: string;
		usage: Record<string, ProfileUsage>;
		newChatAfterEsc: boolean;
	},
) {
	const { resolve, dismiss, dialogId, profiles, current, usage } = props;
	const [cursor, setCursor] = useState(0);
	const [ticked, setTicked] = useState<string[]>(() =>
		props.rotation.filter((n) => profiles.some((p) => p.name === n)),
	);
	const [rotateAt, setRotateAt] = useState(props.rotateAt);
	const [escNew, setEscNew] = useState(props.newChatAfterEsc);
	// After the profiles: the Esc tick box, then the Save button.
	const escRow = profiles.length;
	const rows = profiles.length + 2;

	const toggle = (name: string) =>
		setTicked((t) =>
			t.includes(name) ? t.filter((x) => x !== name) : [...t, name],
		);

	useDialogKeyboard((key) => {
		if (key.name === "escape") return dismiss();
		if (key.name === "up" || (key.name === "tab" && key.shift)) {
			setCursor((c) => (c - 1 + rows) % rows);
			return;
		}
		if (key.name === "down" || key.name === "tab") {
			setCursor((c) => (c + 1) % rows);
			return;
		}
		if (key.name === "left" || key.name === "-") {
			setRotateAt((n) => Math.max(50, n - 5));
			return;
		}
		if (key.name === "right" || key.name === "+" || key.name === "=") {
			setRotateAt((n) => Math.min(100, n + 5));
			return;
		}
		if (key.name === "a") {
			setTicked((t) =>
				t.length === profiles.length ? [] : profiles.map((p) => p.name),
			);
			return;
		}
		const onProfile = cursor < profiles.length;
		if (
			key.name === "n" ||
			(cursor === escRow && (key.name === "space" || key.name === "return"))
		) {
			setEscNew((v) => !v);
			return;
		}
		if (key.name === "space" && onProfile) {
			toggle((profiles[cursor] as RotationProfile).name);
			return;
		}
		if (key.name === "return") {
			if (onProfile && !ticked.length) {
				// Enter on a row with nothing ticked yet ticks it, like Space.
				toggle((profiles[cursor] as RotationProfile).name);
				return;
			}
			resolve({ rotation: ticked, rotateAt, newChatAfterEsc: escNew });
		}
	}, dialogId);

	const now = Date.now();
	return (
		<box flexDirection="column" paddingX={1}>
			<text>
				<strong>Batch profile rotation</strong>
			</text>
			<text fg="gray">
				Tick the logins to rotate through. When one reaches the threshold (or
				Claude says the limit is reached) the next takes over in a new chat with
				the prompt; when all are spent the run waits for the first reset.
			</text>
			<box flexDirection="column" marginTop={1}>
				{profiles.map((p, i) => {
					const at = ticked.indexOf(p.name);
					const u = usage[p.name];
					const spent = u?.fullUntil && u.fullUntil > now;
					const focused = cursor === i;
					return (
						<text
							key={p.name}
							fg={focused ? palette.selection : at >= 0 ? undefined : "gray"}
						>
							{focused ? "› " : "  "}
							{at >= 0 ? `[${at + 1}]` : "[ ]"} {p.name}
							{p.label && p.label !== p.name ? `  ${p.label}` : ""}
							{p.name === current ? "  (in use)" : ""}
							{u ? `  · ${describeUsage(u)}` : ""}
							{spent
								? ` · spent until ${clockTime(u.fullUntil as number)}`
								: ""}
						</text>
					);
				})}
			</box>
			<text marginTop={1}>
				Switch at{" "}
				<span fg={palette.selection}>
					<strong>{rotateAt}%</strong>
				</span>{" "}
				usage <span fg="gray">(←/→ change by 5)</span>
			</text>
			<text
				marginTop={1}
				fg={cursor === escRow ? palette.selection : undefined}
			>
				{cursor === escRow ? "› " : "  "}
				{escNew ? "[x]" : "[ ]"} New chat when go follows an Esc stop
			</text>
			<text
				marginTop={1}
				fg={cursor === escRow + 1 ? palette.selection : undefined}
			>
				{cursor === escRow + 1 ? "› " : "  "}
				<strong>
					[ Save:{" "}
					{ticked.length
						? `rotate ${ticked.join(" → ")}`
						: "no rotation (one profile)"}{" "}
					]
				</strong>
			</text>
			<text fg="gray" marginTop={1}>
				<em>
					↑/↓ move · Space tick (the number is the order) · a all/none · n Esc
					box · Enter save · Esc cancel
				</em>
			</text>
		</box>
	);
}
