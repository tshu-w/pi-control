import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { clampLimit, formatEntryPreview, getEntryText, stringEnum } from "./utils.js";
import { scheduleAction } from "./command-actions.js";
import { registerCompaction, scheduleCompaction } from "./compaction.js";
import { buildGroupedOverview, renderGroupedOverview } from "./grouped.js";
import { formatExpandHint, renderCollapsed, renderToolCall } from "./render-call.js";
import { fitRecords, isOutputTruncated, splitTruncationFooter, styleToolOutput, withToolOutputContract } from "./tool-output.js";

const SETTINGS_TYPES = new Set(["label", "custom", "custom_message", "model_change", "thinking_level_change", "session_info"]);

export function registerTreeRouter(pi: ExtensionAPI) {
	registerCompaction(pi);
	pi.registerTool(withToolOutputContract({
		name: "tree",
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		label: "Tree",
		description: [
			"Browse and navigate the current Session tree, search entries, manage labels, fork a new Session before a user message, or compact model context.",
			"navigate and fork take effect after the current turn; compact takes effect after the current tool batch, before the next model request.",
		].join(" "),
		promptSnippet: "Browse and navigate the current Session tree",
		promptGuidelines: [
			"Use tree(action='navigate') for user-approved changes to the active branch.",
		],
		parameters: Type.Object({
			action: stringEnum(["list", "search", "labels", "set_label", "navigate", "fork", "compact"] as const, {
				description: "Action to perform",
			}),
			entryId: Type.Optional(Type.String({ description: "Entry ID for navigate, fork, or set_label. Required for these actions; fork requires a user-message entry." })),
			label: Type.Optional(Type.String({ description: "Label for set_label. Omit to clear the entry's label." })),
			message: Type.Optional(Type.String({ description: "User message after navigate or fork (omit to leave idle)." })),
			summarize: Type.Optional(Type.Boolean({ description: "Summarize the abandoned branch for navigate (default: false)." })),
			customInstructions: Type.Optional(Type.String({ description: "Summarization instructions for navigate or compact." })),
			keyword: Type.Optional(Type.String({ description: "Case-insensitive keyword for search across the entire Session tree. Required for search." })),
			scope: Type.Optional(stringEnum(["branch", "tree"] as const, { description: "Scope for list (default: branch). branch shows current-branch entries; tree shows an overview of the current Session's whole tree." })),
			filter: Type.Optional(stringEnum(["default", "user-only", "no-tools", "labeled-only", "all"] as const, {
				description: "Entry filter for list with scope=branch (default: default). default hides settings entries; user-only shows user messages; no-tools hides settings entries and tool results; labeled-only shows labeled entries; all shows everything.",
			})),
			types: Type.Optional(Type.Array(Type.String(), { description: "Entry types for list with scope=branch, such as message or compaction. Overrides filter." })),
			limit: Type.Optional(Type.Integer({ description: "Maximum results (default: 20 for list or labels, 10 for search; max: 200 for list or labels, 100 for search).", minimum: 1, maximum: 200 })),
			offset: Type.Optional(Type.Integer({ description: "Number of items to skip for list, search, or labels (default: 0). list with scope=branch starts at the newest entry; scope=tree paginates fork points after the current-branch summary.", minimum: 0 })),
		}),
		renderCall(args, theme, context) {
			return renderToolCall("tree", args, theme, !context.isPartial);
		},
		renderResult(result, { expanded }, theme, context) {
			const text = result.content.find((part) => part.type === "text")?.text ?? "";
			const details = result.details as { shown?: number; matches?: number } | undefined;
			const truncated = isOutputTruncated(result.details);
			if (context.isError) return new Text(theme.fg("error", text), 0, 0);
			if (expanded) return new Text(styleToolOutput(text, truncated, theme), 0, 0);
			if (context.args.action === "list" && context.args.scope === "tree") {
				if (details?.shown === undefined || details.shown <= 5) {
					return new Text(styleToolOutput(text, truncated, theme), 0, 0);
				}
				const lines = text.split("\n");
				const groups: string[][] = [];
				const footerLines: string[] = [];
				let currentGroup: string[] | undefined;
				for (const line of lines.slice(1)) {
					if (line.startsWith("[")) {
						footerLines.push(line);
					} else if (line.startsWith("├─ ") || line.startsWith("└─ ")) {
						if (currentGroup) groups.push(currentGroup);
						currentGroup = [line];
					} else if (currentGroup) {
						currentGroup.push(line);
					}
				}
				if (currentGroup) groups.push(currentGroup);
				if (groups.length <= 5) return new Text(styleToolOutput(text, truncated, theme), 0, 0);

				return renderCollapsed(groups.slice(5).flat().join("\n"), (hidden) => {
					const visible = [
						theme.fg("toolOutput", lines[0]!),
						"",
						...groups.slice(0, 5).flat().map((line) => theme.fg("toolOutput", line)),
						"",
						formatExpandHint(hidden, theme, context),
					];
					if (footerLines.length > 0) visible.push("", ...footerLines.map((line) => styleToolOutput(line, truncated, theme)));
					return new Text(visible.join("\n"), 0, 0);
				});
			}

			let shown: number | undefined;
			if (context.args.action === "list" && (context.args.scope ?? "branch") === "branch") {
				shown = details?.shown;
			} else if (context.args.action === "search") {
				shown = details?.matches;
			} else if (context.args.action === "labels") {
				shown = details?.shown;
			} else {
				return new Text(styleToolOutput(text, truncated, theme), 0, 0);
			}
			if (shown === undefined) return new Text(styleToolOutput(text, truncated, theme), 0, 0);

			const { body, footer } = splitTruncationFooter(text, truncated);
			const bodyLines = body.split("\n");
			const retainedLines = bodyLines.slice(1).filter(Boolean);
			const actualShown = footer !== null ? retainedLines.length : shown;
			if (actualShown <= 15) return new Text(styleToolOutput(text, truncated, theme), 0, 0);
			const itemLines = footer !== null ? retainedLines : bodyLines.slice(1, shown + 1);
			const footerLines = footer !== null ? footer.split("\n") : bodyLines.slice(shown + 1).filter(Boolean);
			return renderCollapsed(itemLines.slice(15).join("\n"), (hidden) => {
				const visible = [
					theme.fg("toolOutput", bodyLines[0]!),
					...itemLines.slice(0, 15).map((line) => theme.fg("toolOutput", line)),
					"",
					formatExpandHint(hidden, theme, context),
				];
				if (footerLines.length > 0) visible.push("", ...footerLines.map((line) => styleToolOutput(line, truncated, theme)));
				return new Text(visible.join("\n"), 0, 0);
			});
		},
		async execute(_id, params, signal, _onUpdate, ctx) {
			switch (params.action) {
				case "list": {
					const scope = params.scope ?? "branch";
					const limit = clampLimit(params.limit, 20, 200);
					const offset = Math.max(0, Math.trunc(params.offset ?? 0));

					if (scope === "tree") {
						if (params.filter !== undefined || (params.types && params.types.length > 0)) {
							throw new Error("`filter` and `types` are only supported with scope=\"branch\".");
						}

						const tree = ctx.sessionManager.getTree();
						const branchEntries = ctx.sessionManager.getBranch();
						const getLabel = (id: string) => ctx.sessionManager.getLabel(id);
						const overview = buildGroupedOverview(tree, branchEntries, getLabel, offset, limit);
						if (!overview) {
							return {
								content: [{ type: "text", text: "No entries in session." }],
								details: { scope: "tree", total: 0, shown: 0, offset, limit, hasMore: false, totalSideBranches: 0 },
							};
						}

						return {
							content: [{ type: "text", text: renderGroupedOverview(overview).join("\n") }],
							details: {
								scope: "tree",
								tipEntryId: overview.currentBranch.tipEntry.id,
								total: overview.totalForkPoints,
								shown: overview.shownForkPoints,
								offset: overview.offset,
								limit: overview.limit,
								hasMore: overview.hasMore,
								totalSideBranches: overview.totalSideBranches,
							},
						};
					}

					let entries = ctx.sessionManager.getBranch();

					if (params.types && params.types.length > 0) {
						const typeSet = new Set(params.types);
						entries = entries.filter((e) => typeSet.has(e.type));
					} else {
						const filterMode = params.filter ?? "default";
						entries = entries.filter((e) => {
							switch (filterMode) {
								case "user-only":
									return e.type === "message" && e.message?.role === "user";
								case "no-tools":
									return !SETTINGS_TYPES.has(e.type) && !(e.type === "message" && e.message?.role === "toolResult");
								case "labeled-only":
									return ctx.sessionManager.getLabel(e.id) !== undefined;
								case "all":
									return true;
								default:
									return !SETTINGS_TYPES.has(e.type);
							}
						});
					}

					const total = entries.length;
					const reversed = [...entries].reverse();
					const page = reversed.slice(offset, offset + limit);

					if (page.length === 0) {
						return {
							content: [{ type: "text", text: `No entries found (total: ${total}, offset: ${offset}).` }],
							details: { total, shown: 0 },
						};
					}

					const lines = page.map((e) => {
						const preview = formatEntryPreview(e);
						const label = ctx.sessionManager.getLabel(e.id);
						return label ? `${preview}  @${label}` : preview;
					});
					const render = (some: string[]) => [`branch entries newest-first (${some.length}/${total}, offset ${offset})`, ...some].join("\n");
					const shown = fitRecords(lines, render);
					const remaining = total - offset - shown;
					const continuation = remaining > 0
						? `\n\n[${remaining} older ${remaining === 1 ? "entry" : "entries"}. Use offset=${offset + shown} to continue.]`
						: "";
					const body = render(lines.slice(0, shown)) + continuation;

					return {
						content: [{ type: "text", text: body }],
						details: { total, shown, offset },
					};
				}

				case "search": {
					if (!params.keyword) {
						throw new Error("`keyword` is required for search.");
					}
					const kw = params.keyword.toLowerCase();
					const limit = Math.max(1, clampLimit(params.limit, 10, 100));
					const offset = clampLimit(params.offset, 0, Number.MAX_SAFE_INTEGER);
					if (signal?.aborted) throw new Error("Tree search cancelled.");

					const tree = ctx.sessionManager.getTree();
					const branchIds = new Set(ctx.sessionManager.getBranch().map((e) => e.id));
					const allEntries: SessionEntry[] = [];
					const walkStack: SessionTreeNode[] = [...(tree ?? [])];
					while (walkStack.length > 0) {
						if (allEntries.length % 100 === 0) await setImmediate();
						if (signal?.aborted) throw new Error("Tree search cancelled.");
						const node = walkStack.pop()!;
						allEntries.push(node.entry);
						if (node.children) {
							for (const child of node.children) walkStack.push(child);
						}
					}

					allEntries.sort((a, b) => {
						const ta = Date.parse(a.timestamp || "") || 0;
						const tb = Date.parse(b.timestamp || "") || 0;
						return tb - ta;
					});

					const matches: Array<{ preview: string; onBranch: boolean }> = [];
					for (const [index, entry] of allEntries.entries()) {
						if (index % 100 === 0) await setImmediate();
						if (signal?.aborted) throw new Error("Tree search cancelled.");
						const text = getEntryText(entry);
						if (text && text.toLowerCase().includes(kw)) {
							matches.push({
								preview: formatEntryPreview(entry),
								onBranch: branchIds.has(entry.id),
							});
						}
					}

					const total = matches.length;
					const page = matches.slice(offset, offset + limit);
					if (page.length === 0) {
						return {
							content: [{ type: "text", text: total > 0
								? `No matches at offset ${offset} (total: ${total}).`
								: `No entries matching "${params.keyword}" in session.` }],
							details: { matches: 0, total, offset, limit },
						};
					}

					const lines = page.map(m => m.onBranch ? m.preview : `${m.preview}  [off-branch]`);
					const render = (some: string[]) => `matches for "${params.keyword}" (${some.length})\n${some.join("\n")}`;
					const shown = fitRecords(lines, render);
					const remaining = total - offset - shown;
					const continuation = remaining > 0
						? `\n\n[${remaining} more results. Use offset=${offset + shown} to continue.]`
						: "";
					return {
						content: [{ type: "text", text: `${render(lines.slice(0, shown))}${continuation}` }],
						details: { matches: shown, total, offset, limit },
					};
				}

				case "labels": {
					const limit = clampLimit(params.limit, 20, 200);
					const offset = Math.max(0, Math.trunc(params.offset ?? 0));
					const entries = ctx.sessionManager.getEntries();
					const branchIds = new Set(ctx.sessionManager.getBranch().map((e) => e.id));
					const labeled: Array<{ id: string; label: string; preview: string; onBranch: boolean }> = [];

					for (const entry of entries) {
						const label = ctx.sessionManager.getLabel(entry.id);
						if (label) {
							labeled.push({ id: entry.id, label, preview: formatEntryPreview(entry), onBranch: branchIds.has(entry.id) });
						}
					}

					if (labeled.length === 0) {
						return {
							content: [{ type: "text", text: "No labeled entries in this session." }],
							details: { labels: [] },
						};
					}

					const page = labeled.slice(offset, offset + limit);
					const lines = page.map(l =>
						`- "${l.label}" → ${l.preview}${l.onBranch ? "" : "  [off-branch]"}`
					);
					const render = (some: string[]) => `labels (${some.length}/${labeled.length}, offset ${offset})\n${some.join("\n")}`;
					const shown = fitRecords(lines, render);
					const remaining = labeled.length - offset - shown;
					const continuation = remaining > 0
						? `\n\n[${remaining} more labels. Use offset=${offset + shown} to continue.]`
						: "";
					return {
						content: [{ type: "text", text: `${render(lines.slice(0, shown))}${continuation}` }],
						details: {
							labels: page.slice(0, shown).map(({ id, label, onBranch }) => ({ id, label, onBranch })),
							total: labeled.length,
							shown,
							offset,
							limit,
						},
					};
				}

				case "set_label": {
					if (!params.entryId) {
						throw new Error("`entryId` is required for set_label.");
					}
					const target = ctx.sessionManager.getEntry(params.entryId);
					if (!target) {
						throw new Error(`Entry not found: ${params.entryId}`);
					}

					if (!params.label) {
						pi.setLabel(params.entryId, undefined);
						return {
							content: [{ type: "text", text: `Label cleared on [${params.entryId.slice(0, 8)}].` }],
							details: { entryId: params.entryId, cleared: true },
						};
					}

					const allEntries = ctx.sessionManager.getEntries();
					for (const e of allEntries) {
						const eid = e.id;
						if (eid === params.entryId) continue;
						if (ctx.sessionManager.getLabel(eid) === params.label) {
							throw new Error(`Label "${params.label}" already used by [${eid}]. Choose a different label.`);
						}
					}

					pi.setLabel(params.entryId, params.label);
					return {
						content: [{ type: "text", text: `Label "${params.label}" set on [${params.entryId.slice(0, 8)}].` }],
						details: { entryId: params.entryId },
					};
				}

				case "navigate": {
					if (!params.entryId) {
						throw new Error("`entryId` is required for navigate.");
					}
					const navEntry = ctx.sessionManager.getEntry(params.entryId);
					if (!navEntry) {
						throw new Error(`Entry not found: ${params.entryId}`);
					}
					const movesToParent = (navEntry.type === "message" && navEntry.message.role === "user") || navEntry.type === "custom_message";
					if (navEntry.id === ctx.sessionManager.getLeafId() && !movesToParent) {
						return { content: [{ type: "text", text: `Already at entry: ${navEntry.id}` }], details: { entryId: navEntry.id } };
					}
					return scheduleAction(ctx, {
						action: {
							kind: "nav",
							targetId: navEntry.id,
							summarize: params.summarize ?? false,
							customInstructions: params.customInstructions,
							message: params.message,
						},
						successText: `Scheduled tree navigation to entry: ${navEntry.id}${params.message ? " (with follow-up message)" : ""}.`,
						details: { scheduled: "navigate", entryId: navEntry.id, messageScheduled: params.message !== undefined },
					});
				}

				case "fork": {
					if (!params.entryId) {
						throw new Error("`entryId` is required for fork.");
					}
					const target = ctx.sessionManager.getEntry(params.entryId);
					if (!target) {
						throw new Error(`Entry not found: ${params.entryId}`);
					}
					if (target.type !== "message" || target.message?.role !== "user") {
						const actualKind = target.type === "message"
							? `message role "${target.message?.role ?? "unknown"}"`
							: `type "${target.type}"`;
						throw new Error(`Fork requires a user-message entry. Entry ${params.entryId} is ${actualKind}.`);
					}
					return scheduleAction(ctx, {
						action: { kind: "fork", id: target.id, message: params.message },
						successText: `Scheduled fork from entry: ${target.id}${params.message ? " (with follow-up message)" : ""}.`,
						details: { scheduled: "fork", entryId: target.id, messageScheduled: params.message !== undefined },
					});
				}

				case "compact": {
					scheduleCompaction(ctx, {
						customInstructions: params.customInstructions,
						signal,
					});
					return {
						content: [{ type: "text", text: "Compaction scheduled before the next model request, after this tool batch completes." }],
						details: { scheduled: "compact" },
					};
				}
			}
		},
	}));
}
