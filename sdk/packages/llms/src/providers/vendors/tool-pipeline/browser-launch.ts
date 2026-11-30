/**
 * Two launch-time fixes shared by every browser-driven web provider.
 *
 * Saved tabs. The CLI closes the browsers it launched by killing them, so
 * Edge and Chrome think they crashed and reopen the last session's tabs on the
 * next launch. Each provider then attaches to the first tab on its site, which
 * could be a chat from the last run, and a turn went to the wrong chat.
 * `clearSavedTabs` deletes the saved session and marks the last exit clean
 * before launch, so the browser opens only the URL it is given. Cookies,
 * logins and history live in other files and are kept.
 *
 * Window to the front. The hub launches the browser from a hidden background
 * process, and Windows does not let such a process take the foreground, so
 * the window opened behind whatever the user had in front. A page behind
 * other windows can be throttled and fail to load. `raiseBrowserWindow`
 * brings it forward. Windows only; elsewhere the new window comes up in front
 * as it is.
 *
 * Coming back to a browser. A profile switch (a /runbatch rotation on a usage
 * limit) leaves the old profile's browser open, under the new one's. When the
 * run rotates back, the provider reconnects to the old browser rather than
 * launching it, so `noteBrowserInUse` raises it then.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { touchBrowser } from "./browser-idle";
import { processGlobal } from "./process-global";

/** Saved-session folders, Chrome's and Edge's encrypted copy. */
const SESSION_DIRS = ["Sessions", "Sessions_Encrypted"];

/**
 * Remove the profile's saved tabs and mark its last exit as clean. Call it
 * only while no browser holds `userDataDir`. Never throws.
 */
export function clearSavedTabs(userDataDir: string): void {
	const profile = path.join(userDataDir, "Default");
	for (const dir of SESSION_DIRS) {
		try {
			fs.rmSync(path.join(profile, dir), { recursive: true, force: true });
		} catch {
			// A locked file keeps its tabs; the tab check in each provider still
			// navigates to the right chat.
		}
	}
	try {
		const preferencesPath = path.join(profile, "Preferences");
		if (!fs.existsSync(preferencesPath)) return;
		const prefs = JSON.parse(fs.readFileSync(preferencesPath, "utf8"));
		prefs.profile ??= {};
		prefs.profile.exit_type = "Normal";
		prefs.profile.exited_cleanly = true;
		prefs.session ??= {};
		// 5: open the new tab page (here, the URL on the command line), not the
		// last session.
		prefs.session.restore_on_startup = 5;
		fs.writeFileSync(preferencesPath, JSON.stringify(prefs));
	} catch {
		// An unreadable Preferences file is launched as it is.
	}
}

/**
 * The PowerShell that raises `pid`'s main window. A synthetic Alt press makes
 * this process the last one to receive input, which is what Windows asks of a
 * process before it lets it call SetForegroundWindow.
 */
export function raiseWindowScript(
	target: { pid: number } | { port: number },
): string {
	const find =
		"pid" in target
			? `$p = Get-Process -Id ${Math.trunc(target.pid)} -ErrorAction Stop`
			: `$owner = (Get-NetTCPConnection -LocalPort ${Math.trunc(target.port)} -State Listen -ErrorAction Stop | Select-Object -First 1).OwningProcess
$p = Get-Process -Id $owner -ErrorAction Stop`;
	return `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class ClineRaise {
 [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
 [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
 public static bool Raise(IntPtr h) {
  if (IsIconic(h)) ShowWindow(h, 9);
  keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
  return SetForegroundWindow(h);
 }
}
"@
${find}
for ($i = 0; $i -lt 60 -and $p.MainWindowHandle -eq 0; $i++) { Start-Sleep -Milliseconds 250; $p.Refresh() }
if ($p.MainWindowHandle -ne 0) { [void][ClineRaise]::Raise($p.MainWindowHandle) }
`;
}

/**
 * Bring the window of a browser just launched with `args` to the front. Skips
 * a headless launch, which has no window. Fire and forget: never throws and
 * never delays the launch.
 */
export function raiseBrowserWindow(
	pid: number | undefined,
	args: readonly string[],
): void {
	if (!pid) return;
	if (args.some((arg) => arg.startsWith("--headless"))) return;
	runRaiseScript(raiseWindowScript({ pid }));
}

/**
 * A browser left alone this long and then picked up again, after the provider
 * was on another profile's browser, is one a rotation came back to. Two
 * terminals using two profiles at once keep both ports busy, so they never
 * pass this and do not pull each other's windows forward on every turn.
 */
export const RETURN_IDLE_MS = 2 * 60_000;

const browserUse = () =>
	processGlobal("browserUse", () => ({
		lastPort: new Map<string, number>(),
		usedAt: new Map<number, number>(),
	}));

/**
 * Record that `providerId` is about to use the browser on `port`, and say
 * whether that is a return to a browser it left for another profile's.
 */
export function isReturnToBrowser(
	providerId: string,
	port: number,
	now: number = Date.now(),
): boolean {
	const use = browserUse();
	const previousPort = use.lastPort.get(providerId);
	const previousUse = use.usedAt.get(port);
	use.lastPort.set(providerId, port);
	use.usedAt.set(port, now);
	if (previousPort === undefined || previousPort === port) return false;
	return previousUse === undefined || now - previousUse >= RETURN_IDLE_MS;
}

/**
 * Call at the start of each turn's browser connect. Raises the browser when
 * the provider has come back to it from another profile's (see
 * `isReturnToBrowser`). A headless browser has no window, so nothing shows.
 */
export function noteBrowserInUse(providerId: string, port: number): void {
	touchBrowser(providerId, port);
	if (isReturnToBrowser(providerId, port)) {
		runRaiseScript(raiseWindowScript({ port }));
	}
}

function runRaiseScript(script: string): void {
	if (process.platform !== "win32") return;
	try {
		const encoded = Buffer.from(script, "utf16le").toString("base64");
		spawn(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-WindowStyle",
				"Hidden",
				"-EncodedCommand",
				encoded,
			],
			{ detached: true, stdio: "ignore", windowsHide: true },
		)
			.on("error", () => {})
			.unref();
	} catch {
		// No PowerShell: the window opens where Windows puts it.
	}
}
