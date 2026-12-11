import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { clearPendingRawOp, getRunner, scheduleRawOp } from "./command-actions.js";
import { collapseBody, collapseList, pageBounds, paginatePage, registerRouter, renderRouterResult, textResult } from "./tool-output.js";
import { stringEnum } from "./utils.js";

const OP_LABELS = { newSession: "new session", fork: "fork", switchSession: "session switch", navigateTree: "tree navigation", reload: "reload" } as const;
const INTERACTIVE_UI = ["select", "confirm", "input", "custom", "editor"] as const;

class DeferredTransition extends Error {
	readonly label: string;
	constructor(public op: keyof typeof OP_LABELS, public schedulingError?: string) {
		super(`deferred:${op}`);
		this.label = OP_LABELS[op];
	}
}
class InteractiveUIUnavailable extends Error {}

type Notice = { level: "info" | "warning" | "error"; message: string };
const formatNotices = (notes: Notice[]) => notes.map((n) => (n.level === "info" ? n.message : `[${n.level}] ${n.message}`));

function mediateCtx(ctx: ExtensionCommandContext, notes: Notice[], toolCallId: string) {
	let rawOpToken: symbol | null = null;
	let transition: DeferredTransition | null = null;
	const ui: ExtensionCommandContext["ui"] = Object.create(ctx.ui ?? null);
	ui.notify = (message: string, level: "info" | "warning" | "error" = "info") => { if (notes.length < 100) notes.push({ level, message: String(message) }); };
	for (const method of INTERACTIVE_UI) {
		(ui as any)[method] = async (...args: unknown[]) => {
			if (!ctx?.hasUI) throw new InteractiveUIUnavailable(`Interactive UI unavailable: ui.${method} requires a real TTY`);
			return (ctx.ui[method] as (...a: unknown[]) => unknown)(...args);
		};
	}
	const mediated: ExtensionCommandContext = Object.create(ctx);
	const define = (name: string, value: unknown) => Object.defineProperty(mediated, name, { value, writable: true, configurable: true, enumerable: true });
	define("ui", ui);
	define("toolCallId", toolCallId);
	for (const [op, label] of Object.entries(OP_LABELS) as Array<[keyof typeof OP_LABELS, string]>) {
		define(op, (...args: unknown[]) => {
			const res = scheduleRawOp(ctx, label, (c) => (c[op] as (...a: unknown[]) => Promise<{ cancelled?: boolean } | void>)(...args));
			if (res.ok) rawOpToken = res.token;
			throw (transition = new DeferredTransition(op, res.ok ? undefined : res.reason));
		});
	}
	return { ctx: mediated, clearOwn: () => rawOpToken !== null && clearPendingRawOp(ctx, rawOpToken), getTransition: () => transition };
}

export function registerCommandsRouter(pi: ExtensionAPI) {
	registerRouter(pi, {
		name: "commands",
		executionMode: "sequential",
		label: "Commands",
		description: "List and run registered extension slash commands.",
		promptSnippet: "List and run registered extension slash commands",
		promptGuidelines: ["Use sessions, tree, and models directly for their respective operations."],
		parameters: Type.Object({
			action: stringEnum(["list", "run"] as const, { description: "Action to perform" }),
			name: Type.Optional(Type.String({ description: "Command name for run, without the leading slash. Required for run." })),
			args: Type.Optional(Type.String({ description: "Argument string for run, passed verbatim to the command handler (default: empty)." })),
			filter: Type.Optional(Type.String({ description: "Case-insensitive substring filter on command names and descriptions for list." })),
			limit: Type.Optional(Type.Integer({ description: "Maximum results for list (default: 20, max: 200).", minimum: 1, maximum: 200, default: 20 })),
			offset: Type.Optional(Type.Integer({ description: "Number of filtered results to skip for list (default: 0).", minimum: 0, default: 0 })),
		}),
		renderResult: (result, options, theme, context) => renderRouterResult(result, options, theme, context, (text, truncated) =>
			context.args.action === "list" ? collapseList(text, "/", 20)
			: context.args.action === "run" ? collapseBody(text, truncated, 15) : null,
		),
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			if (params.action === "list") {
				const all = pi.getCommands().filter((c) => c.source === "extension");
				const filter = (params.filter ?? "").toLowerCase();
				const filtered = filter ? all.filter((c) => c.name.toLowerCase().includes(filter) || (c.description ?? "").toLowerCase().includes(filter)) : all;
				const { limit, offset } = pageBounds(params, 20, 200);
				const total = filtered.length;
				if (offset >= total) {
					return textResult(
						total > 0 ? `No commands at offset ${offset} (total: ${total}).` : filter ? `No commands match "${filter}".` : "No extension commands registered.",
						{ total, offset, limit, commands: [] },
					);
				}
				const paged = paginatePage(filtered, offset, limit, (c) => [`/${c.name}`, ...(c.description ? [`— ${c.description}`] : []), `(${c.sourceInfo.source})`].join(" "), (s) => s.join("\n"));
				return textResult(paged.text, {
					total, offset, limit,
					commands: paged.items.map((c) => ({ invocationName: c.name, source: c.sourceInfo.source, path: c.sourceInfo.path, scope: c.sourceInfo.scope })),
				});
			}

			if (params.action !== "run") throw new Error(`Unknown action: ${String(params.action)}`);
			const runner = getRunner(ctx);
			if (!runner) throw new Error("Running commands is unavailable in this Pi runtime. Ask the user to run the slash command.");
			const name = (params.name ?? "").trim();
			const args = params.args ?? "";
			if (!name) throw new Error("Missing required parameter: name.");
			const cmd = runner.getCommand(name);
			if (!cmd) throw new Error(`No command named "${name}". Use commands(action="list") to see available commands.`);

			const invocation = `/${name}${args ? " " + args : ""}`;
			const notes: Notice[] = [];
			const mediated = mediateCtx(runner.createCommandContext(), notes, toolCallId);
			const err = (msg: string, cause?: unknown) => new Error([msg, ...formatNotices(notes)].join("\n"), cause ? { cause } : undefined);
			let reported: Error | undefined;
			try {
				await cmd.handler(args, mediated.ctx);
				const swallowed = mediated.getTransition();
				if (swallowed) {
					if (mediated.clearOwn()) throw new Error(`the ${swallowed.label} it requested was cancelled`);
					throw swallowed;
				}
				if (notes.some((n) => n.level === "error")) throw (reported = err(`${invocation} failed.`));
				return textResult(formatNotices(notes).join("\n") || `${invocation} completed.`, { status: "completed" });
			} catch (e) {
				if (e === reported) throw e;
				if (e instanceof DeferredTransition) {
					if (e.schedulingError) throw err(`${invocation} requested a ${e.label}, but ${e.schedulingError}. Try again after it takes effect.`, e);
					return textResult(
						[`Scheduled ${e.label} requested by ${invocation}.`, ...formatNotices(notes)].join("\n"),
						{ status: "scheduled_transition", scheduledTransition: { op: e.op } }, { terminate: true },
					);
				}
				const req = mediated.getTransition();
				if (req && mediated.clearOwn()) notes.push({ level: "warning", message: `The ${req.label} requested before the failure was cancelled.` });
				if (e instanceof InteractiveUIUnavailable) throw err(`${invocation} needs interactive input, which is unavailable in this mode. Ask the user to run it.`, e);
				throw err(`${invocation} failed: ${e instanceof Error ? e.message : String(e)}`, e);
			}
		},
	}, "pi-control-command");
}
