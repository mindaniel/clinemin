/**
 * Which account a web provider's Chrome is signed in with.
 *
 * Every site has an endpoint that returns the signed-in user. Each probe below
 * runs inside the site's own page (its cookies, its token), so nothing here
 * handles credentials: only the email comes back. Used to record, per profile
 * and per provider, the email actually in use (`/profile` shows it and the
 * status bar warns when one profile mixes accounts).
 */

import { CdpClient } from "./deepseek-web-v2/browser";
import { setBrowserProfileProviderAccount } from "./tool-pipeline/browser-profiles";
import { readBrowserVersion } from "./tool-pipeline/browser-visibility";

interface AccountProbe {
	/** Host of the site's page, to find its tab. */
	host: string;
	/** Expression resolving to the email (or phone) string, or null. */
	expression: string;
}

const EMAIL_RE = String.raw`/^[^\s@]+@[^\s@]+\.[^\s@]+$/`;

/** Find an email anywhere in a JSON body, a few levels deep. */
const FIND_EMAIL = `const findEmail = (value, depth = 0) => {
	if (!value || depth > 4) return null;
	if (typeof value === "string") return ${EMAIL_RE}.test(value) ? value : null;
	if (typeof value !== "object") return null;
	for (const key of ["email_address", "email", "emailAddress"]) {
		if (typeof value[key] === "string" && ${EMAIL_RE}.test(value[key])) return value[key];
	}
	for (const child of Object.values(value)) {
		const found = findEmail(child, depth + 1);
		if (found) return found;
	}
	return null;
};
const getJson = async (url, init) => {
	try {
		const res = await fetch(url, { credentials: "include", ...init });
		return res.ok ? await res.json() : null;
	} catch { return null; }
};`;

export const WEB_ACCOUNT_PROVIDERS: Record<string, AccountProbe> = {
	"deepseek-web-v2": {
		host: "chat.deepseek.com",
		expression: `(async () => {
			${FIND_EMAIL}
			const raw = localStorage.getItem("userToken");
			const token = raw ? JSON.parse(raw).value : "";
			if (!token) return null;
			const body = await getJson("/api/v0/users/current", {
				headers: { authorization: "Bearer " + token },
			});
			const user = body && body.data && body.data.biz_data;
			return (user && (user.email || user.mobile_number)) || null;
		})()`,
	},
	"claude-web": {
		host: "claude.ai",
		expression: `(async () => {
			${FIND_EMAIL}
			return findEmail(await getJson("/api/account")) ||
				findEmail(await getJson("/api/bootstrap"));
		})()`,
	},
	"chatgpt-web": {
		host: "chatgpt.com",
		expression: `(async () => {
			${FIND_EMAIL}
			const body = await getJson("/api/auth/session");
			return (body && body.user && body.user.email) || null;
		})()`,
	},
};

type Cdp = Pick<CdpClient, "send">;

/** Run `providerId`'s probe in an attached page session. */
export async function readWebAccount(
	providerId: string,
	cdp: Cdp,
	cdpSessionId: string,
): Promise<string | undefined> {
	const probe = WEB_ACCOUNT_PROVIDERS[providerId];
	if (!probe) return undefined;
	try {
		const res = await cdp.send(
			"Runtime.evaluate",
			{ expression: probe.expression, awaitPromise: true, returnByValue: true },
			cdpSessionId,
		);
		const value = res?.result?.value;
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	} catch {
		return undefined;
	}
}

/** Attach to the site's tab in the Chrome on `port` and read the account. */
async function probePort(
	cdp: CdpClient,
	providerId: string,
): Promise<string | undefined> {
	const probe = WEB_ACCOUNT_PROVIDERS[providerId];
	if (!probe) return undefined;
	const { targetInfos } = await cdp.send("Target.getTargets");
	const page = (
		targetInfos as Array<{ type: string; url: string; targetId: string }>
	).find((target) => target.type === "page" && target.url.includes(probe.host));
	if (!page) return undefined;
	const { sessionId } = await cdp.send("Target.attachToTarget", {
		targetId: page.targetId,
		flatten: true,
	});
	try {
		return await readWebAccount(providerId, cdp, sessionId);
	} finally {
		await cdp
			.send("Target.detachFromTarget", { sessionId })
			.catch(() => undefined);
	}
}

/**
 * The account signed in on the Chrome already running on `port`, or
 * undefined (not running, no site tab, signed out, or no probe).
 */
export async function readWebAccountOnPort(
	providerId: string,
	port: number,
): Promise<string | undefined> {
	if (!WEB_ACCOUNT_PROVIDERS[providerId]) return undefined;
	const version = await readBrowserVersion(port);
	if (!version?.wsUrl) return undefined;
	const cdp = new CdpClient(version.wsUrl);
	try {
		await cdp.waitOpen();
		return await probePort(cdp, providerId);
	} catch {
		return undefined;
	} finally {
		cdp.close();
	}
}

/**
 * Watch a login window until the site reports a signed-in account, then
 * record it on `profile` for `providerId`. Resolves with the email, or
 * undefined when the window closes or `timeoutMs` passes.
 */
export async function watchWebLoginAccount(input: {
	profile: string;
	providerId: string;
	debugPort: number;
	timeoutMs?: number;
	intervalMs?: number;
	signal?: AbortSignal;
}): Promise<string | undefined> {
	const { profile, providerId, debugPort, signal } = input;
	if (!WEB_ACCOUNT_PROVIDERS[providerId]) return undefined;
	const deadline = Date.now() + (input.timeoutMs ?? 10 * 60_000);
	const intervalMs = input.intervalMs ?? 2_000;
	let sawBrowser = false;
	while (Date.now() < deadline && !signal?.aborted) {
		await new Promise((r) => setTimeout(r, intervalMs));
		const version = await readBrowserVersion(debugPort);
		if (!version?.wsUrl) {
			if (sawBrowser) return undefined;
			continue;
		}
		sawBrowser = true;
		const email = await readWebAccountOnPort(providerId, debugPort);
		if (email) {
			setBrowserProfileProviderAccount(profile, providerId, email);
			return email;
		}
	}
	return undefined;
}
