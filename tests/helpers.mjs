import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "jiti";
import {
	DEFAULT_MAX_BYTES as MAX_BYTES,
	DEFAULT_MAX_LINES as MAX_LINES,
	ExtensionRunner,
} from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { interopDefault: true });

export const {
	patchBindCommandContext,
	registerBridge,
	scheduleRawOp,
	hasPending,
} = await jiti.import("../extensions/command-actions.ts");
export const { registerCommandsRouter } = await jiti.import("../extensions/commands.ts");
export const { registerModelsRouter } = await jiti.import("../extensions/model.ts");
export const { registerSessionsRouter } = await jiti.import("../extensions/session.ts");
export const { registerTreeRouter } = await jiti.import("../extensions/tree.ts");
export const { withToolOutputContract } = await jiti.import("../extensions/tool-output.ts");

export const fakeCommandActions = () => ({
	switchSession: async () => ({ cancelled: false }),
	newSession: async () => ({ cancelled: false }),
	navigateTree: async () => ({ cancelled: false }),
	fork: async () => ({ cancelled: false }),
	reload: async () => {},
	waitForIdle: async () => {},
});

export function bindFakeRunner(runner, actions = fakeCommandActions()) {
	patchBindCommandContext();
	ExtensionRunner.prototype.bindCommandContext.call(runner, actions);
}

export function registerRouterTool(registerRouter, overrides = {}) {
	let tool;
	registerRouter({
		registerTool(value) { tool = value; },
		on() {},
		getThinkingLevel() { return "off"; },
		setSessionName() {},
		setLabel() {},
		...overrides,
	});
	return tool;
}

export function assertContentBounded(text) {
	const content = text.split(/\n\n\[(?:Showing |Line )/)[0];
	assert.ok(Buffer.byteLength(content) <= MAX_BYTES, `expected <= ${MAX_BYTES} bytes`);
	assert.ok(content.split("\n").length <= MAX_LINES, `expected <= ${MAX_LINES} lines`);
}

export function assertBounded(result) {
	const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
	assertContentBounded(text);
	return text;
}

export function createSessionStore(t, subdir = "--work--") {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-control-sessions-"));
	const dir = path.join(agentDir, "sessions", subdir);
	fs.mkdirSync(dir, { recursive: true });
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(agentDir, { recursive: true, force: true });
	});

	let seq = 0;
	function writeJsonl(name, lines, mtime) {
		const file = path.join(dir, name);
		const content = lines.map((line) => typeof line === "string" ? line : JSON.stringify(line)).join("\n");
		fs.writeFileSync(file, content);
		if (mtime !== undefined) fs.utimesSync(file, mtime, mtime);
		return file;
	}

	function writeSession({ id, cwd, name, entries = [], mtime, fileName } = {}) {
		const n = seq++;
		const sessionId = id ?? `s${n}`;
		const day = String((n % 28) + 1).padStart(2, "0");
		const lines = [{ type: "session", id: sessionId, timestamp: `2026-07-${day}T00:00:00.000Z`, cwd }];
		if (name) lines.push({ type: "session_info", name });
		lines.push(...entries);
		return writeJsonl(fileName ?? `${sessionId}.jsonl`, lines, mtime ?? new Date(Date.now() + (n + 1) * 1000));
	}

	return { agentDir, dir, writeJsonl, writeSession };
}
