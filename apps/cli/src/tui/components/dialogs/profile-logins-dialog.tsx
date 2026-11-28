import { sameAccountEmail } from "@cline/llms";
import type { ChoiceContext } from "@opentui-ui/dialog";
import { useDialogKeyboard } from "@opentui-ui/dialog/react";
import { useState } from "react";
import { palette } from "../../palette";

/**
 * `/profile` -> `r`: one profile's login on every web provider, as tick
 * boxes. Each row can be ticked to sign out (its Chrome directory is deleted,
 * closing that profile's browser first) and/or to sign in (a visible Chrome
 * opens on the site; the email is read once the login lands). Ticking both
 * swaps the account: sign out, then sign in fresh.
 */

export interface ProfileLoginRow {
	providerId: string;
	name: string;
	/** Email the site reports (live when its browser is open, else recorded). */
	email?: string;
	/** The profile directory exists: something may be signed in. */
	hasData: boolean;
	running: boolean;
}

export interface ProfileLoginsResult {
	signOut: string[];
	signIn: string[];
}

export function ProfileLoginsContent(
	props: ChoiceContext<ProfileLoginsResult | null> & {
		profile: string;
		/** The email the profile is meant to use, if known. */
		account?: string;
		rows: ProfileLoginRow[];
	},
) {
	const { resolve, dismiss, dialogId, rows, profile, account } = props;
	const [cursor, setCursor] = useState(0);
	const [signOut, setSignOut] = useState<string[]>([]);
	const [signIn, setSignIn] = useState<string[]>([]);
	const count = rows.length + 1; // last row: Apply

	const flip = (list: string[], id: string) =>
		list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

	useDialogKeyboard((key) => {
		if (key.name === "escape") return dismiss();
		if (key.name === "up" || (key.name === "tab" && key.shift)) {
			setCursor((c) => (c - 1 + count) % count);
			return;
		}
		if (key.name === "down" || key.name === "tab") {
			setCursor((c) => (c + 1) % count);
			return;
		}
		const row = rows[cursor];
		if ((key.name === "o" || key.name === "left") && row) {
			setSignOut((l) => flip(l, row.providerId));
			return;
		}
		if ((key.name === "i" || key.name === "right") && row) {
			setSignIn((l) => flip(l, row.providerId));
			return;
		}
		if (key.name === "space" && row) {
			// Cycles: nothing -> sign out -> sign in -> both -> nothing.
			const out = signOut.includes(row.providerId);
			const inn = signIn.includes(row.providerId);
			const [nextOut, nextIn] =
				!out && !inn
					? [true, false]
					: out && !inn
						? [false, true]
						: !out && inn
							? [true, true]
							: [false, false];
			if (nextOut !== out) setSignOut((l) => flip(l, row.providerId));
			if (nextIn !== inn) setSignIn((l) => flip(l, row.providerId));
			return;
		}
		if (key.name === "x") {
			setSignOut((l) =>
				l.length === rows.length ? [] : rows.map((r) => r.providerId),
			);
			return;
		}
		if (key.name === "return") {
			if (!signOut.length && !signIn.length) return dismiss();
			resolve({ signOut, signIn });
		}
	}, dialogId);

	const width = Math.max(...rows.map((r) => r.name.length));
	return (
		<box flexDirection="column" paddingX={1}>
			<text>
				<strong>Logins of profile {profile}</strong>
				{account ? <span fg="gray"> (meant for {account})</span> : null}
			</text>
			<text fg="gray">
				Tick what to sign out and what to sign in. Both on one row swaps the
				account. Rows in yellow are signed in with a different email.
			</text>
			<box flexDirection="column" marginTop={1}>
				<text fg="gray">
					{"    "}
					{"".padEnd(width)} out in
				</text>
				{rows.map((row, i) => {
					const focused = cursor === i;
					const out = signOut.includes(row.providerId);
					const inn = signIn.includes(row.providerId);
					const mismatch =
						!!row.email && !!account && !sameAccountEmail(row.email, account);
					const state = row.email
						? row.email
						: row.hasData
							? "data on disk, email not read yet"
							: "signed out";
					return (
						<text
							key={row.providerId}
							fg={
								focused
									? palette.selection
									: mismatch
										? "yellow"
										: row.hasData
											? undefined
											: "gray"
							}
						>
							{focused ? "› " : "  "}
							{row.name.padEnd(width)} {out ? "[x]" : "[ ]"}{" "}
							{inn ? "[x]" : "[ ]"} {state}
							{row.running ? " · open" : ""}
							{mismatch ? " · not the profile's email" : ""}
						</text>
					);
				})}
			</box>
			<text
				marginTop={1}
				fg={cursor === rows.length ? palette.selection : undefined}
			>
				{cursor === rows.length ? "› " : "  "}
				<strong>
					[ Apply: sign out {signOut.length || "none"}, sign in{" "}
					{signIn.length || "none"} ]
				</strong>
			</text>
			<text fg="gray" marginTop={1}>
				<em>
					↑/↓ move · o/← sign out · i/→ sign in · Space cycle · x all out ·
					Enter apply · Esc cancel
				</em>
			</text>
		</box>
	);
}
