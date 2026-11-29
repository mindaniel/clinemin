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
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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
export function raiseWindowScript(pid: number): string {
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
$p = Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop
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
	if (process.platform !== "win32" || !pid) return;
	if (args.some((arg) => arg.startsWith("--headless"))) return;
	try {
		const encoded = Buffer.from(raiseWindowScript(pid), "utf16le").toString(
			"base64",
		);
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
