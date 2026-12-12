import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { clampLimit, scanSessions } from "../extensions/utils.ts";
import { createSessionStore } from "./helpers.mjs";

const userMsg = (text) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const ownToolResult = (text) => ({ type: "message", message: { role: "toolResult", toolName: "sessions", content: [{ type: "text", text }] } });

function seedSessions(t) {
	const store = createSessionStore(t, "--fixture--");
	const fileA = store.writeSession({ cwd: "/proj/a", name: "alpha", entries: [userMsg("deploy the zeppelin service")] });
	store.writeSession({ cwd: "/proj/b", name: "beta", entries: [userMsg("unrelated work"), ownToolResult("zeppelin mentioned only in own tool output")] });
	store.writeSession({ cwd: "/proj/a", name: "gamma", entries: [userMsg("another project-a session")] });
	return { store, fileA };
}

test("keyword match returns snippets from real content and skips own tool results", async (t) => {
	const { fileA } = seedSessions(t);
	const results = await scanSessions("zeppelin", 10, undefined, { scope: "all" });
	assert.equal(results.length, 1);
	assert.equal(results[0].file, fileA);
	assert.match(results[0].matchSnippets[0], /\[user\].*zeppelin/);
	assert.ok(results.every((r) => r.name !== "beta"));
});

test("scope=cwd filters by session header", async (t) => {
	seedSessions(t);
	const results = await scanSessions(undefined, 10, undefined, { scope: "cwd", cwd: "/proj/a" });
	assert.equal(results.length, 2);
	assert.ok(results.every((r) => r.cwd === "/proj/a"));
});

test("metadata hits (session name) count without snippets", async (t) => {
	seedSessions(t);
	const results = await scanSessions("gamma", 10, undefined, { scope: "all" });
	assert.equal(results.length, 1);
	assert.equal(results[0].name, "gamma");
	assert.equal(results[0].matchSnippets, undefined);
});

test("latest session name is read beyond the initial metadata window", async (t) => {
	const { store } = seedSessions(t);
	const entries = [userMsg("long-running session")];
	for (let i = 0; i < 60; i++) entries.push(userMsg(`filler ${i}`));
	entries.push({ type: "session_info", name: "renamed-late" });
	const file = store.writeSession({ cwd: "/proj/late", name: "original", entries });

	const results = await scanSessions("renamed-late", 10, undefined, { scope: "all" });
	assert.equal(results.length, 1);
	assert.equal(results[0].file, file);
	assert.equal(results[0].name, "renamed-late");
	assert.equal(results[0].matchSnippets, undefined);
});

test("limit stops the scan early, newest first", async (t) => {
	seedSessions(t);
	const results = await scanSessions(undefined, 2, undefined, { scope: "all" });
	assert.equal(results.length, 2);
	assert.deepEqual(results.map((r) => r.name), ["gamma", "beta"], "newest sessions must come first");
});

test("cancellation rejects instead of returning partial results", async (t) => {
	seedSessions(t);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(
		scanSessions(undefined, 10, controller.signal, { scope: "all" }),
		/Session search cancelled/,
	);
});

test("cwd search falls back when the first line cannot settle the filter", async (t) => {
	const store = createSessionStore(t, "--fixture--");
	const cwd = "/proj/汉字";
	const header = JSON.stringify({ type: "session", cwd });
	const otherHeader = JSON.stringify({ type: "session", cwd: "/other" });
	const message = JSON.stringify(userMsg("prefix probe match"));
	const fixtures = [
		{ lines: [header + "\r", message], matches: true },
		{ lines: [JSON.stringify({ type: "session", cwd, padding: "x".repeat(4096) }), message], matches: true },
		{ lines: [otherHeader + " ".repeat(4096) + "invalid", header, message], matches: true },
		{ lines: [JSON.stringify({ type: "unknown", cwd: "/other" }), header, message], matches: true },
		{ lines: ['{"type":"session"}', header, message], matches: false },
		{ lines: [otherHeader, header, message], matches: false },
	];
	const expected = [];
	for (const [index, { lines, matches }] of fixtures.entries()) {
		const file = store.writeJsonl(`f${index}.jsonl`, lines);
		if (matches) expected.push(file);
	}

	const results = await scanSessions("prefix probe match", Infinity, undefined, { scope: "cwd", cwd });
	assert.deepEqual(results.map(({ file }) => file).sort(), expected.sort());
});

test("router limits reject unbounded page sizes", () => {
	assert.equal(clampLimit(1_000_000, 10, 100), 100);
	assert.equal(clampLimit(-10, 10, 100), 0);
	assert.equal(clampLimit(undefined, 10, 100), 10);
});
