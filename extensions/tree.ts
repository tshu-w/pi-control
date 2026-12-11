import { setImmediate } from "node:timers/promises";
import { AgentSession, type ExtensionAPI, type ExtensionContext, type SessionEntry, type SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { scheduleAction } from "./command-actions.js";
import { pageBounds, paginatePage, registerRouter, renderRouterResult, splitTruncationFooter, textResult } from "./tool-output.js";
import { extractText, formatEntryPreview, getEntryText, stringEnum } from "./utils.js";

const SETTINGS_TYPES = new Set(["label", "custom", "custom_message", "model_change", "thinking_level_change", "session_info"]);
const compaction: { pending: WeakMap<object, { customInstructions?: string; signal?: AbortSignal }>; inFlight: WeakSet<object>; patched: boolean } =
	((globalThis as any)[Symbol.for("pi-control:in-turn-compaction")] ??= { pending: new WeakMap(), inFlight: new WeakSet(), patched: false });

function installCompactionBoundary(): boolean {
	if (compaction.patched) return true;
	const proto = AgentSession.prototype as any;
	const { _compactBeforeNextAssistantResponse: prepare, compact } = proto;
	if (typeof prepare !== "function" || typeof compact !== "function" || typeof proto._clearManualCompactionState !== "function") return false;
	proto._compactBeforeNextAssistantResponse = async function (context: any) {
		const owner = this.sessionManager;
		const req = compaction.pending.get(owner);
		if (!req) return prepare.call(this, context);
		compaction.pending.delete(owner);
		req.signal?.throwIfAborted();
		compaction.inFlight.add(owner);
		try {
			const facade = new Proxy(this, {
				get: (t, p) => p === "abort" ? async () => {} : typeof Reflect.get(t, p, t) === "function" ? Reflect.get(t, p, t).bind(t) : Reflect.get(t, p, t),
				set: (t, p, v) => Reflect.set(t, p, v, t),
			});
			await compact.call(facade, req.customInstructions);
			req.signal?.throwIfAborted();
			return { ...context, messages: this.agent.state.messages.slice() };
		} finally { compaction.inFlight.delete(owner); }
	};
	return (compaction.patched = true);
}

const inline = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 80);

function entryPreview(e: SessionEntry): string {
	if (e.type === "message") {
		const m = e.message;
		if (!m) return "";
		if (m.role === "toolResult") return `[${m.toolName ?? "tool"}] ${m.isError ? "ERROR" : "OK"}`;
		const content = "content" in m ? m.content : undefined;
		const tool = Array.isArray(content) ? content.find((p: any) => p?.type === "toolCall" && typeof p.name === "string") as { name?: string } | undefined : undefined;
		return tool?.name ? `[tool: ${tool.name}]` : inline(extractText(content));
	}
	if (e.type === "branch_summary" || e.type === "compaction") return inline(e.summary ?? "");
	if (e.type === "custom_message") return inline(extractText(e.content));
	if (e.type === "model_change") return `${e.provider ?? "?"}/${e.modelId ?? "?"}`;
	return e.type === "thinking_level_change" ? (e.thinkingLevel ?? "") : e.type === "label" ? (e.label ?? "") : e.type === "session_info" ? (e.name ?? "") : "";
}

function fmtOverview(entry: SessionEntry, label?: string): string {
	const kind = entry.type === "message" ? (entry.message?.role ?? "message") : entry.type === "custom_message" ? (entry.customType ?? "custom_message") : (entry.type ?? "entry");
	const p = entryPreview(entry);
	return `[${String(entry.id ?? "?").slice(0, 8)}] ${typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 19) : ""} ${kind}${label ? ` (${label})` : ""}${p ? `: ${p}` : ""}`;
}

function renderTreeOverview(roots: SessionTreeNode[], branch: SessionEntry[], getLabel: (id: string) => string | undefined, offset: number, limit: number) {
	if (!branch.length) return null;
	const branchIds = new Set(branch.map((e) => e.id));
	const byId = new Map<string, SessionTreeNode>();
	for (const stack = [...roots]; stack.length;) { const n = stack.pop()!; byId.set(n.entry.id, n); stack.push(...n.children); }

	let totalSideBranches = 0;
	const forkPoints: Array<{ entry: SessionEntry; label?: string; branches: Array<{ rep: SessionTreeNode; time: number; depth: number; leaves: number }> }> = [];
	for (const entry of branch) {
		const off = (byId.get(entry.id)?.children ?? []).filter((c) => !branchIds.has(c.entry.id));
		if (!off.length) continue;
		const branches = off.map((root) => {
			let leaves = 0, latestTime = 0, latestDepth = 1, rep = root;
			const stack: Array<{ node: SessionTreeNode; anc: SessionTreeNode | null; depth: number }> = [{ node: root, anc: null, depth: 1 }];
			while (stack.length) {
				const { node, anc, depth } = stack.pop()!;
				const hasP = entryPreview(node.entry).length > 0;
				if (!node.children.length) {
					leaves++;
					const ts = Date.parse(node.entry.timestamp || "") || 0;
					if (leaves === 1 || ts > latestTime) { latestTime = ts; latestDepth = depth; rep = hasP ? node : (anc ?? node); }
				} else for (const child of node.children) stack.push({ node: child, anc: hasP ? node : anc, depth: depth + 1 });
			}
			return { rep, time: latestTime, depth: latestDepth, leaves };
		}).sort((a, b) => (b.time - a.time) || a.rep.entry.id.localeCompare(b.rep.entry.id));
		forkPoints.push({ entry, label: getLabel(entry.id), branches });
		totalSideBranches += branches.length;
	}

	forkPoints.reverse();
	const page = forkPoints.slice(offset, offset + limit);
	const tip = branch.at(-1)!;
	const hasMore = offset + page.length < forkPoints.length;
	const lines = [`current branch (${branch.length} entries, tip ${fmtOverview(tip, getLabel(tip.id))})`];
	if (!page.length) lines.push(forkPoints.length ? `(no fork points on this page, offset ${offset})` : "(no side branches)");
	else {
		page.forEach((fp, fi) => {
			const lastFp = fi === page.length - 1 && !hasMore;
			lines.push(`${lastFp ? "└─ " : "├─ "}${fmtOverview(fp.entry, fp.label)}`);
			fp.branches.forEach((b, bi) => {
				const nested = b.leaves > 1 ? `, ${b.leaves} leaves, ${b.leaves - 1} nested` : "";
				lines.push(`${lastFp ? "   " : "│  "}${bi === fp.branches.length - 1 ? "└─ " : "├─ "}${fmtOverview(b.rep.entry, b.rep.label)} (${b.depth} entries${nested})`);
			});
		});
		if (hasMore) lines.push(`[${forkPoints.length - offset - page.length} more fork points. Use offset=${offset + page.length} to continue.]`);
	}
	return textResult(lines.join("\n"), { scope: "tree", tipEntryId: tip.id, total: forkPoints.length, shown: page.length, offset, limit, hasMore, totalSideBranches });
}

function requireEntry(ctx: ExtensionContext, entryId: string | undefined, action: string): SessionEntry {
	if (!entryId) throw new Error(`\`entryId\` is required for ${action}.`);
	const entry = ctx.sessionManager.getEntry(entryId);
	if (!entry) throw new Error(`Entry not found: ${entryId}`);
	return entry;
}

export function registerTreeRouter(pi: ExtensionAPI) {
	installCompactionBoundary();
	pi.on("agent_settled", (_e, ctx) => { compaction.pending.delete(ctx.sessionManager); });
	pi.on("session_shutdown", (_e, ctx) => { compaction.pending.delete(ctx.sessionManager); });

	registerRouter(pi, {
		name: "tree",
		label: "Tree",
		description: "Browse and navigate the current Session tree, search entries, manage labels, fork a new Session before a user message, or compact model context. navigate and fork take effect after the current turn; compact takes effect after the current tool batch, before the next model request.",
		promptSnippet: "Browse and navigate the current Session tree",
		promptGuidelines: ["Use tree(action='navigate') for user-approved changes to the active branch."],
		parameters: Type.Object({
			action: stringEnum(["list", "search", "labels", "set_label", "navigate", "fork", "compact"] as const, { description: "Action to perform" }),
			entryId: Type.Optional(Type.String({ description: "Entry ID for navigate, fork, or set_label. Required for these actions; fork requires a user-message entry." })),
			label: Type.Optional(Type.String({ description: "Label for set_label. Omit to clear the entry's label." })),
			message: Type.Optional(Type.String({ description: "User message after navigate or fork (omit to leave idle)." })),
			summarize: Type.Optional(Type.Boolean({ description: "Summarize the abandoned branch for navigate (default: false)." })),
			customInstructions: Type.Optional(Type.String({ description: "Summarization instructions for navigate or compact." })),
			keyword: Type.Optional(Type.String({ description: "Case-insensitive keyword for search across the entire Session tree. Required for search." })),
			scope: Type.Optional(stringEnum(["branch", "tree"] as const, { description: "Scope for list (default: branch). branch shows current-branch entries; tree shows an overview of the current Session's whole tree." })),
			filter: Type.Optional(stringEnum(["default", "user-only", "no-tools", "labeled-only", "all"] as const, { description: "Entry filter for list with scope=branch (default: default). default hides settings entries; user-only shows user messages; no-tools hides settings entries and tool results; labeled-only shows labeled entries; all shows everything." })),
			types: Type.Optional(Type.Array(Type.String(), { description: "Entry types for list with scope=branch, such as message or compaction. Overrides filter." })),
			limit: Type.Optional(Type.Integer({ description: "Maximum results (default: 20 for list or labels, 10 for search; max: 200 for list or labels, 100 for search).", minimum: 1, maximum: 200 })),
			offset: Type.Optional(Type.Integer({ description: "Number of items to skip for list, search, or labels (default: 0). list with scope=branch starts at the newest entry; scope=tree paginates fork points after the current-branch summary.", minimum: 0 })),
		}),
		renderResult: (result, options, theme, context) => renderRouterResult(result, options, theme, context, (text, truncated) => {
			const details = result.details as { shown?: number; matches?: number } | undefined;
			if (context.args.action === "list" && context.args.scope === "tree") {
				if (!details?.shown || details.shown <= 5) return null;
				const lines = text.split("\n"), groups: string[][] = [], footers: string[] = [];
				for (const line of lines.slice(1)) {
					if (line.startsWith("[")) footers.push(line);
					else if (line.startsWith("├─ ") || line.startsWith("└─ ")) groups.push([line]);
					else groups.at(-1)?.push(line);
				}
				return { header: [lines[0]!, ""], items: groups.map((g) => g.join("\n")), max: 5, footers };
			}
			const shown = context.args.action === "search" ? details?.matches
				: (context.args.action === "labels" || (context.args.action === "list" && (context.args.scope ?? "branch") === "branch")) ? details?.shown : undefined;
			if (shown === undefined) return null;
			const { body, footer } = splitTruncationFooter(text, truncated);
			const bodyLines = body.split("\n");
			return {
				header: [bodyLines[0]!],
				items: footer !== null ? bodyLines.slice(1).filter(Boolean) : bodyLines.slice(1, shown + 1),
				max: 15,
				footers: footer !== null ? footer.split("\n") : bodyLines.slice(shown + 1).filter(Boolean),
			};
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			switch (params.action) {
				case "list": {
					const scope = params.scope ?? "branch";
					const { limit, offset } = pageBounds(params, 20, 200);
					if (scope === "tree") {
						if (params.filter !== undefined || params.types?.length) throw new Error('`filter` and `types` are only supported with scope="branch".');
						return renderTreeOverview(ctx.sessionManager.getTree(), ctx.sessionManager.getBranch(), (id) => ctx.sessionManager.getLabel(id), offset, limit)
							?? textResult("No entries in session.", { scope: "tree", total: 0, shown: 0, offset, limit, hasMore: false, totalSideBranches: 0 });
					}
					const mode = params.filter ?? "default";
					const allowed = params.types?.length ? new Set(params.types) : null;
					const entries = ctx.sessionManager.getBranch().filter((e) =>
						allowed ? allowed.has(e.type)
						: mode === "user-only" ? e.type === "message" && e.message?.role === "user"
						: mode === "no-tools" ? !SETTINGS_TYPES.has(e.type) && !(e.type === "message" && e.message?.role === "toolResult")
						: mode === "labeled-only" ? ctx.sessionManager.getLabel(e.id) !== undefined
						: mode === "all" || !SETTINGS_TYPES.has(e.type),
					);
					const total = entries.length;
					if (offset >= total) return textResult(`No entries found (total: ${total}, offset: ${offset}).`, { total, shown: 0 });
					const paged = paginatePage(
						[...entries].reverse(), offset, limit,
						(e) => { const l = ctx.sessionManager.getLabel(e.id); return l ? `${formatEntryPreview(e)}  @${l}` : formatEntryPreview(e); },
						(some) => [`branch entries newest-first (${some.length}/${total}, offset ${offset})`, ...some].join("\n"),
						(rem) => (rem === 1 ? "older entry" : "older entries"),
					);
					return textResult(paged.text, { total, shown: paged.shown, offset });
				}

				case "search": {
					if (!params.keyword) throw new Error("`keyword` is required for search.");
					const kw = params.keyword.toLowerCase();
					const { limit, offset } = pageBounds(params, 10, 100);
					const checkAbort = () => { if (signal?.aborted) throw new Error("Tree search cancelled."); };
					checkAbort();

					const branchIds = new Set(ctx.sessionManager.getBranch().map((e) => e.id));
					const matched: SessionEntry[] = [];
					for (let visited = 0, stack = [...(ctx.sessionManager.getTree() ?? [])]; stack.length; visited++) {
						if (visited % 100 === 0) await setImmediate();
						checkAbort();
						const node = stack.pop()!;
						if (getEntryText(node.entry).toLowerCase().includes(kw)) matched.push(node.entry);
						if (node.children) stack.push(...node.children);
					}
					matched.sort((a, b) => (Date.parse(b.timestamp || "") || 0) - (Date.parse(a.timestamp || "") || 0));

					const total = matched.length;
					if (offset >= total) {
						return textResult(
							total > 0 ? `No matches at offset ${offset} (total: ${total}).` : `No entries matching "${params.keyword}" in session.`,
							{ matches: 0, total, offset, limit },
						);
					}
					const paged = paginatePage(
						matched, offset, limit,
						(e) => { const p = formatEntryPreview(e); return branchIds.has(e.id) ? p : `${p}  [off-branch]`; },
						(some) => `matches for "${params.keyword}" (${some.length})\n${some.join("\n")}`,
					);
					return textResult(paged.text, { matches: paged.shown, total, offset, limit });
				}

				case "labels": {
					const { limit, offset } = pageBounds(params, 20, 200);
					const branchIds = new Set(ctx.sessionManager.getBranch().map((e) => e.id));
					const labeled = ctx.sessionManager.getEntries().flatMap((e) => {
						const label = ctx.sessionManager.getLabel(e.id);
						return label ? [{ id: e.id, label, preview: formatEntryPreview(e), onBranch: branchIds.has(e.id) }] : [];
					});
					if (!labeled.length) return textResult("No labeled entries in this session.", { labels: [] });
					const paged = paginatePage(
						labeled, offset, limit,
						(l) => `- "${l.label}" → ${l.preview}${l.onBranch ? "" : "  [off-branch]"}`,
						(s) => `labels (${s.length}/${labeled.length}, offset ${offset})\n${s.join("\n")}`, "more labels",
					);
					return textResult(paged.text, { labels: paged.items.map(({ id, label, onBranch }) => ({ id, label, onBranch })), total: labeled.length, shown: paged.shown, offset, limit });
				}

				case "set_label": {
					const target = requireEntry(ctx, params.entryId, "set_label");
					if (!params.label) { pi.setLabel(target.id, undefined); return textResult(`Label cleared on [${target.id.slice(0, 8)}].`, { entryId: target.id, cleared: true }); }
					const conflict = ctx.sessionManager.getEntries().find((e) => e.id !== target.id && ctx.sessionManager.getLabel(e.id) === params.label);
					if (conflict) throw new Error(`Label "${params.label}" already used by [${conflict.id}]. Choose a different label.`);
					pi.setLabel(target.id, params.label);
					return textResult(`Label "${params.label}" set on [${target.id.slice(0, 8)}].`, { entryId: target.id });
				}

				case "navigate": {
					const entry = requireEntry(ctx, params.entryId, "navigate");
					const movesToParent = (entry.type === "message" && entry.message.role === "user") || entry.type === "custom_message";
					if (entry.id === ctx.sessionManager.getLeafId() && !movesToParent) return textResult(`Already at entry: ${entry.id}`, { entryId: entry.id });
					return scheduleAction(ctx, {
						action: { kind: "nav", targetId: entry.id, summarize: params.summarize ?? false, customInstructions: params.customInstructions, message: params.message },
						successText: `Scheduled tree navigation to entry: ${entry.id}${params.message ? " (with follow-up message)" : ""}.`,
						details: { scheduled: "navigate", entryId: entry.id, messageScheduled: params.message !== undefined },
					});
				}

				case "fork": {
					const entry = requireEntry(ctx, params.entryId, "fork");
					if (entry.type !== "message" || entry.message?.role !== "user") {
						const kind = entry.type === "message" ? `message role "${entry.message?.role ?? "unknown"}"` : `type "${entry.type}"`;
						throw new Error(`Fork requires a user-message entry. Entry ${params.entryId} is ${kind}.`);
					}
					return scheduleAction(ctx, {
						action: { kind: "fork", id: entry.id, message: params.message },
						successText: `Scheduled fork from entry: ${entry.id}${params.message ? " (with follow-up message)" : ""}.`,
						details: { scheduled: "fork", entryId: entry.id, messageScheduled: params.message !== undefined },
					});
				}

				case "compact": {
					if (!installCompactionBoundary()) throw new Error("In-turn compaction is unavailable in this Pi version. Upgrade Pi or use built-in `/compact` outside the active run.");
					signal?.throwIfAborted();
					const owner = ctx.sessionManager;
					if (compaction.pending.has(owner) || compaction.inFlight.has(owner)) throw new Error("Compaction is already scheduled or running for this session. Wait for it to finish.");
					compaction.pending.set(owner, { customInstructions: params.customInstructions, signal });
					return textResult("Compaction scheduled before the next model request, after this tool batch completes.", { scheduled: "compact" });
				}
			}
		},
	});
}
