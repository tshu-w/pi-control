import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { hasPending, scheduleAction, type PendingAction } from "./command-actions.js";
import { pageBounds, paginatePage, registerRouter, renderRouterResult, textResult } from "./tool-output.js";
import { scanSessions, stringEnum } from "./utils.js";

export function registerSessionsRouter(pi: ExtensionAPI) {
	registerRouter(pi, {
		name: "sessions",
		label: "Sessions",
		description: "Manage Sessions: inspect state, search, resume, create, rename, queue user messages, or reload extensions and runtime. resume and new replace the active Session and its context. resume, new, and reload take effect after the current turn.",
		promptSnippet: "Manage Sessions",
		promptGuidelines: ["Use sessions(action='resume') or sessions(action='new') for user-approved Session changes."],
		parameters: Type.Object({
			action: stringEnum(["info", "search", "resume", "new", "name", "queue_message", "reload"] as const, { description: "Action to perform" }),
			sessionFile: Type.Optional(Type.String({ description: "Full path to a Session .jsonl file for resume. Required for resume." })),
			linkParent: Type.Optional(Type.Boolean({ description: "Link the current Session as parent when creating a new Session (default: true)." })),
			name: Type.Optional(Type.String({ description: "Non-empty Session display name. Required for name." })),
			message: Type.Optional(Type.String({ description: "Non-empty user message. Required for queue_message; optional next-turn instruction for resume, new, or reload." })),
			deliverAs: Type.Optional(stringEnum(["steer", "followUp"] as const, { description: "Delivery mode for queue_message (default: followUp). followUp waits until the current turn ends; steer delivers after current tool calls, before the next model call." })),
			keyword: Type.Optional(Type.String({ description: "Case-insensitive keyword for search." })),
			scope: Type.Optional(stringEnum(["cwd", "all"] as const, { description: "Search scope (default: cwd). cwd searches Sessions in the current working directory; all searches every Session." })),
			limit: Type.Optional(Type.Integer({ description: "Maximum search results (default: 10, max: 100).", minimum: 1, maximum: 100 })),
			offset: Type.Optional(Type.Integer({ description: "Number of search results to skip (default: 0).", minimum: 0 })),
		}),
		renderResult: (result, options, theme, context) => renderRouterResult(result, options, theme, context, (text) => {
			if (context.args.action !== "search") return null;
			const sections = text.split("\n\n");
			return {
				header: [sections[0]!],
				items: sections.filter((s) => s.startsWith("- name=")),
				max: 5,
				footers: sections.filter((s) => /^\[(?:Showing |Line |\d+ more results\.)/.test(s)),
				sep: "\n\n",
			};
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			if ((params.action === "resume" || params.action === "new" || params.action === "reload") && params.message !== undefined && !params.message.trim()) {
				throw new Error("`message` must contain at least one non-whitespace character when provided.");
			}
			const schedule = (action: PendingAction, text: string, details: Record<string, unknown>) => scheduleAction(ctx, {
				action,
				successText: `${text}${params.message ? " (with follow-up message)" : ""}.`,
				details: { ...details, messageScheduled: params.message !== undefined },
			});
			switch (params.action) {
				case "info": {
					const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null;
					const thinkingLevel = pi.getThinkingLevel(), usage = ctx.getContextUsage();
					const sessionFile = ctx.sessionManager.getSessionFile() || null;
					const sessionName = ctx.sessionManager.getSessionName() || null;
					const entries = ctx.sessionManager.getEntries().length;
					const lines = [
						`model: ${model ?? "none"}`, `thinking: ${thinkingLevel}`, `session: ${sessionName ?? "(unnamed)"}`,
						`file: ${sessionFile ?? "(ephemeral)"}`, `cwd: ${ctx.cwd}`, `entries: ${entries}`,
						...(usage && typeof usage.tokens === "number" ? [`context tokens: ${usage.tokens}/${usage.contextWindow}`] : []),
					];
					return textResult(lines.join("\n"), { model, thinkingLevel, sessionName, sessionFile, cwd: ctx.cwd, entries, usage });
				}

				case "search": {
					const { limit, offset } = pageBounds(params, 10, 100);
					const scope = (params.scope ?? "cwd") as "cwd" | "all";
					const matches = await scanSessions(params.keyword, Infinity, signal, { scope, cwd: ctx.cwd });
					const total = matches.length;
					if (offset >= total) {
						const match = params.keyword ? ` matching ${JSON.stringify(params.keyword)}` : "";
						return textResult(
							total > 0 ? `No sessions at offset ${offset} (total: ${total}, scope: ${scope}).` : `No sessions found${match} (scope: ${scope}).`,
							{ results: [], scope, total, offset, limit },
						);
					}
					const paged = paginatePage(matches, offset, limit, (r) => [
						`- name=${JSON.stringify(r.name || "(unnamed)")}${r.timestamp ? ` timestamp=${r.timestamp}` : ""}${r.cwd ? ` cwd=${JSON.stringify(r.cwd)}` : ""}`,
						`  sessionFile: ${JSON.stringify(r.file)}`,
						...(r.matchSnippets?.length ? r.matchSnippets.map((s) => `  match: ${JSON.stringify(s)}`)
							: r.firstMessage ? [`  preview: ${JSON.stringify(r.firstMessage.slice(0, 150))}`] : []),
					].join("\n"), (some) => `sessions (${some.length} returned)\n\n${some.join("\n\n")}`);
					return textResult(paged.text, {
						results: paged.items.map(({ file, sessionId, timestamp, name, cwd }) => ({ sessionFile: file, sessionId, timestamp, name, cwd })),
						scope, total, offset, limit,
					});
				}

				case "resume": {
					const file = params.sessionFile;
					if (!file) throw new Error("`sessionFile` is required for resume.");
					if (!file.endsWith(".jsonl")) throw new Error(`Session path is not a .jsonl file: ${file}`);
					if (!fs.existsSync(file)) throw new Error(`Session file not found: ${file}`);
					if (!fs.statSync(file).isFile()) throw new Error(`Session path is not a .jsonl file: ${file}`);
					return schedule({ kind: "resume", file, message: params.message }, `Scheduled session switch to: ${file}`, { scheduled: "resume", sessionFile: file });
				}

				case "new": {
					const linkParent = params.linkParent ?? true;
					const parentSession = linkParent ? ctx.sessionManager.getSessionFile() ?? undefined : undefined;
					return schedule(
						{ kind: "new", parentSession, message: params.message },
						"Scheduled new session creation",
						{ scheduled: "new", linkParent, parentSession: parentSession ?? null },
					);
				}

				case "name": {
					if (!params.name?.trim()) throw new Error("`name` must contain at least one non-whitespace character.");
					pi.setSessionName(params.name);
					return textResult(`Session named: ${JSON.stringify(params.name)}`, { name: params.name });
				}

				case "queue_message": {
					if (!params.message?.trim()) throw new Error("`message` must contain at least one non-whitespace character.");
					if (hasPending(ctx)) throw new Error("A session change is already scheduled; it takes effect after this turn. Pass follow-up text in that call's `message` next time.");
					const deliverAs = params.deliverAs ?? "followUp";
					pi.sendUserMessage(params.message, { deliverAs });
					return textResult(`Message submitted as ${deliverAs}.`, { deliverAs });
				}

				case "reload":
					return schedule({ kind: "reload", message: params.message }, "Scheduled runtime reload", { scheduled: "reload" });
			}
		},
	});
}
