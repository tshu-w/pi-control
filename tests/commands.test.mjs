import "./isolated.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import {
	assertBounded,
	bindFakeRunner,
	registerCommandsRouter,
	registerRouterTool,
	scheduleRawOp,
} from "./helpers.mjs";

const cmd = (name, handler, extra = {}) => ({
	invocationName: name,
	name,
	sourceInfo: { path: `/tmp/${name}.ts`, source: "local", scope: "user" },
	handler,
	...extra,
});

function setup(command, { hasUI = true } = {}) {
	const sessionManager = {};
	const forwarded = { notifications: [], statusUpdates: [] };
	const commandContext = {
		hasUI,
		sessionManager,
		ui: {
			notify(message, type) { forwarded.notifications.push({ message, type }); },
			setStatus(key, text) { forwarded.statusUpdates.push({ key, text }); },
		},
	};
	bindFakeRunner({
		sessionManager,
		getCommand: (name) => name === command.invocationName ? command : undefined,
		createCommandContext: () => commandContext,
	});
	const tool = registerRouterTool(registerCommandsRouter);
	return { tool, ctx: { sessionManager }, forwarded };
}

test("completed commands return notifications once and preserve status updates", async () => {
	const command = cmd("ssh", async (_args, ctx) => {
		ctx.ui.setStatus("ssh", "SSH: macbook-pro:/Users/wangtianshu");
		ctx.ui.notify("SSH mode enabled: macbook-pro:/Users/wangtianshu (disable: /ssh off)", "info");
	}, { description: "Switch SSH mode" });
	const { tool, ctx, forwarded } = setup(command);
	const result = await tool.execute("ssh-on", { action: "run", name: "ssh", args: "macbook-pro:/Users/wangtianshu" }, undefined, undefined, ctx);
	assert.equal(result.content[0].text, "SSH mode enabled: macbook-pro:/Users/wangtianshu (disable: /ssh off)");
	assert.deepEqual(result.details, { status: "completed" });
	assert.deepEqual(forwarded.notifications, []);
	assert.deepEqual(forwarded.statusUpdates, [{ key: "ssh", text: "SSH: macbook-pro:/Users/wangtianshu" }]);
});

test("command failures reject while scheduled transitions remain successful", async () => {
	const originalError = new Error("boom");
	const failureCases = [
		{
			name: "handler failure",
			command: cmd("broken", async (_args, ctx) => {
				ctx.ui.notify("before failure", "warning");
				throw originalError;
			}),
			pattern: /\/broken failed: boom\n\[warning\] before failure$/,
		},
		{
			name: "interactive UI",
			command: cmd("prompt", async (_args, ctx) => ctx.ui.input("Value")),
			options: { hasUI: false },
			pattern: /\/prompt needs interactive input, which is unavailable in this mode\. Ask the user to run it\.$/,
		},
		{
			name: "swallowed transition",
			command: cmd("swallow", async (_args, ctx) => {
				try { await ctx.reload(); } catch {}
			}),
			pattern: /\/swallow failed: the reload it requested was cancelled$/,
		},
	];

	for (const item of failureCases) {
		const { tool, ctx } = setup(item.command, item.options);
		await assert.rejects(
			tool.execute(item.name, { action: "run", name: item.command.invocationName }, undefined, undefined, ctx),
			item.pattern,
		);
	}

	const transition = cmd("reload-now", async (_args, ctx) => ctx.reload());
	const { tool, ctx } = setup(transition);
	const scheduled = await tool.execute("scheduled", { action: "run", name: "reload-now" }, undefined, undefined, ctx);
	assert.equal(scheduled.content[0].text, "Scheduled reload requested by /reload-now.");
	assert.equal(scheduled.terminate, true);
	assert.deepEqual(scheduled.details, {
		status: "scheduled_transition",
		scheduledTransition: { op: "reload" },
	});

	for (const [label, command, pattern] of [
		["busy", transition, /\/reload-now requested a reload, but a occupied is already scheduled\. Try again after it takes effect\.$/],
		["swallow-busy", cmd("swallow-busy", async (_args, ctx) => { try { await ctx.reload(); } catch {} }), /\/swallow-busy requested a reload, but a occupied is already scheduled\./],
	]) {
		const { tool: busyTool, ctx: busyCtx } = setup(command);
		assert.equal(scheduleRawOp(busyCtx, "occupied", async () => {}).ok, true);
		await assert.rejects(
			busyTool.execute(label, { action: "run", name: command.invocationName }, undefined, undefined, busyCtx),
			pattern,
		);
	}
});

test("commands reject unavailable, missing, and unknown command requests", async () => {
	const { tool, ctx } = setup(cmd("known", async () => {}));
	await assert.rejects(tool.execute("missing", { action: "run" }, undefined, undefined, ctx), /Missing required parameter: name/);
	await assert.rejects(tool.execute("unknown", { action: "run", name: "missing" }, undefined, undefined, ctx), /No command named "missing"/);

	const unboundTool = registerRouterTool(registerCommandsRouter);
	await assert.rejects(
		unboundTool.execute("unavailable", { action: "run", name: "known" }, undefined, undefined, { sessionManager: {} }),
		/Running commands is unavailable in this Pi runtime/,
	);
});

test("command notifications and rendered output are bounded without duplicating captured text in details", async (t) => {
	const command = cmd("noisy", async (_args, ctx) => {
		for (let i = 0; i < 500; i++) ctx.ui.notify(`${i}:` + "x".repeat(10_000));
	}, { description: "Emit many large notifications" });
	const { tool, ctx } = setup(command);
	const result = await tool.execute("t1", { action: "run", name: "noisy" }, undefined, undefined, ctx);
	t.after(() => rmSync(dirname(result.details.fullOutputPath), { recursive: true, force: true }));
	assertBounded(result);
	assert.deepEqual(Object.keys(result.details).sort(), ["fullOutputPath", "status", "truncation"]);
	assert.equal(result.details.truncation.truncated, true);
	const fullOutput = readFileSync(result.details.fullOutputPath, "utf8");
	const notifications = fullOutput.split("\n").filter((line) => /^\d+:x/.test(line));
	assert.equal(notifications.length, 100);
	assert.ok(notifications.every((line) => line.includes("x".repeat(10_000))), "captured command output must be preserved before spill");
});

test("commands run in order with the other calls of a message, and a command knows its tool call", async () => {
	let seen;
	const { tool, ctx } = setup(cmd("where", async (_args, ctx) => { seen = ctx.toolCallId; }));
	assert.equal(tool.executionMode, "sequential");
	await tool.execute("call-7", { action: "run", name: "where" }, undefined, undefined, ctx);
	assert.equal(seen, "call-7");
});

test("without a UI, a command's notices are still its result, and an error notice fails it", async (t) => {
	const oversized = "n".repeat(60 * 1024);
	const command = cmd("guarded", async (args, ctx) => {
		ctx.ui.notify(args === "bad" ? "It failed." : args === "loud" ? oversized : "It worked.", args === "bad" ? "error" : "info");
	});
	const { tool, ctx } = setup(command, { hasUI: false });
	assert.equal((await tool.execute("ok", { action: "run", name: "guarded", args: "good" }, undefined, undefined, ctx)).content[0].text, "It worked.");
	const loud = await tool.execute("loud", { action: "run", name: "guarded", args: "loud" }, undefined, undefined, ctx);
	t.after(() => rmSync(dirname(loud.details.fullOutputPath), { recursive: true, force: true }));
	assertBounded(loud);
	assert.deepEqual(Object.keys(loud.details).sort(), ["fullOutputPath", "status", "truncation"]);
	assert.equal(loud.details.truncation.truncated, true);
	assert.equal(readFileSync(loud.details.fullOutputPath, "utf8"), oversized);
	await assert.rejects(tool.execute("bad", { action: "run", name: "guarded", args: "bad" }, undefined, undefined, ctx), { message: "/guarded bad failed.\n[error] It failed." });
});
