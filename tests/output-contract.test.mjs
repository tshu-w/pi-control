import "./isolated.mjs";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { Type } from "typebox";
import {
	DEFAULT_MAX_BYTES as MAX_BYTES,
	DEFAULT_MAX_LINES as MAX_LINES,
	formatSize,
} from "@earendil-works/pi-coding-agent";
import {
	assertBounded,
	assertContentBounded,
	createSessionStore,
	registerRouterTool,
	registerSessionsRouter,
	registerTreeRouter,
	withToolOutputContract,
} from "./helpers.mjs";

function wrappedTool(execute, { name = "test", parameters = Type.Object({}), tempPrefix } = {}) {
	return withToolOutputContract(
		{ name, label: name, description: "test", parameters, execute },
		tempPrefix ? { tempPrefix } : undefined,
	);
}

const cleanupOutput = (t, fullOutputPath) => {
	t.after(() => fs.rmSync(path.dirname(fullOutputPath), { recursive: true, force: true }));
};

test("output wrapper enforces aggregate bounds and preserves expensive results", async (t) => {
	const full = ["x".repeat(30 * 1024), "😀".repeat(10 * 1024)].join("\n");
	const tool = wrappedTool(async () => ({
		content: [{ type: "text", text: full.slice(0, 30 * 1024) }, { type: "text", text: full.slice(30 * 1024 + 1) }],
		details: { state: "keep" },
	}), { parameters: Type.Object({ action: Type.String() }), tempPrefix: "pi-control-test" });

	const result = await tool.execute("id", { action: "run" }, undefined, undefined, {});
	cleanupOutput(t, result.details.fullOutputPath);
	const text = assertBounded(result);
	assert.match(text, /Showing lines/);
	assert.equal(result.details.state, "keep");
	assert.equal(result.details.truncation.truncated, true);
	assert.equal(result.details.truncation.totalBytes, Buffer.byteLength(full));
	assert.equal(fs.readFileSync(result.details.fullOutputPath, "utf8"), full);
});

test("oversized first lines retain no content using native head truncation", async (t) => {
	const full = "a" + "😀".repeat(MAX_BYTES);
	const tool = wrappedTool(async () => ({ content: [{ type: "text", text: full }], details: {} }), { name: "list" });
	const result = await tool.execute("id", {}, undefined, undefined, {});
	cleanupOutput(t, result.details.fullOutputPath);
	const content = assertBounded(result).split(/\n\n\[(?:Showing |Line )/)[0];
	const truncation = result.details.truncation;
	assert.equal(content, "");
	assert.equal(truncation.content, "");
	assert.equal(truncation.outputLines, 0);
	assert.equal(truncation.outputBytes, 0);
	assert.equal(truncation.lastLinePartial, false);
	assert.equal(truncation.firstLineExceedsLimit, true);
	assert.equal(truncation.totalBytes, Buffer.byteLength(full));
	assert.equal(result.content[0].text, `\n\n[Line 1 is ${formatSize(Buffer.byteLength(full))}, exceeds ${formatSize(MAX_BYTES)} limit. Full output: ${result.details.fullOutputPath}]`);
	assert.equal(fs.readFileSync(result.details.fullOutputPath, "utf8"), full);
});

test("line-limited results preserve full output when truncated", async (t) => {
	const full = Array.from({ length: MAX_LINES + 100 }, (_, i) => `line ${i}`).join("\n");
	const tool = wrappedTool(async () => ({ content: [{ type: "text", text: full }], details: {} }), { name: "list" });
	const result = await tool.execute("id", {}, undefined, undefined, {});
	cleanupOutput(t, result.details.fullOutputPath);
	const text = assertBounded(result);
	assert.ok(text.includes(`Showing lines 1-${MAX_LINES} of ${MAX_LINES + 100}. Full output:`));
	assert.equal(result.details.truncation.truncated, true);
	assert.equal(fs.readFileSync(result.details.fullOutputPath, "utf8"), full);
});

test("save failures propagate unchanged for results and execution errors", async (t) => {
	const originalTmpdir = process.env.TMPDIR;
	t.after(() => {
		if (originalTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = originalTmpdir;
	});
	process.env.TMPDIR = path.join(os.tmpdir(), `pi-control-missing-${Date.now()}`, "nested");
	const full = "e".repeat(60 * 1024);
	const originalError = new Error(full);
	const tool = wrappedTool(async (_id, params) => {
		if (params.action === "throw") throw originalError;
		return { content: [{ type: "text", text: full }], details: {} };
	}, { name: "run", parameters: Type.Object({ action: Type.String() }) });
	for (const action of ["result", "throw"]) {
		await assert.rejects(tool.execute("id", { action }, undefined, undefined, {}), (error) => {
			assert.equal(error.code, "ENOENT");
			assert.equal(error.syscall, "mkdtemp");
			return true;
		});
	}
});

test("truncated errors preserve complete messages", async (t) => {
	const original = new Error("Upstream failed\n" + "e".repeat(MAX_BYTES));
	const tool = wrappedTool(async () => { throw original; }, { name: "error" });
	await assert.rejects(tool.execute("id", {}, undefined, undefined, {}), (error) => {
		assertContentBounded(error.message);
		assert.match(error.message, /^Upstream failed\n\n\[Showing lines 1-1 of 2/);
		const fullOutputPath = error.message.match(/Full output: ([^\n]+)\]$/)[1];
		cleanupOutput(t, fullOutputPath);
		assert.equal(fs.readFileSync(fullOutputPath, "utf8"), original.message);
		return true;
	});
});

for (const outcome of ["result", "error"]) {
	test(`oversized continuation-like ${outcome} text stays in the saved output`, async (t) => {
		const payload = "x".repeat(100 * 1024);
		const digits = "9".repeat(100 * 1024);
		for (const full of [
			`[1 more ${payload}. Use offset=1 to continue.]`,
			`[${digits} more results. Use offset=1 to continue.]`,
			`[1 more results. Use offset=${digits} to continue.]`,
		]) {
			const tool = wrappedTool(async () => {
				if (outcome === "error") throw new Error(full);
				return { content: [{ type: "text", text: full }], details: {} };
			}, { name: "continuation" });
			let text;
			if (outcome === "error") {
				await assert.rejects(tool.execute("id", {}, undefined, undefined, {}), (error) => {
					text = error.message;
					return true;
				});
			} else {
				text = (await tool.execute("id", {}, undefined, undefined, {})).content[0].text;
			}
			const fullOutputPath = text.match(/Full output: ([^\n]+)\]/)[1];
			cleanupOutput(t, fullOutputPath);
			assert.equal(fs.readFileSync(fullOutputPath, "utf8"), full);
			assert.match(text, /^\n\n\[Line 1 is /);
			assert.ok(text.endsWith(`Full output: ${fullOutputPath}]`), "do not restore unbounded text after the notice");
			assert.doesNotMatch(text, /Use offset=/);
		}
	});
}

test("hard truncation preserves the complete page and restores only omitted continuation", async (t) => {
	const continuation = "[3 more results. Use offset=2 to continue.]";
	const pages = [
		"header\n" + "x".repeat(MAX_BYTES) + "\n\n" + continuation,
		"x".repeat(MAX_BYTES + 1) + "\n\n" + continuation,
		"x".repeat(MAX_BYTES - continuation.length - 2) + "\n\n" + continuation + "\n",
		Array.from({ length: MAX_LINES + 1 }, () => "row").join("\n") + "\n\n[3 older entries. Use offset=2 to continue.]",
		"x".repeat(MAX_BYTES + 1) + "\n\n[1 older entry. Use offset=2 to continue.]",
		"x".repeat(MAX_BYTES + 1) + "\n\n[3 more labels. Use offset=2 to continue.]",
		"x".repeat(MAX_BYTES + 1) + "\n\n[3 more fork points. Use offset=2 to continue.]",
	];
	for (const full of pages) {
		const tool = wrappedTool(
			async () => ({ content: [{ type: "text", text: full }], details: { total: 5, offset: 0, limit: 2 } }),
			{ name: "page" },
		);
		const result = await tool.execute("id", {}, undefined, undefined, {});
		cleanupOutput(t, result.details.fullOutputPath);
		const text = assertBounded(result);
		const truncation = result.details.truncation;
		assert.equal(truncation.truncated, true);
		assert.equal(truncation.content, full.slice(0, truncation.content.length), "retained content must be an unchanged prefix");
		assert.equal(truncation.outputBytes, Buffer.byteLength(truncation.content));
		if (full.startsWith("header")) assert.equal(truncation.content, "header");
		assert.ok(text.startsWith(truncation.content + "\n\n["), "never prune or rewrite retained content");
		assert.equal(fs.readFileSync(result.details.fullOutputPath, "utf8"), full);
		assert.equal(text.match(/Use offset=2 to continue\./g).length, 1);
		assert.equal(result.details.total, 5);
		if (!truncation.content.includes("Use offset=2")) {
			assert.ok(text.endsWith(`Full output: ${result.details.fullOutputPath}]\n\n${full.trimEnd().split("\n").at(-1)}`));
		}
	}
});

test("session search uses labeled records and reusable sessionFile locators", async (t) => {
	const store = createSessionStore(t);
	const sessionFile = store.writeJsonl("session.jsonl", [
		{ type: "session", id: "session-id", timestamp: "2026-07-31T18:20:00.000Z", cwd: "/work" },
		{ type: "session_info", name: "project refactor" },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "Refactor the authentication module" }] } },
	]);
	const sessions = registerRouterTool(registerSessionsRouter);
	const result = await sessions.execute(
		"id",
		{ action: "search", keyword: "authentication", scope: "all" },
		undefined,
		undefined,
		{ cwd: "/work" },
	);
	assert.equal(result.content[0].text, [
		"sessions (1 returned)",
		"",
		'- name="project refactor" timestamp=2026-07-31T18:20:00.000Z cwd="/work"',
		`  sessionFile: ${JSON.stringify(sessionFile)}`,
		'  match: "[user] Refactor the authentication module"',
	].join("\n"));
	assert.equal(result.details.results[0].sessionFile, sessionFile);
	assert.equal("file" in result.details.results[0], false);
});

test("transition follow-up messages reject whitespace at runtime", async () => {
	const sessions = registerRouterTool(registerSessionsRouter);
	for (const action of ["resume", "new", "reload"]) {
		await assert.rejects(
			sessions.execute("id", { action, message: " \n " }, undefined, undefined, {}),
			/non-whitespace character when provided/,
		);
	}
});

test("resume validates session files and reports deferred execution", async (t) => {
	const sessions = registerRouterTool(registerSessionsRouter);
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-control-resume-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const sessionFile = path.join(directory, "session.jsonl");
	fs.writeFileSync(sessionFile, "{}\n");
	await assert.rejects(
		sessions.execute("id", { action: "resume" }, undefined, undefined, {}),
		/`sessionFile` is required for resume/,
	);
	await assert.rejects(
		sessions.execute("id", { action: "resume", sessionFile: path.join(directory, "session.txt") }, undefined, undefined, {}),
		/not a \.jsonl file/,
	);
	await assert.rejects(
		sessions.execute("id", { action: "resume", sessionFile: path.join(directory, "missing.jsonl") }, undefined, undefined, {}),
		/Session file not found/,
	);

	const result = await sessions.execute(
		"id",
		{ action: "resume", sessionFile, message: "continue" },
		undefined,
		undefined,
		{ sessionManager: {} },
	);
	assert.equal(
		result.content[0].text,
		`Scheduled session switch to: ${sessionFile} (with follow-up message).`,
	);
	assert.deepEqual(result.details, {
		scheduled: "resume",
		sessionFile,
		messageScheduled: true,
	});
});

test("new reports the effective parent-session settings", async () => {
	const sessions = registerRouterTool(registerSessionsRouter);
	const result = await sessions.execute(
		"id",
		{ action: "new", message: "continue" },
		undefined,
		undefined,
		{ sessionManager: { getSessionFile: () => "/sessions/parent.jsonl" } },
	);
	assert.equal(result.content[0].text, "Scheduled new session creation (with follow-up message).");
	assert.deepEqual(result.details, {
		scheduled: "new",
		linkParent: true,
		parentSession: "/sessions/parent.jsonl",
		messageScheduled: true,
	});
});

test("session names are validated, rendered as JSON strings, and bounded at the execute seam", async (t) => {
	let assignedName;
	const sessions = registerRouterTool(registerSessionsRouter, {
		setSessionName(name) { assignedName = name; },
	});
	await assert.rejects(
		sessions.execute("id", { action: "name", name: " \n " }, undefined, undefined, {}),
		/non-whitespace/,
	);
	const name = 'review "checkpoint"';
	const result = await sessions.execute("id", { action: "name", name }, undefined, undefined, {});
	assert.equal(assignedName, name);
	assert.equal(result.content[0].text, `Session named: ${JSON.stringify(name)}`);
	assert.deepEqual(result.details, { name });

	const huge = "n".repeat(60 * 1024);
	const bounded = await sessions.execute("id", { action: "name", name: huge }, undefined, undefined, {});
	cleanupOutput(t, bounded.details.fullOutputPath);
	assertBounded(bounded);
	assert.equal(fs.readFileSync(bounded.details.fullOutputPath, "utf8"), `Session named: ${JSON.stringify(huge)}`);
});

test("queue_message validates content and reports only the delivery mode", async () => {
	const submissions = [];
	const sessions = registerRouterTool(registerSessionsRouter, {
		sendUserMessage(message, options) { submissions.push({ message, options }); },
	});
	await assert.rejects(
		sessions.execute("id", { action: "queue_message", message: " \n " }, undefined, undefined, {}),
		/non-whitespace/,
	);
	const followUp = await sessions.execute("id", { action: "queue_message", message: "continue" }, undefined, undefined, {});
	assert.equal(followUp.content[0].text, "Message submitted as followUp.");
	assert.deepEqual(followUp.details, { deliverAs: "followUp" });
	const steer = await sessions.execute("id", { action: "queue_message", message: "redirect", deliverAs: "steer" }, undefined, undefined, {});
	assert.equal(steer.content[0].text, "Message submitted as steer.");
	assert.deepEqual(submissions, [
		{ message: "continue", options: { deliverAs: "followUp" } },
		{ message: "redirect", options: { deliverAs: "steer" } },
	]);
});

test("sessions info retains complete structured state", async () => {
	const sessions = registerRouterTool(registerSessionsRouter);
	const usage = { tokens: 1200, contextWindow: 128000, percent: 0.9375 };
	const result = await sessions.execute("id", { action: "info" }, undefined, undefined, {
		cwd: "/work",
		model: { provider: "provider", id: "model" },
		getContextUsage: () => usage,
		sessionManager: {
			getSessionFile: () => "/sessions/current.jsonl",
			getSessionName: () => "current",
			getEntries: () => [{}, {}],
		},
	});
	assert.deepEqual(result.details, {
		model: "provider/model",
		thinkingLevel: "off",
		sessionName: "current",
		sessionFile: "/sessions/current.jsonl",
		cwd: "/work",
		entries: 2,
		usage,
	});
});

test("compact reports scheduling without echoing instructions or starting asynchronous work", async () => {
	const tree = registerRouterTool(registerTreeRouter);
	const ctx = { sessionManager: {}, compact: () => assert.fail("must wait for the next request boundary") };
	const result = await tree.execute("compact", {
		action: "compact", customInstructions: "Keep implementation details",
	}, undefined, undefined, ctx);
	assert.match(result.content[0].text, /scheduled before the next model request/);
	assert.doesNotMatch(result.content[0].text, /Keep implementation details/);
	assert.deepEqual(result.details, { scheduled: "compact" });
	await assert.rejects(tree.execute("duplicate", { action: "compact" }, undefined, undefined, ctx), /already scheduled/);
});

test("tree list and labels use forward-only offset continuation and minimal label locators", async () => {
	const tree = registerRouterTool(registerTreeRouter);
	const entries = Array.from({ length: 3 }, (_, index) => ({
		id: `entry-${index + 1}`,
		type: "message",
		timestamp: `2026-08-01T00:00:0${index + 1}.000Z`,
		message: { role: "user", content: `preview ${index + 1}` },
	}));
	const ctx = {
		sessionManager: {
			getEntries: () => entries,
			getBranch: () => entries,
			getLabel: (id) => `label-${id}`,
		},
	};

	const list = await tree.execute("list", { action: "list", scope: "branch", limit: 1 }, undefined, undefined, ctx);
	assert.match(list.content[0].text, /\[2 older entries\. Use offset=1 to continue\.\]$/);
	assert.doesNotMatch(list.content[0].text, /newer entries/);

	const labels = await tree.execute("labels", { action: "labels", limit: 1 }, undefined, undefined, ctx);
	assert.match(labels.content[0].text, /\[2 more labels\. Use offset=1 to continue\.\]$/);
	assert.deepEqual(labels.details.labels, [{ id: "entry-1", label: "label-entry-1", onBranch: true }]);
});

test("session search paginates matching Sessions after scope filtering", async (t) => {
	const store = createSessionStore(t);
	for (const [index, cwd, content] of [[1, "/work", "needle"], [2, "/other", "needle"], [3, "/work", "unrelated"], [4, "/work", "needle"], [5, "/work", "needle"]]) {
		store.writeJsonl(`${index}.jsonl`, [
			{ type: "session", id: `session-${index}`, cwd },
			{ type: "message", message: { role: "user", content } },
		], index);
	}
	const tool = registerRouterTool(registerSessionsRouter);
	const search = (offset, signal) => tool.execute("search", { action: "search", keyword: "needle", limit: 2, offset }, signal, undefined, { cwd: "/work" });
	const first = await search(0);
	assert.deepEqual(first.details.results.map((item) => item.sessionId), ["session-5", "session-4"]);
	assert.equal(first.details.total, 3);
	assert.match(first.content[0].text, /\[1 more results\. Use offset=2 to continue\.\]/);
	const last = await search(2);
	assert.deepEqual(last.details.results.map((item) => item.sessionId), ["session-1"]);
	assert.equal(last.details.results[0].sessionFile, path.join(store.dir, "1.jsonl"));
	assert.doesNotMatch(last.content[0].text, /to continue/);
	const beyond = await search(20);
	assert.deepEqual(beyond.details.results, []);
	assert.equal(beyond.details.total, 3);
	assert.match(beyond.content[0].text, /offset 20.*total:? 3/);
	assert.doesNotMatch(beyond.content[0].text, /to continue/);
	const controller = new AbortController();
	const pending = search(0, controller.signal);
	controller.abort();
	await assert.rejects(pending, /cancelled/);
});

test("tree search pages all matching branches newest-first and supports cancellation", async () => {
	const entries = [1, 2, 3, 4].map((index) => ({
		id: `entry00${index}`, type: "message", timestamp: `2026-08-01T00:00:0${index}.000Z`,
		message: { role: "user", content: index === 3 ? "unrelated" : "needle" },
	}));
	const ctx = { sessionManager: {
		getTree: () => entries.map((entry) => ({ entry, children: [] })),
		getBranch: () => [entries[0]],
	} };
	const tool = registerRouterTool(registerTreeRouter);
	const search = (offset, signal) => tool.execute("search", { action: "search", keyword: "needle", limit: 1, offset }, signal, undefined, ctx);
	const first = await search(0);
	assert.match(first.content[0].text, /entry004.*\[off-branch\]/);
	assert.equal(first.details.total, 3);
	assert.match(first.content[0].text, /\[2 more results\. Use offset=1 to continue\.\]/);
	const middle = await search(1);
	assert.match(middle.content[0].text, /entry002/);
	assert.doesNotMatch(middle.content[0].text, /entry004/);
	const last = await search(2);
	assert.match(last.content[0].text, /entry001/);
	assert.doesNotMatch(last.content[0].text, /to continue|off-branch/);
	const beyond = await search(20);
	assert.equal(beyond.details.matches, 0);
	assert.equal(beyond.details.total, 3);
	assert.match(beyond.content[0].text, /offset 20.*total:? 3/);
	assert.doesNotMatch(beyond.content[0].text, /to continue/);
	const controller = new AbortController();
	const pending = search(0, controller.signal);
	controller.abort();
	await assert.rejects(pending, /cancelled/);
});

test("tree search reads custom messages' text blocks and leaves out system messages", async () => {
	const entries = [
		{ id: "entry001", type: "message", timestamp: "2026-08-01T00:00:01.000Z", message: { role: "system", content: "needle in the prompt" } },
		{ id: "entry002", type: "custom_message", timestamp: "2026-08-01T00:00:02.000Z", customType: "agent-result", content: [{ type: "image", data: "", mimeType: "image/png" }, { type: "text", text: "Found the needle" }] },
		{ id: "entry003", type: "custom_message", timestamp: "2026-08-01T00:00:03.000Z", customType: "note", content: "a needle as a string" },
	];
	const ctx = { sessionManager: { getTree: () => entries.map((entry) => ({ entry, children: [] })), getBranch: () => entries } };
	const result = await registerRouterTool(registerTreeRouter).execute("search", { action: "search", keyword: "NEEDLE" }, undefined, undefined, ctx);
	assert.equal(result.details.total, 2);
	assert.match(result.content[0].text, /\[entry003\] .* custom_message: \[note\] a needle as a string\n\[entry002\] .* custom_message: \[agent-result\] Found the needle/);
	assert.doesNotMatch(result.content[0].text, /entry001/);
});

test("a page keeps whole records, and the next page starts after the last one shown", async (t) => {
	const store = createSessionStore(t);
	const names = ["a".repeat(1024), "b".repeat(60_000), "c"];
	for (const [index, name] of names.entries()) {
		store.writeJsonl(`${index}.jsonl`, [
			{ type: "session", id: `session-${index}`, cwd: "/work" },
			{ type: "session_info", name },
			{ type: "message", message: { role: "user", content: "hello" } },
		], 10 - index);
	}
	const tool = registerRouterTool(registerSessionsRouter);
	const search = (offset) => tool.execute("search", { action: "search", limit: 3, offset }, undefined, undefined, { cwd: "/work" });
	const first = await search(0);
	assert.deepEqual(first.details.results.map((item) => item.sessionId), ["session-0"]);
	assert.match(first.content[0].text, /^sessions \(1 returned\)\n[\s\S]*sessionFile: .*0\.jsonl[\s\S]*\n\n\[2 more results\. Use offset=1 to continue\.\]$/);
	// A record past the limits by itself is the page, cut with its full output saved, and the page after it follows.
	const second = await search(1);
	cleanupOutput(t, second.details.fullOutputPath);
	assert.deepEqual(second.details.results.map((item) => item.sessionId), ["session-1"]);
	assert.equal(fs.readFileSync(second.details.fullOutputPath, "utf8").includes(path.join(store.dir, "1.jsonl")), true);
	assert.match(second.content[0].text, /\[1 more results\. Use offset=2 to continue\.\]$/);
	assert.deepEqual((await search(2)).details.results.map((item) => item.sessionId), ["session-2"]);
});
