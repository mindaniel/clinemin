import type { AgentMessage, GatewayStreamRequest } from "@cline/shared";
import { RAW_WEB_MESSAGE_MARKER } from "@cline/shared";
import { describe, expect, it } from "vitest";
import { toPlainChatRequest } from "./ai-sdk";

const msg = (
	role: AgentMessage["role"],
	content: AgentMessage["content"],
): AgentMessage => ({ id: role, role, content, createdAt: 0 });

const text = (t: string) => [{ type: "text" as const, text: t }];

function request(
	providerId: string,
	messages: AgentMessage[],
): GatewayStreamRequest {
	return {
		providerId,
		modelId: "m",
		systemPrompt: "You are Cline...",
		tools: [{ name: "ask_question", description: "", inputSchema: {} }],
		messages,
	} as GatewayStreamRequest;
}

describe("toPlainChatRequest", () => {
	const marked = (t: string) =>
		text(
			`<user_input mode="act">${RAW_WEB_MESSAGE_MARKER}#k1\n${t}</user_input>`,
		);

	it("sends a /runbatch chat to a local model with no system prompt or tools", () => {
		const out = toPlainChatRequest(
			request("llamacpp", [
				msg("user", marked("PROMPT")),
				msg("assistant", [
					{ type: "reasoning", text: "hmm" } as never,
					{
						type: "tool-call",
						toolCallId: "t1",
						toolName: "ask_question",
						input: {},
					},
				]),
				msg("tool", [
					{
						type: "tool-result",
						toolCallId: "t1",
						toolName: "ask_question",
						output: "go on",
					},
				]),
				msg("assistant", text("Ready.")),
				msg("user", marked("BATCH 1")),
			]),
		);
		expect(out.systemPrompt).toBeUndefined();
		expect(out.tools).toBeUndefined();
		expect(
			out.messages.map((m) => [
				m.role,
				m.content.map((p) => (p as { text: string }).text).join(""),
			]),
		).toEqual([
			["user", "PROMPT"],
			["assistant", "Ready."],
			["user", "BATCH 1"],
		]);
	});

	it("leaves ordinary turns and web providers alone", () => {
		const plain = request("llamacpp", [msg("user", text("hello"))]);
		expect(toPlainChatRequest(plain)).toBe(plain);
		const web = request("claude-web", [msg("user", marked("PROMPT"))]);
		expect(toPlainChatRequest(web)).toBe(web);
	});
});
