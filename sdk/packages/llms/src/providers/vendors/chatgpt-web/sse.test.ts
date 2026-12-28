import { describe, expect, it } from "vitest";
import { consumeChatGPTSse } from "./sse";

function parse(body: string): string {
	let text = "";
	consumeChatGPTSse(
		body,
		(chunk) => {
			text += chunk;
		},
		() => {},
		(err) => {
			throw err;
		},
	);
	return text;
}

function event(data: unknown): string {
	return `event: delta\ndata: ${JSON.stringify(data)}\n\n`;
}

describe("consumeChatGPTSse", () => {
	it("keeps patch batches that inherit the patch op (delta encoding v1)", () => {
		// Shape captured from chatgpt.com: only the first batch names
		// `o: "patch"`; the rest are bare `{ v: [...] }`. The reply used to stop
		// at "Yes." because those later batches were ignored.
		const citation = {
			p: "/message/metadata/conversation_context_citation_metadata/0/citation_uuid",
			o: "replace",
			v: "49f268e9",
		};
		const body = [
			'event: delta_encoding\ndata: "v1"\n\n',
			event({
				o: "patch",
				v: [
					{ p: "/message/content/parts/0", o: "append", v: "Yes." },
					citation,
				],
			}),
			event({
				v: [
					{
						p: "/message/content/parts/0",
						o: "append",
						v: " Run this:\n\n```powershell\nGet-ChildItem\n```",
					},
					citation,
				],
			}),
			event({
				v: [
					{ p: "/message/content/parts/0", o: "append", v: "\n\nPaste it." },
					{ p: "/message/status", o: "replace", v: "finished_successfully" },
				],
			}),
			"data: [DONE]\n\n",
		].join("");

		expect(parse(body)).toBe(
			"Yes. Run this:\n\n```powershell\nGet-ChildItem\n```\n\nPaste it.",
		);
	});

	it("still appends bare string deltas", () => {
		const body = [
			event({ p: "/message/content/parts/0", o: "append", v: "Hello" }),
			event({ v: " world" }),
		].join("");
		expect(parse(body)).toBe("Hello world");
	});
	it("returns the answer, not every stream, when messages are indexed", () => {
		// Shape captured from chatgpt.com (Dec 2026): a segment (c=1) and the
		// logical answer (c=2) carry the same appends, and a second segment
		// (c=4) feeds the answer again. Concatenating all of them doubled the
		// text and spliced prose into the PowerShell fence.
		const msg = (id: string, text: string) => ({
			message: {
				id,
				author: { role: "assistant" },
				channel: "final",
				content: { content_type: "text", parts: [text] },
			},
		});
		const append = (v: string) => ({
			p: "/message/content/parts/0",
			o: "append",
			v,
		});
		const body = [
			'event: delta_encoding\ndata: "v1"\n\n',
			event({ p: "", o: "add", v: msg("seg1", "Run"), c: 1 }),
			`data: ${JSON.stringify({ type: "message_marker", message_id: "answer", marker: "final_channel_token" })}\n\n`,
			event({ v: msg("answer", "Run"), c: 2 }),
			event({ ...append(" this:"), c: 1 }),
			event({ p: "", o: "patch", v: [append(" this:")], c: 2 }),
			event({
				p: "",
				o: "add",
				v: {
					message: {
						id: "recap",
						author: { role: "assistant" },
						content: { content_type: "reasoning_recap", content: "Worked" },
					},
				},
				c: 3,
			}),
			event({ v: msg("seg2", "\n\n```powershell"), c: 4 }),
			event({ v: [append("\n\n```powershell")], c: 2 }),
			event({ ...append("\nGet-ChildItem\n```"), c: 4 }),
			event({ p: "", o: "patch", v: [append("\nGet-ChildItem\n```")], c: 2 }),
			event({ p: "/message/content/thoughts", o: "append", v: "hmm" }),
			"data: [DONE]\n\n",
		].join("");
		expect(parse(body)).toBe("Run this:\n\n```powershell\nGet-ChildItem\n```");
	});
});
