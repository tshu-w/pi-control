/**
 * Commands router: list extension slash commands and run them as tool calls.
 * Session-changing ctx methods are deferred to agent_settled, and ui.notify
 * output is returned as the tool result, an error as the tool's error.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { getRunner, scheduleRawOp, clearPendingRawOp } from "./command-actions.js";
import { formatExpandHint, renderCollapsed, renderToolCall } from "./render-call.js";
import { clampLimit, stringEnum } from "./utils.js";
import { fitRecords, isOutputTruncated, splitTruncationFooter, styleToolOutput, withToolOutputContract } from "./tool-output.js";

const OP_LABELS: Record<string, string> = {
	newSession: "new session",
	fork: "fork",
	switchSession: "session switch",
	navigateTree: "tree navigation",
	reload: "reload",
};

class DeferredTransitionRequested extends Error {
	readonly label: string;
	constructor(public op: string, public schedulingError?: string) {
		super(`deferred:${op}`);
		this.label = OP_LABELS[op]!;
	}
}

class InteractiveUIUnavailable extends Error {
	constructor(public method: string) {
		super(`Interactive UI unavailable: ${method} requires a real TTY`);
	}
}

const MAX_CAPTURE_ITEMS = 100;

interface Capture {
	notifications: Array<{ level: "info" | "warning" | "error"; message: string }>;
}

interface MediatedContext {
	ctx: ExtensionCommandContext;
	clearOwnPendingRawOp(): boolean;
	getTransitionRequest(): DeferredTransitionRequested | null;
}

function mediateCtx(ctx: ExtensionCommandContext, capture: Capture, toolCallId: string): MediatedContext {
	const hasUI: boolean = !!ctx?.hasUI;
	let rawOpToken: symbol | null = null;
	let transitionRequest: DeferredTransitionRequested | null = null;

	const scheduleTransition = (op: string, runner: (commandCtx: ExtensionCommandContext) => Promise<{ cancelled?: boolean } | void>): never => {
		const result = scheduleRawOp(ctx, OP_LABELS[op]!, runner);
		if (!result.ok) {
			transitionRequest = new DeferredTransitionRequested(op, result.reason);
			throw transitionRequest;
		}
		rawOpToken = result.token;
		transitionRequest = new DeferredTransitionRequested(op);
		throw transitionRequest;
	};

	const mediatedUI: ExtensionCommandContext["ui"] = Object.create(ctx.ui ?? null);
	mediatedUI.notify = (message: string, type: "info" | "warning" | "error" = "info") => {
		if (capture.notifications.length < MAX_CAPTURE_ITEMS) {
			capture.notifications.push({ level: type, message: String(message) });
		}
	};
	mediatedUI.select = async (...args) => {
		if (!hasUI) throw new InteractiveUIUnavailable("ui.select");
		return ctx.ui.select(...args);
	};
	mediatedUI.confirm = async (...args) => {
		if (!hasUI) throw new InteractiveUIUnavailable("ui.confirm");
		return ctx.ui.confirm(...args);
	};
	mediatedUI.input = async (...args) => {
		if (!hasUI) throw new InteractiveUIUnavailable("ui.input");
		return ctx.ui.input(...args);
	};
	mediatedUI.custom = async (...args) => {
		if (!hasUI) throw new InteractiveUIUnavailable("ui.custom");
		return ctx.ui.custom(...args);
	};
	mediatedUI.editor = async (...args) => {
		if (!hasUI) throw new InteractiveUIUnavailable("ui.editor");
		return ctx.ui.editor(...args);
	};

	const mediated: ExtensionCommandContext = Object.create(ctx);
	const override = <K extends keyof ExtensionCommandContext>(name: K, value: ExtensionCommandContext[K]) => {
		Object.defineProperty(mediated, name, { value, writable: true, configurable: true, enumerable: true });
	};
	override("ui", mediatedUI);
	// The tool call the command runs as part of, so that it can tell it runs within a turn at the model's request.
	override("toolCallId" as keyof ExtensionCommandContext, toolCallId as never);
	override("newSession", (opts) => scheduleTransition("newSession", (c) => c.newSession(opts)));
	override("fork", (entryId, opts) => scheduleTransition("fork", (c) => c.fork(entryId, opts)));
	override("switchSession", (sessionPath, opts) => scheduleTransition("switchSession", (c) => c.switchSession(sessionPath, opts)));
	override("navigateTree", (targetId, opts) => scheduleTransition("navigateTree", (c) => c.navigateTree(targetId, opts)));
	override("reload", () => scheduleTransition("reload", (c) => c.reload()));
	return {
		ctx: mediated,
		clearOwnPendingRawOp: () => rawOpToken !== null && clearPendingRawOp(ctx, rawOpToken),
		getTransitionRequest: () => transitionRequest,
	};
}

function formatNotifications(capture: Capture): string[] {
	return capture.notifications.map((notification) =>
		notification.level === "info" ? notification.message : `[${notification.level}] ${notification.message}`,
	);
}

function throwCommandError(text: string, capture: Capture, cause: unknown): never {
	throw new Error([text, ...formatNotifications(capture)].join("\n"), { cause });
}

export function registerCommandsRouter(pi: ExtensionAPI) {
	pi.registerTool(withToolOutputContract({
		name: "commands",
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		// A command can change the session, as pi-exec's /env moves its tools: the calls of the same message run in order,
		// those before it ending first and those after it starting after it.
		executionMode: "sequential",
		label: "Commands",
		description: "List and run registered extension slash commands.",
		promptSnippet: "List and run registered extension slash commands",
		promptGuidelines: [
			"Use sessions, tree, and models directly for their respective operations.",
		],
		parameters: Type.Object({
			action: stringEnum(["list", "run"] as const, { description: "Action to perform" }),
			name: Type.Optional(Type.String({ description: "Command name for run, without the leading slash. Required for run." })),
			args: Type.Optional(Type.String({ description: "Argument string for run, passed verbatim to the command handler (default: empty)." })),
			filter: Type.Optional(Type.String({ description: "Case-insensitive substring filter on command names and descriptions for list." })),
			limit: Type.Optional(Type.Integer({ description: "Maximum results for list (default: 20, max: 200).", minimum: 1, maximum: 200, default: 20 })),
			offset: Type.Optional(Type.Integer({ description: "Number of filtered results to skip for list (default: 0).", minimum: 0, default: 0 })),
		}),
		renderCall(args, theme, context) {
			return renderToolCall("commands", args, theme, !context.isPartial);
		},
		renderResult(result, { expanded }, theme, context) {
			const text = result.content.find((part) => part.type === "text")?.text ?? "";
			const truncated = isOutputTruncated(result.details);
			if (context.isError) return new Text(theme.fg("error", text), 0, 0);
			if (expanded) return new Text(styleToolOutput(text, truncated, theme), 0, 0);

			if (context.args.action === "list") {
				const lines = text.split("\n");
				const commandLines = lines.filter((line) => line.startsWith("/"));
				if (commandLines.length <= 20) return new Text(styleToolOutput(text, truncated, theme), 0, 0);

				const footerLines = lines.slice(lines.lastIndexOf(commandLines.at(-1)!) + 1).filter(Boolean);
				return renderCollapsed(commandLines.slice(20).join("\n"), (hidden) => {
					const visible = [
						...commandLines.slice(0, 20).map((line) => theme.fg("toolOutput", line)),
						"",
						formatExpandHint(hidden, theme, context),
					];
					if (footerLines.length > 0) visible.push("", ...footerLines.map((line) => styleToolOutput(line, truncated, theme)));
					return new Text(visible.join("\n"), 0, 0);
				});
			}

			if (context.args.action === "run") {
				const { body, footer } = splitTruncationFooter(text, truncated);
				const lines = body.split("\n");
				while (lines.at(-1) === "") lines.pop();
				if (lines.length <= 15) return new Text(styleToolOutput(text, truncated, theme), 0, 0);

				return renderCollapsed(lines.slice(15).join("\n"), (hidden) => {
					const visible = [
						...lines.slice(0, 15).map((line) => theme.fg("toolOutput", line)),
						"",
						formatExpandHint(hidden, theme, context),
					];
					if (footer !== null) visible.push("", styleToolOutput(footer, true, theme));
					return new Text(visible.join("\n"), 0, 0);
				});
			}

			return new Text(styleToolOutput(text, truncated, theme), 0, 0);
		},
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			switch (params.action) {
				case "list": {
					const all = pi.getCommands().filter((c) => c.source === "extension");
					const filter = (params.filter ?? "").toLowerCase();
					const filtered = filter
						? all.filter(c =>
							c.name.toLowerCase().includes(filter) ||
							(c.description ?? "").toLowerCase().includes(filter))
						: all;

					const limit = Math.max(1, clampLimit(params.limit, 20, 200));
					const offset = clampLimit(params.offset, 0, Number.MAX_SAFE_INTEGER);
					const total = filtered.length;
					const page = filtered.slice(offset, offset + limit);

					if (page.length === 0) {
						return {
							content: [{ type: "text", text: total > 0
								? `No commands at offset ${offset} (total: ${total}).`
								: filter ? `No commands match "${filter}".` : "No extension commands registered." }],
							details: { total, offset, limit, commands: [] },
						};
					}

					const lines = page.map(c => {
						const parts = [`/${c.name}`];
						if (c.description) parts.push(`— ${c.description}`);
						parts.push(`(${c.sourceInfo.source})`);
						return parts.join(" ");
					});
					const shown = fitRecords(lines, (some) => some.join("\n"));
					const remaining = total - offset - shown;
					const continuation = remaining > 0
						? `\n\n[${remaining} more results. Use offset=${offset + shown} to continue.]`
						: "";
					return {
						content: [{ type: "text", text: lines.slice(0, shown).join("\n") + continuation }],
						details: {
							total, offset, limit,
							commands: page.slice(0, shown).map(c => ({
								invocationName: c.name,
								source: c.sourceInfo.source,
								path: c.sourceInfo.path,
								scope: c.sourceInfo.scope,
							})),
						},
					};
				}

				case "run": {
					const runner = getRunner(ctx);
					if (!runner) {
						throw new Error("Running commands is unavailable in this Pi runtime. Ask the user to run the slash command.");
					}
					const name = (params.name ?? "").trim();
					const args = params.args ?? "";
					if (!name) {
						throw new Error("Missing required parameter: name.");
					}
					const cmd = runner.getCommand(name);
					if (!cmd) {
						throw new Error(`No command named "${name}". Use commands(action="list") to see available commands.`);
					}

					const invocation = `/${name}${args ? " " + args : ""}`;
					const realCtx = runner.createCommandContext();
					const capture: Capture = { notifications: [] };

					let mediated: MediatedContext | null = null;
					let reported: Error | undefined;
					try {
						mediated = mediateCtx(realCtx, capture, toolCallId);
						await cmd.handler(args, mediated.ctx);
						const swallowedTransition = mediated.getTransitionRequest();
						if (swallowedTransition) {
							if (mediated.clearOwnPendingRawOp()) {
								const label = swallowedTransition.label;
								throw new Error(`the ${label} it requested was cancelled`);
							}
							throw swallowedTransition;
						}
						// A command that reports an error fails, whatever it returns.
						if (capture.notifications.some((notification) => notification.level === "error")) {
							reported = new Error([`${invocation} failed.`, ...formatNotifications(capture)].join("\n"));
							throw reported;
						}
						return {
							content: [{ type: "text", text: formatNotifications(capture).join("\n") || `${invocation} completed.` }],
							details: { status: "completed" },
						};
					} catch (e) {
						if (e === reported) throw e;
						if (e instanceof DeferredTransitionRequested) {
							if (e.schedulingError) {
								throwCommandError(`${invocation} requested a ${e.label}, but ${e.schedulingError}. Try again after it takes effect.`, capture, e);
							}
							return {
								content: [{ type: "text", text: [`Scheduled ${e.label} requested by ${invocation}.`, ...formatNotifications(capture)].join("\n") }],
								details: { status: "scheduled_transition", scheduledTransition: { op: e.op } },
								terminate: true,
							};
						}
						const request = mediated?.getTransitionRequest();
						if (request && mediated?.clearOwnPendingRawOp()) {
							capture.notifications.push({
								level: "warning",
								message: `The ${request.label} requested before the failure was cancelled.`,
							});
						}
						if (e instanceof InteractiveUIUnavailable) {
							throwCommandError(`${invocation} needs interactive input, which is unavailable in this mode. Ask the user to run it.`, capture, e);
						}
						throwCommandError(`${invocation} failed: ${e instanceof Error ? e.message : String(e)}`, capture, e);
					}
				}
			}
		},
	}, {
		tempPrefix: "pi-control-command",
	}));
}
