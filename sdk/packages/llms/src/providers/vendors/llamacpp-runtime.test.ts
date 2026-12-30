import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	autoThreadArgs,
	describeServerExit,
	estimateLoadPercent,
	parseCpuInfo,
} from "./llamacpp-runtime";

// Lines as llama-server prints them at `-lv 4` (captured from b11853).
const LOG = [
	"0.00.082.547 I srv    load_model: loading model 'models/qwen.gguf'",
	"0.01.346.444 I load_tensors: loading model tensors, this can take a while... (load_mode = mmap)",
	"0.01.419.386 I load_tensors: offloaded 25/25 layers to GPU",
	"0.01.475.998 I llama_context: constructing llama_context",
	"0.01.551.351 I cmn  common_init_: warming up the model with an empty run - please wait ... (--no-warmup to disable)",
	"0.01.799.205 I srv    load_model: initializing, n_slots = 4, n_ctx_slot = 32768, kv_unified = 'true'",
	"0.01.838.089 I srv  llama_server: model loaded",
];

describe("estimateLoadPercent", () => {
	it("is 0 before llama-server has logged anything", () => {
		expect(estimateLoadPercent("")).toBe(0);
	});

	it("rises with each load stage and reaches 100 once loaded", () => {
		const seen = LOG.map((_, i) =>
			estimateLoadPercent(LOG.slice(0, i + 1).join("\n")),
		);
		expect(seen).toEqual([5, 15, 40, 50, 60, 95, 100]);
	});
});

describe("describeServerExit", () => {
	it("names the first error and suggests updating llama.cpp for an unknown architecture", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llama-exit-"));
		const logPath = path.join(dir, "server.log");
		fs.writeFileSync(
			logPath,
			[
				"0.00.481.040 I print_info: file size   = 233.20 GiB (2.68 BPW) ",
				"0.00.491.547 E llama_model_load: error loading model: unknown model architecture: 'deepseek41'",
				"0.00.514.376 E srv  llama_server: exiting due to model loading error",
			].join("\n"),
		);
		const msg = describeServerExit(1, logPath, "C:/llama");
		expect(msg).toContain("code 1");
		expect(msg).toContain("unknown model architecture: 'deepseek41'");
		expect(msg).toContain("does not support 'deepseek41'");
		expect(msg).toContain(path.join("C:/llama", "bin"));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("still reports the exit when there is no log", () => {
		expect(describeServerExit(null, undefined, "C:/llama")).toBe(
			"llama-server exited while loading the model (code ?)",
		);
	});
});

describe("autoThreadArgs", () => {
	const dual = { coresPerSocket: [64, 64] };
	it("generates on one socket and batches on all cores on a dual-socket machine", () => {
		expect(autoThreadArgs(undefined, dual)).toEqual(["-t", "64", "-tb", "128"]);
	});
	it("adds nothing on a single-socket machine or unknown topology", () => {
		expect(autoThreadArgs(undefined, { coresPerSocket: [8] })).toEqual([]);
		expect(autoThreadArgs(undefined, null)).toEqual([]);
	});
	it("leaves user-set thread flags alone", () => {
		expect(autoThreadArgs("--threads 32", dual)).toEqual(["-tb", "128"]);
		expect(autoThreadArgs("-t 16 -tb 16", dual)).toEqual([]);
	});
});

describe("parseCpuInfo", () => {
	it("counts cores per socket", () => {
		const block = (id: number) =>
			`processor\t: ${id}\nphysical id\t: ${id}\ncpu cores\t: 32\n\n`;
		expect(parseCpuInfo(block(0) + block(1) + block(0))).toEqual({
			coresPerSocket: [32, 32],
		});
	});
});
