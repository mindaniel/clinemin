import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	clearSavedTabs,
	raiseBrowserWindow,
	raiseWindowScript,
} from "./browser-launch";

let dir: string | undefined;
afterEach(() => {
	if (dir) fs.rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

describe("clearSavedTabs", () => {
	it("drops the saved session and marks the last exit clean", () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "cline-tabs-"));
		const profile = path.join(dir, "Default");
		for (const sub of ["Sessions", "Sessions_Encrypted"]) {
			fs.mkdirSync(path.join(profile, sub), { recursive: true });
			fs.writeFileSync(path.join(profile, sub, "Tabs_1"), "x");
		}
		fs.writeFileSync(path.join(profile, "Cookies"), "keep");
		fs.writeFileSync(
			path.join(profile, "Preferences"),
			JSON.stringify({
				profile: { exit_type: "Crashed", name: "x" },
				session: { restore_on_startup: 1 },
			}),
		);
		clearSavedTabs(dir);
		expect(fs.existsSync(path.join(profile, "Sessions"))).toBe(false);
		expect(fs.existsSync(path.join(profile, "Sessions_Encrypted"))).toBe(false);
		// Logins live in other files and stay.
		expect(fs.readFileSync(path.join(profile, "Cookies"), "utf8")).toBe("keep");
		const prefs = JSON.parse(
			fs.readFileSync(path.join(profile, "Preferences"), "utf8"),
		);
		expect(prefs.profile).toEqual({
			exit_type: "Normal",
			exited_cleanly: true,
			name: "x",
		});
		expect(prefs.session.restore_on_startup).toBe(5);
	});

	it("never throws on a missing profile", () => {
		expect(() =>
			clearSavedTabs(path.join(os.tmpdir(), "cline-no-such-profile")),
		).not.toThrow();
	});
});

describe("raiseBrowserWindow", () => {
	it("targets the launched pid", () => {
		expect(raiseWindowScript(4242)).toContain("Get-Process -Id 4242");
	});

	it("does nothing for a headless launch or a missing pid", () => {
		expect(() => raiseBrowserWindow(undefined, [])).not.toThrow();
		expect(() => raiseBrowserWindow(999_999, ["--headless=new"])).not.toThrow();
	});
});
