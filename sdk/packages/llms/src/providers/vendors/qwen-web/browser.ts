import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { claimBrowserPort } from "../tool-pipeline/browser-claims";
import { restartBrowserIfRequested } from "../tool-pipeline/browser-idle";
import {
	noteBrowserInUse,
	raiseBrowserWindow,
} from "../tool-pipeline/browser-launch";
import {
	browserNotFoundMessage,
	findChromePath,
	NO_BROWSER_SIGNIN_ARG,
	NO_THROTTLE_ARGS,
	prepareBrowserProfile,
} from "../tool-pipeline/browser-path";
import { registerLaunchedBrowser } from "../tool-pipeline/browser-processes";
import {
	closeBrowserIfModeChanged,
	resolveHeadless,
} from "../tool-pipeline/browser-visibility";
import {
	CdpClient,
	connectCdp,
	isEndpointUp,
	waitForEndpoint,
} from "../tool-pipeline/cdp-client";
import {
	dropPooledCdp,
	getPooledCdp,
	setPooledCdp,
} from "../tool-pipeline/cdp-pool";
import {
	CONFIG_DIR,
	QWEN_WEB_URL,
	type QwenWebV2RuntimeConfig,
} from "./config";

export { CdpClient, connectCdp, isEndpointUp, waitForEndpoint };

// ── Module-level state ─────────────────────────────────────────────────────

export async function connectBrowser(
	config: QwenWebV2RuntimeConfig,
): Promise<CdpClient> {
	// Connections are pooled per port, so two sessions on two profiles each
	// keep their own socket. A single cached slot made them close each
	// other's on every turn. See tool-pipeline/cdp-pool.ts.
	// Tab in the TUI switched hidden/visible: restart Chrome in the new mode.
	// Back on a browser a profile rotation left behind: bring it forward.
	noteBrowserInUse("qwen-web", config.debugPort);
	if (await closeBrowserIfModeChanged(config.debugPort)) {
		dropPooledCdp("qwen-web", config.debugPort);
	}
	// A page that froze on the last turn: start the browser afresh.
	await restartBrowserIfRequested(config.debugPort);
	const pooled = getPooledCdp<CdpClient>("qwen-web", config.debugPort);
	if (pooled) return pooled;

	const connectTimeoutMs = Math.max(config.launchTimeoutMs, 30000);

	if (await isEndpointUp(config.debugPort)) {
		// Attaching to a browser someone else launched. We do not own it and
		// must never kill it, but the claim tells whoever DOES own it not to
		// close it out from under this session. See browser-claims.ts.
		claimBrowserPort(config.debugPort);
		const cdp = await connectCdp(
			config.debugPort,
			connectTimeoutMs,
			"qwen-web",
		);
		setPooledCdp("qwen-web", config.debugPort, cdp);
		return cdp;
	}

	const executablePath = config.chromePath ?? findChromePath();
	if (!executablePath) {
		throw new Error(
			browserNotFoundMessage(
				"~/.cline/qwen-web/config.json",
				"QWEN_WEB_CHROME_PATH",
			),
		);
	}
	const profileDir = config.profileDir ?? path.join(CONFIG_DIR, "profile");
	fs.mkdirSync(profileDir, { recursive: true });
	prepareBrowserProfile(profileDir);

	const args = [
		`--remote-debugging-port=${config.debugPort}`,
		`--user-data-dir=${profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
		NO_BROWSER_SIGNIN_ARG,
		...NO_THROTTLE_ARGS,
		"--remote-allow-origins=*",
		QWEN_WEB_URL,
	];
	if (resolveHeadless(config.headless)) args.push("--headless=new");

	const child = spawn(executablePath, args, {
		detached: true,
		stdio: "ignore",
	});
	child.unref();
	// Launched from the hidden hub, so it would open behind other windows.
	raiseBrowserWindow(child.pid, args);
	// We own this browser, so the CLI can close it on exit instead of leaving
	// it holding the debug port. See tool-pipeline/browser-processes.ts.
	if (child.pid) {
		registerLaunchedBrowser({
			providerId: "qwen-web",
			pid: child.pid,
			debugPort: config.debugPort,
		});
	}

	try {
		await waitForEndpoint(config.debugPort, config.launchTimeoutMs);
	} catch (err) {
		throw new Error(
			`Failed to launch Chrome for Qwen Web: ${(err as Error).message}. ` +
				"If Chrome is already running with this profile, close it or set a different QWEN_WEB_PROFILE_DIR.",
		);
	}
	const cdp = await connectCdp(config.debugPort, connectTimeoutMs, "qwen-web");
	setPooledCdp("qwen-web", config.debugPort, cdp);
	return cdp;
}
