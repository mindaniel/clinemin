import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	clearSavedTabs,
	isReturnToBrowser,
	RETURN_IDLE_MS,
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
		expect(raiseWindowScript({ pid: 4242 })).toContain("Get-Process -Id 4242");
		expect(raiseWindowScript({ port: 9233 })).toContain("-LocalPort 9233");
	});

	it("does nothing for a headless launch or a missing pid", () => {
		expect(() => raiseBrowserWindow(undefined, [])).not.toThrow();
		expect(() => raiseBrowserWindow(999_999, ["--headless=new"])).not.toThrow();
	});
});

describe("isReturnToBrowser", () => {
	it("raises only a browser the provider left for another and came back to", () => {
		const t = 1_000_000;
		const id = `test-${Math.random()}`;
		expect(isReturnToBrowser(id, 1, t)).toBe(false); // first use
		expect(isReturnToBrowser(id, 1, t + 1)).toBe(false); // same browser
		// Rotated to a browser not used yet: raised (the launch raises it too).
		expect(isReturnToBrowser(id, 2, t + 2)).toBe(true);
		// Back on port 1 after a long run on port 2.
		expect(isReturnToBrowser(id, 1, t + RETURN_IDLE_MS + 10)).toBe(true);
	});

	it("does not flip between two profiles in use at once", () => {
		const t = 2_000_000;
		const id = `test-${Math.random()}`;
		isReturnToBrowser(id, 1, t);
		isReturnToBrowser(id, 2, t + 1_000);
		expect(isReturnToBrowser(id, 1, t + 2_000)).toBe(false);
		expect(isReturnToBrowser(id, 2, t + 3_000)).toBe(false);
	});
});
