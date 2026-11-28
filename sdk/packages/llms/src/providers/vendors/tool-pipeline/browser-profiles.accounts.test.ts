import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearBrowserProfileProviderAccounts,
	createBrowserProfile,
	listBrowserProfiles,
	resetBrowserProfilePin,
	sameAccountEmail,
	setBrowserProfileProviderAccount,
} from "./browser-profiles";

let storeDir: string;
const previous = process.env.CLINE_BROWSER_PROFILES_FILE;

beforeEach(() => {
	resetBrowserProfilePin();
	storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cline-accounts-"));
	process.env.CLINE_BROWSER_PROFILES_FILE = path.join(
		storeDir,
		"browser-profiles.json",
	);
});

afterEach(() => {
	resetBrowserProfilePin();
	if (previous === undefined) delete process.env.CLINE_BROWSER_PROFILES_FILE;
	else process.env.CLINE_BROWSER_PROFILES_FILE = previous;
	fs.rmSync(storeDir, { recursive: true, force: true });
});

const entry = (name: string) =>
	listBrowserProfiles().find((p) => p.name === name);

describe("sameAccountEmail", () => {
	it("matches equal, case-insensitive and masked addresses", () => {
		expect(sameAccountEmail("A@x.com", "a@x.com")).toBe(true);
		expect(
			sameAccountEmail("q***@st-andrews.ac.uk", "qmn1@st-andrews.ac.uk"),
		).toBe(true);
		expect(sameAccountEmail("m***@gmail.com", "shyt2112@gmail.com")).toBe(
			false,
		);
		expect(sameAccountEmail("a@x.com", "b@x.com")).toBe(false);
	});
});

describe("per-provider accounts", () => {
	it("records the live login per provider and names an unnamed profile", () => {
		createBrowserProfile("w");
		setBrowserProfileProviderAccount("w", "claude-web", "a@x.com");
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "b@y.com");
		expect(entry("w")?.accounts).toEqual({
			"claude-web": "a@x.com",
			"deepseek-web-v2": "b@y.com",
		});
		// DeepSeek's login names the profile; other providers do not move it.
		expect(entry("w")?.account).toBe("b@y.com");
		setBrowserProfileProviderAccount("w", "claude-web", "z@x.com");
		expect(entry("w")?.account).toBe("b@y.com");
	});

	it("overwrites with a new login but keeps a full address over its mask", () => {
		createBrowserProfile("w");
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "abc@x.com");
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "a***@x.com");
		expect(entry("w")?.accounts?.["deepseek-web-v2"]).toBe("abc@x.com");
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "z***@x.com");
		expect(entry("w")?.accounts?.["deepseek-web-v2"]).toBe("z***@x.com");
	});

	it("clears signed-out providers and, when asked, the profile's account", () => {
		createBrowserProfile("w");
		setBrowserProfileProviderAccount("w", "claude-web", "a@x.com");
		setBrowserProfileProviderAccount("w", "chatgpt-web", "a@x.com");
		clearBrowserProfileProviderAccounts("w", ["claude-web"]);
		expect(entry("w")?.accounts).toEqual({ "chatgpt-web": "a@x.com" });
		expect(entry("w")?.account).toBe("a@x.com");
		clearBrowserProfileProviderAccounts("w", ["chatgpt-web"], {
			clearAccount: true,
		});
		expect(entry("w")?.accounts).toBeUndefined();
		expect(entry("w")?.account).toBeUndefined();
	});

	it("follows a new DeepSeek login with the profile's account", () => {
		createBrowserProfile("w");
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "a@x.com");
		setBrowserProfileProviderAccount("w", "claude-web", "c@x.com");
		expect(entry("w")?.account).toBe("a@x.com");
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "bb@y.com");
		expect(entry("w")?.account).toBe("bb@y.com");
		// Its mask does not undo the full address.
		setBrowserProfileProviderAccount("w", "deepseek-web-v2", "b***@y.com");
		expect(entry("w")?.account).toBe("bb@y.com");
		expect(entry("w")?.autoLabel).toBe(true);
	});
});
