import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CLINE_RUN_AS_HUB_DAEMON_ENV,
	isHubDaemonProcess,
	isHubProtocolCompatible,
	resolveClineBuildEnv,
	withResolvedClineBuildEnv,
} from "@cline/shared";
import {
	rememberRecoverableLocalHubUrl,
	requestHubShutdown,
	verifyHubConnection,
} from "../client";
import {
	clearHubDiscovery,
	createHubServerUrl,
	type HubOwnerContext,
	type HubServerProbeRecord,
	probeHubServer,
	readHubDiscovery,
	resolveClineDataDir,
} from "../discovery";
import {
	type HubEndpointOverrides,
	resolveHubEndpointOptions,
} from "../discovery/defaults";
import {
	resolveProductionHubOwnerContext,
	resolveSharedHubOwnerContext,
} from "../discovery/workspace";

// A source-run hub loads every provider and connector before it listens,
// which took 10s on a busy machine; 8s timed /restart out on a hub that was
// about to come up.
const HUB_STARTUP_TIMEOUT_MS = 30_000;
const HUB_STARTUP_POLL_MS = 200;
const HUB_RETIRE_TIMEOUT_MS = 3_000;
const HUB_RETIRE_POLL_MS = 100;
// A running hub rewrites a missing discovery record every 3s
// (HUB_DISCOVERY_REPAIR_INTERVAL_MS); allow two rounds of that.
const HUB_DISCOVERY_REPAIR_WAIT_MS = 7_000;
const HUB_SPAWN_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000];
const COMPILED_BUN_HUB_DAEMON_ARG = "--cline-hub-daemon";

function endpointArgs(endpoint: HubEndpointOverrides): string[] {
	return [
		...(endpoint.host ? ["--host", endpoint.host] : []),
		...(typeof endpoint.port === "number"
			? ["--port", String(endpoint.port)]
			: []),
		...(endpoint.pathname ? ["--pathname", endpoint.pathname] : []),
	];
}

/** Rotate the daemon log once it passes this size. */
const HUB_LOG_MAX_BYTES = 32 * 1024 * 1024;
/** How many rotated generations to keep beside the live log. */
const HUB_LOG_KEPT_GENERATIONS = 2;

/**
 * Roll the daemon log over when it has grown too large.
 *
 * The daemon writes an unfiltered stream of its own stdout and stderr straight
 * into one append-only file, for as long as the daemon lives — and it emits a
 * heartbeat line per active run every ten seconds, so an idle-looking machine
 * still produces steady output. Left alone this file reached 1.27 GB.
 *
 * Rotation happens here, at open time, rather than while the daemon runs: the
 * log is handed to `spawn` as a raw file descriptor, so nothing is watching its
 * size afterwards and renaming the file out from under a live fd would not free
 * the space anyway. One rotation per daemon start bounds the total across
 * restarts, which is where the growth actually came from.
 */
function rotateHubLogIfLarge(logPath: string): void {
	try {
		if (statSync(logPath).size < HUB_LOG_MAX_BYTES) {
			return;
		}
	} catch {
		// No log yet, or it cannot be inspected: nothing to rotate.
		return;
	}

	try {
		// Drop the oldest generation first, then shift the rest down, so
		// `.1` is always the most recent rotation.
		rmSync(`${logPath}.${HUB_LOG_KEPT_GENERATIONS}`, { force: true });
		for (let i = HUB_LOG_KEPT_GENERATIONS - 1; i >= 1; i--) {
			try {
				renameSync(`${logPath}.${i}`, `${logPath}.${i + 1}`);
			} catch {
				// That generation does not exist yet.
			}
		}
		renameSync(logPath, `${logPath}.1`);
	} catch {
		// Rotation is best-effort. A failure here must not stop the daemon from
		// starting — losing log rotation is far better than losing the hub.
	}
}

function openDetachedHubLogFile(): { fd: number; logPath: string } | undefined {
	try {
		const logPath = join(resolveClineDataDir(), "logs", "hub-daemon.log");
		mkdirSync(dirname(logPath), { recursive: true });
		rotateHubLogIfLarge(logPath);
		return { fd: openSync(logPath, "a"), logPath };
	} catch {
		return undefined;
	}
}

function resolveDefaultHubOwnerContext() {
	return resolveClineBuildEnv() === "production"
		? resolveProductionHubOwnerContext()
		: resolveSharedHubOwnerContext();
}

function isCompatibleHubRecord(record: HubServerProbeRecord): boolean {
	return isHubProtocolCompatible(record).compatible;
}

function withMatchingDiscoveryRetirementMetadata(
	probe: HubServerProbeRecord,
	discovered: { url?: string; authToken?: string; pid?: number } | undefined,
	expectedUrl: string,
): HubServerProbeRecord {
	if (!discovered || discovered.url !== expectedUrl) {
		return probe;
	}
	return {
		...probe,
		authToken: probe.authToken ?? discovered.authToken,
		pid: probe.pid ?? discovered.pid,
	};
}

async function safeProbeHubServer(
	url: string,
	authToken?: string,
): Promise<HubServerProbeRecord | undefined> {
	try {
		return await probeHubServer(url, { authToken });
	} catch {
		return undefined;
	}
}

async function waitForHubToRetire(
	url: string,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const healthy = await safeProbeHubServer(url);
		if (!healthy?.url) {
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, HUB_RETIRE_POLL_MS));
	}
	return false;
}

/**
 * Wait for the hub listening at `url` to put its discovery record back, and
 * return the URL and token once a connection with them works.
 */
async function waitForRepairedDiscovery(
	discoveryPath: string,
	url: string,
): Promise<DetachedHubResolution | undefined> {
	const deadline = Date.now() + HUB_DISCOVERY_REPAIR_WAIT_MS;
	while (Date.now() < deadline) {
		const record = await readHubDiscovery(discoveryPath);
		if (
			record?.url === url &&
			record.authToken &&
			(await verifyHubConnection(url, { authToken: record.authToken }))
		) {
			return { url, authToken: record.authToken };
		}
		await new Promise((resolve) => setTimeout(resolve, HUB_STARTUP_POLL_MS));
	}
	return undefined;
}

async function retireDiscoveredHub(
	record: { url: string; authToken?: string; pid?: number },
	discoveryPath: string,
): Promise<boolean> {
	await requestHubShutdown(record.url, record.authToken).catch(() => false);
	if (record.pid) {
		try {
			process.kill(record.pid, "SIGTERM");
		} catch {
			// Best-effort cleanup only. A compatible hub may still start on a fallback port.
		}
	}
	const retired = await waitForHubToRetire(record.url, HUB_RETIRE_TIMEOUT_MS);
	await clearHubDiscovery(discoveryPath, record).catch(() => undefined);
	return retired;
}

/** PIDs listening on a local TCP port, or none when the lookup fails. */
function listListeningPids(port: number): number[] {
	const pids = new Set<number>();
	if (process.platform === "win32") {
		const result = spawnSync("netstat", ["-ano", "-p", "TCP"], {
			encoding: "utf8",
			windowsHide: true,
		});
		for (const line of (result.stdout || "").split(/\r?\n/)) {
			// Proto  Local Address  Foreign Address  State  PID
			const parts = line.trim().split(/\s+/);
			if (parts[3] === "LISTENING" && parts[1]?.endsWith(`:${port}`)) {
				pids.add(Number.parseInt(parts[4] || "", 10));
			}
		}
	} else {
		const result = spawnSync(
			"lsof",
			["-nP", `-tiTCP:${port}`, "-sTCP:LISTEN"],
			{ encoding: "utf8" },
		);
		for (const line of (result.stdout || "").split(/\s+/)) {
			pids.add(Number.parseInt(line, 10));
		}
	}
	return [...pids].filter(
		(pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid,
	);
}

/** True when `pid` runs as the current OS user; false when unknown. */
function isOwnProcess(pid: number): boolean {
	try {
		const username = userInfo().username;
		if (process.platform === "win32") {
			const result = spawnSync(
				"tasklist",
				[
					"/FI",
					`PID eq ${pid}`,
					"/FI",
					`USERNAME eq ${username}`,
					"/NH",
					"/FO",
					"CSV",
				],
				{ encoding: "utf8", windowsHide: true },
			);
			return (result.stdout || "").includes(`"${pid}"`);
		}
		const result = spawnSync("ps", ["-o", "user=", "-p", String(pid)], {
			encoding: "utf8",
		});
		return (result.stdout || "").trim() === username;
	} catch {
		return false;
	}
}

/**
 * Stop a hub that answers on `url` but has no discovery record and never
 * writes one back: a build from before the record was self-repairing, whose
 * record a restart deleted. Without its auth token nothing can connect to it
 * or ask it to shut down, and it holds the fixed port, so a new hub cannot
 * start either. Its `/health` reply already proved it is a Cline hub, so the
 * process listening on that port is killed, but only when it is this user's:
 * on a shared machine it may be another user's hub, which is not ours to stop.
 */
async function retireOrphanedHub(url: string): Promise<boolean> {
	const port = Number(new URL(url).port);
	if (!port) {
		return false;
	}
	for (const pid of listListeningPids(port)) {
		if (!isOwnProcess(pid)) {
			continue;
		}
		try {
			if (process.platform === "win32") {
				// `/T` takes the hub's children with it, which `process.kill` cannot.
				spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
					windowsHide: true,
				});
			} else {
				process.kill(pid, "SIGTERM");
			}
		} catch {
			// Best-effort; the caller reports the hub if it is still there.
		}
	}
	return waitForHubToRetire(url, HUB_RETIRE_TIMEOUT_MS);
}

async function retireIncompatibleHub(
	record: HubServerProbeRecord,
	discoveryPath: string,
): Promise<boolean> {
	if (isCompatibleHubRecord(record)) {
		return true;
	}
	return retireDiscoveredHub(record, discoveryPath);
}

/**
 * Pre-singleton production builds tracked the local hub under the shared
 * owner discovery path and spawned daemons on random fallback ports. Those
 * daemons are invisible to the production owner context, so nothing would
 * ever reuse or stop them. Retire the recorded legacy hub (its record carries
 * the auth token and pid needed for a graceful stop) and clear the legacy
 * record so upgrades do not leave orphaned daemons running stale code.
 */
async function retireLegacySharedHub(owner: HubOwnerContext): Promise<void> {
	if (resolveClineBuildEnv() !== "production") {
		return;
	}
	const legacy = resolveSharedHubOwnerContext();
	if (legacy.discoveryPath === owner.discoveryPath) {
		return;
	}
	const record = await readHubDiscovery(legacy.discoveryPath);
	if (record?.url) {
		await retireDiscoveredHub(record, legacy.discoveryPath);
	} else {
		await clearHubDiscovery(legacy.discoveryPath).catch(() => undefined);
	}
}

function resolveDaemonEntryPath(): string {
	const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
	return fileURLToPath(new URL(`./entry.${extension}`, import.meta.url));
}

/**
 * Grace period before an unused auto-spawned hub exits.
 *
 * Long enough to survive the gap between one CLI run ending and the next
 * starting, short enough that a forgotten daemon does not sit there holding a
 * stale build for the rest of the day.
 */
const DEFAULT_HUB_IDLE_SHUTDOWN_MS = 20_000;

function resolveLaunchCommand(
	workspaceRoot: string,
	endpoint: HubEndpointOverrides,
): {
	launcher: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
} {
	const daemonEntryPath = resolveDaemonEntryPath();
	const execPath = process.execPath?.trim();
	if (!execPath) {
		throw new Error("unable to resolve runtime executable for hub daemon");
	}
	const isBunRuntime = basename(execPath).toLowerCase().includes("bun");
	const isCompiledBunEmbeddedEntry = daemonEntryPath.startsWith("/$bunfs/");
	const useDevelopmentConditions =
		isBunRuntime && daemonEntryPath.toLowerCase().endsWith(".ts");
	const entryArgs = isCompiledBunEmbeddedEntry
		? [COMPILED_BUN_HUB_DAEMON_ARG]
		: [
				...(useDevelopmentConditions ? ["--conditions=development"] : []),
				daemonEntryPath,
			];
	return {
		launcher: execPath,
		args: [...entryArgs, "--cwd", workspaceRoot, ...endpointArgs(endpoint)],
		cwd: workspaceRoot,
		env: {
			...withResolvedClineBuildEnv(process.env),
			CLINE_NO_INTERACTIVE: "1",
			[CLINE_RUN_AS_HUB_DAEMON_ENV]: "1",
			// A daemon nobody asked for should not outlive the thing that needed
			// it. This one was spawned on demand, so it exits once its last
			// client disconnects and no session is still running — which also
			// means the next run picks up a fresh build instead of silently
			// reusing the modules this process loaded at startup.
			CLINE_HUB_IDLE_SHUTDOWN_MS:
				process.env.CLINE_HUB_IDLE_SHUTDOWN_MS ??
				String(DEFAULT_HUB_IDLE_SHUTDOWN_MS),
		},
	};
}

function isTextFileBusyError(error: unknown): boolean {
	if (!error || typeof error !== "object") {
		return false;
	}
	const code = "code" in error ? error.code : undefined;
	if (code === "ETXTBSY") {
		return true;
	}
	const message = "message" in error ? error.message : undefined;
	return typeof message === "string" && message.includes("ETXTBSY");
}

export function spawnDetachedHubServer(
	workspaceRoot: string,
	endpoint: HubEndpointOverrides = {},
): void {
	if (isHubDaemonProcess()) {
		return;
	}
	const command = resolveLaunchCommand(workspaceRoot, endpoint);
	const logFile = openDetachedHubLogFile();
	try {
		const child = spawn(command.launcher, command.args, {
			detached: true,
			stdio: logFile ? ["ignore", logFile.fd, logFile.fd] : "ignore",
			env: command.env,
			cwd: command.cwd,
			// Prevent a console window from appearing on Windows; detached
			// processes otherwise allocate a new visible console.
			windowsHide: true,
		});
		child.unref();
	} finally {
		if (logFile) {
			closeSync(logFile.fd);
		}
	}
}

export async function spawnDetachedHubServerWithRetry(
	workspaceRoot: string,
	endpoint: HubEndpointOverrides = {},
): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			spawnDetachedHubServer(workspaceRoot, endpoint);
			return;
		} catch (error) {
			const delay = HUB_SPAWN_RETRY_DELAYS_MS[attempt];
			if (!isTextFileBusyError(error) || delay === undefined) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

export function prewarmDetachedHubServer(
	workspaceRoot: string,
	endpoint: HubEndpointOverrides & { allowPortFallback?: boolean } = {},
): void {
	if (isHubDaemonProcess()) {
		return;
	}
	const owner = resolveDefaultHubOwnerContext();
	const resolvedEndpoint = resolveHubEndpointOptions(endpoint);
	const expectedUrl = createHubServerUrl(
		resolvedEndpoint.host,
		resolvedEndpoint.port,
		resolvedEndpoint.pathname,
	);
	const shouldUseFallbackPort =
		endpoint.allowPortFallback === true && resolvedEndpoint.port !== 0;
	void retireLegacySharedHub(owner)
		.catch(() => undefined)
		.then(() => readHubDiscovery(owner.discoveryPath))
		.then(async (discovered) => {
			let retiredUnusableDiscovery = false;
			if (discovered?.url) {
				if (!discovered.authToken) {
					retiredUnusableDiscovery = true;
					const retired = await retireDiscoveredHub(
						discovered,
						owner.discoveryPath,
					);
					if (!retired && !shouldUseFallbackPort) {
						return;
					}
				} else {
					const healthy = await safeProbeHubServer(
						discovered.url,
						discovered.authToken,
					);
					if (
						healthy?.url &&
						isCompatibleHubRecord(healthy) &&
						(await verifyHubConnection(healthy.url, {
							authToken: discovered.authToken,
						}))
					) {
						return;
					}
					if (healthy?.url) {
						await retireIncompatibleHub(
							{ ...healthy, authToken: discovered.authToken },
							owner.discoveryPath,
						);
					} else {
						await clearHubDiscovery(owner.discoveryPath, discovered).catch(
							() => undefined,
						);
					}
				}
			}
			const expected = await safeProbeHubServer(expectedUrl);
			if (expected?.url) {
				if (isCompatibleHubRecord(expected)) {
					if (!shouldUseFallbackPort || !retiredUnusableDiscovery) {
						return;
					}
				} else {
					const retiredExpected = await retireIncompatibleHub(
						{ ...expected, authToken: undefined },
						owner.discoveryPath,
					);
					if (!retiredExpected && !shouldUseFallbackPort) {
						return;
					}
				}
			}
			const spawnEndpoint = shouldUseFallbackPort
				? { ...resolvedEndpoint, port: 0 }
				: resolvedEndpoint;
			await spawnDetachedHubServerWithRetry(workspaceRoot, spawnEndpoint);
		})
		.catch(() => {
			// best-effort prewarm only
		});
}

export interface DetachedHubResolution {
	url: string;
	authToken: string;
}

export async function ensureDetachedHubServer(
	workspaceRoot: string,
	endpointOverrides: HubEndpointOverrides & {
		allowPortFallback?: boolean;
	} = {},
): Promise<DetachedHubResolution> {
	const owner = resolveDefaultHubOwnerContext();
	const hasExplicitEndpoint =
		endpointOverrides.host !== undefined ||
		endpointOverrides.port !== undefined ||
		endpointOverrides.pathname !== undefined ||
		!!process.env.CLINE_HUB_PORT?.trim();
	const endpoint = resolveHubEndpointOptions(endpointOverrides);
	const expectedUrl = createHubServerUrl(
		endpoint.host,
		endpoint.port,
		endpoint.pathname,
	);
	const rememberIfManaged = (
		result: DetachedHubResolution,
	): DetachedHubResolution => {
		if (!hasExplicitEndpoint) {
			rememberRecoverableLocalHubUrl(result.url, result.authToken);
		}
		return result;
	};
	await retireLegacySharedHub(owner).catch(() => undefined);
	const discovered = await readHubDiscovery(owner.discoveryPath);
	let retiredUnusableDiscovery = false;
	if (discovered?.url) {
		const discoveredAuthToken = discovered.authToken;
		if (!discoveredAuthToken) {
			retiredUnusableDiscovery = true;
			await retireDiscoveredHub(discovered, owner.discoveryPath);
		} else {
			const healthy = await safeProbeHubServer(
				discovered.url,
				discoveredAuthToken,
			);
			if (
				healthy?.url &&
				isCompatibleHubRecord(healthy) &&
				(await verifyHubConnection(healthy.url, {
					authToken: discoveredAuthToken,
				}))
			) {
				return rememberIfManaged({
					url: healthy.url,
					authToken: discoveredAuthToken,
				});
			}
			if (healthy?.url) {
				await retireIncompatibleHub(
					{ ...healthy, authToken: discoveredAuthToken },
					owner.discoveryPath,
				);
			} else {
				await clearHubDiscovery(owner.discoveryPath, discovered).catch(
					() => undefined,
				);
			}
		}
	}
	const expected = await safeProbeHubServer(expectedUrl);
	if (expected?.url) {
		const expectedForRetirement = withMatchingDiscoveryRetirementMetadata(
			expected,
			discovered,
			expectedUrl,
		);
		if (isCompatibleHubRecord(expected)) {
			// Its record may have been deleted by the cleanup of the hub it
			// replaced; a running hub writes it back within a few seconds.
			const repaired = await waitForRepairedDiscovery(
				owner.discoveryPath,
				expectedUrl,
			);
			if (repaired) {
				return rememberIfManaged(repaired);
			}
			if (!(await retireOrphanedHub(expectedUrl))) {
				const upgradeHint = retiredUnusableDiscovery
					? " This can happen immediately after upgrading from a build that wrote an empty hub auth token; run 'cline doctor fix' to stop the old daemon and repair local hub discovery."
					: "";
				throw new Error(
					`A compatible Cline Hub is already running at ${expectedUrl}, but its discovery record is missing or unreadable. Run 'cline doctor fix' to repair local hub discovery.${upgradeHint}`,
				);
			}
		} else {
			const retiredExpected = await retireIncompatibleHub(
				expectedForRetirement,
				owner.discoveryPath,
			);
			if (
				!retiredExpected &&
				endpointOverrides.allowPortFallback !== true &&
				endpoint.port !== 0
			) {
				throw new Error(
					`An incompatible Cline Hub is already running at ${expectedUrl} and could not be retired automatically. Run 'cline doctor fix' to stop stale hub daemons before starting a new hub.`,
				);
			}
		}
	}
	const shouldUseFallbackPort =
		endpointOverrides.allowPortFallback === true && endpoint.port !== 0;
	const spawnEndpoint = shouldUseFallbackPort
		? { ...endpoint, port: 0 }
		: endpoint;
	await spawnDetachedHubServerWithRetry(workspaceRoot, spawnEndpoint);
	const deadline = Date.now() + HUB_STARTUP_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const nextDiscovery = await readHubDiscovery(owner.discoveryPath);
		if (nextDiscovery?.url && nextDiscovery.authToken) {
			const healthy = await safeProbeHubServer(
				nextDiscovery.url,
				nextDiscovery.authToken,
			);
			if (
				healthy?.url &&
				isCompatibleHubRecord(healthy) &&
				(await verifyHubConnection(healthy.url, {
					authToken: nextDiscovery.authToken,
				}))
			) {
				return rememberIfManaged({
					url: healthy.url,
					authToken: nextDiscovery.authToken,
				});
			}
		}
		const nextExpected = await safeProbeHubServer(expectedUrl);
		if (nextExpected?.url && !isCompatibleHubRecord(nextExpected)) {
			const expectedForRetirement = withMatchingDiscoveryRetirementMetadata(
				nextExpected,
				nextDiscovery,
				expectedUrl,
			);
			const retiredExpected = await retireIncompatibleHub(
				expectedForRetirement,
				owner.discoveryPath,
			);
			if (
				!retiredExpected &&
				endpointOverrides.allowPortFallback !== true &&
				endpoint.port !== 0
			) {
				throw new Error(
					`An incompatible Cline Hub is still running at ${expectedUrl} and could not be retired automatically. Run 'cline doctor fix' to stop stale hub daemons before starting a new hub.`,
				);
			}
		}
		await new Promise((resolve) => setTimeout(resolve, HUB_STARTUP_POLL_MS));
	}
	throw new Error("Timed out waiting for detached hub startup.");
}
