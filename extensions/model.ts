import type { Api, Model, SimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { scheduleDeferred } from "./command-actions.js";
import { collapseBody, collapseList, pageBounds, paginatePage, registerRouter, renderRouterResult, textResult } from "./tool-output.js";
import { stringEnum } from "./utils.js";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

async function resolveModel(ctx: ExtensionContext, model: string, notFoundMsg: string): Promise<Model<Api>> {
	const available = await ctx.modelRegistry.getAvailable();
	const providers = new Map(available.map((m) => [m.provider.toLowerCase(), m.provider]));
	const slash = model.indexOf("/");
	if (slash !== -1) {
		const prefix = model.slice(0, slash);
		const provider = providers.get(prefix.toLowerCase());
		const found = ctx.modelRegistry.find(provider ?? prefix, model.slice(slash + 1));
		if (found) return found;
		if (provider) throw new Error(notFoundMsg);
	}
	const match = (list: Model<Api>[], scopeLabel: string) => {
		const hits = list.filter((m) => m.id === model || `${m.provider}/${m.id}` === model);
		if (hits.length === 1) return hits[0]!;
		if (hits.length > 1) throw new Error(`Ambiguous model "${model}"${scopeLabel}. Candidates: ${hits.map((m) => `${m.provider}/${m.id}`).join(", ")}. Use provider/modelId.`);
		return null;
	};
	const resolved = (ctx.scopedModels.length > 0 ? match(ctx.scopedModels.map((e) => e.model), " in scoped models") : null) ?? match(available, "");
	if (!resolved) throw new Error(notFoundMsg);
	return resolved;
}

export function registerModelsRouter(pi: ExtensionAPI) {
	const pendingUsage = new Map<string, Usage>();
	pi.on("tool_result", (event) => {
		if (event.toolName !== "models") return;
		const usage = pendingUsage.get(event.toolCallId);
		if (usage === undefined) return;
		pendingUsage.delete(event.toolCallId);
		if (event.usage === undefined) return { usage };
	});

	registerRouter(pi, {
		name: "models",
		label: "Models",
		description: "List available models, switch the active model, or consult another model. switch takes effect after the current turn. consult returns a one-shot response without tools or a change to the active model.",
		promptSnippet: "List, switch, or consult models",
		promptGuidelines: ["Prefer scoped models; use scope='all' only when the user asks or scoped results are insufficient.", "Use models(action='switch') only when asked to."],
		parameters: Type.Object({
			action: stringEnum(["list", "switch", "consult"] as const, { description: "Action to perform" }),
			model: Type.Optional(Type.String({ description: "Model for switch or consult as provider/modelId (required for both)." })),
			thinkingLevel: Type.Optional(stringEnum(THINKING_LEVELS, { description: "Thinking level for switch or consult." })),
			message: Type.Optional(Type.String({ description: "User message to start the next turn after switch." })),
			prompt: Type.Optional(Type.String({ description: "Prompt for consult. Required for consult." })),
			scope: Type.Optional(stringEnum(["scoped", "all"] as const, { description: "Model scope for list (default: scoped). scoped uses configured models, or all available models if none are configured; all lists every available model." })),
			filter: Type.Optional(Type.String({ description: "Case-insensitive substring filter on provider, model ID, or model name for list." })),
			limit: Type.Optional(Type.Integer({ description: "Maximum results for list (default: 20, max: 200).", minimum: 1, maximum: 200, default: 20 })),
			offset: Type.Optional(Type.Integer({ description: "Number of filtered results to skip for list (default: 0).", minimum: 0, default: 0 })),
		}),
		renderResult: (result, options, theme, context) => renderRouterResult(result, options, theme, context, (text, truncated) => {
			if (context.args.action === "list") return collapseList(text, "- ", 20, true);
			if (context.args.action === "consult") {
				const sep = text.indexOf("\n\n");
				return sep < 0 ? null : collapseBody(text.slice(sep + 2), truncated, 15, [text.slice(0, sep), ""]);
			}
			return null;
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			switch (params.action) {
				case "list": {
					const scope = params.scope ?? "scoped";
					const available = await ctx.modelRegistry.getAvailable();
					const candidates = scope === "scoped" && ctx.scopedModels.length > 0 ? ctx.scopedModels.map((e) => e.model) : available;
					const filter = params.filter?.toLowerCase();
					const filtered = filter
						? candidates.filter((m) => `${m.provider}/${m.id}`.toLowerCase().includes(filter) || (m.name ?? "").toLowerCase().includes(filter))
						: candidates;
					const { limit, offset } = pageBounds(params, 20, 200);
					const total = filtered.length;
					const header = scope === "scoped" && ctx.scopedModels.length > 0
						? `scoped models (${ctx.scopedModels.length} configured)`
						: scope === "scoped" ? "no scoped models configured, using all available models:" : "all available models:";
					if (offset >= total) {
						return textResult(
							total > 0 ? `${header}\nNo models at offset ${offset} (total: ${total}).` : `${header}\nNo models found${filter ? ` matching "${params.filter}"` : ""}. Check API keys.`,
							{ scope, total, offset, limit, models: [] },
						);
					}
					const paged = paginatePage(filtered, offset, limit, (m) => `- ${m.provider}/${m.id} context=${m.contextWindow} reasoning=${m.reasoning ?? false}`, (s) => `${header}\n${s.join("\n")}`);
					return textResult(paged.text, { scope, total, offset, limit, models: paged.items.map((m) => ({ provider: m.provider, id: m.id })) });
				}

				case "switch": {
					if (!params.model) throw new Error("`model` is required for switch.");
					const model = await resolveModel(ctx, params.model, `Model not found: ${params.model}. Use models(action='list') to find valid models.`);
					if (!(await ctx.modelRegistry.getApiKeyAndHeaders(model)).ok) throw new Error(`No API key for ${model.provider}/${model.id}.`);
					const scheduled = scheduleDeferred(ctx, `model switch to ${model.provider}/${model.id}`, async () => {
						if (!(await pi.setModel(model))) throw new Error(`No API key for ${model.provider}/${model.id}.`);
						if (params.thinkingLevel) pi.setThinkingLevel(params.thinkingLevel);
						if (params.message) pi.sendUserMessage(params.message, { deliverAs: "followUp" });
					});
					if (!scheduled.ok) throw new Error(`Cannot schedule the model switch: ${scheduled.reason}. Try again after it takes effect.`);
					return textResult(
						`Scheduled model switch to ${model.provider}/${model.id}${params.message ? " (with follow-up message)" : ""}.`,
						{ provider: model.provider, modelId: model.id, thinkingLevel: params.thinkingLevel, scheduled: true, messageScheduled: params.message !== undefined },
						{ terminate: true },
					);
				}

				case "consult": {
					if (!params.model || !params.prompt) throw new Error("`model` and `prompt` are required for consult.");
					const model = await resolveModel(ctx, params.model, `Model not found: ${params.model}`);
					const reasoning = model.reasoning && params.thinkingLevel && params.thinkingLevel !== "off" ? params.thinkingLevel : undefined;
					const opts: SimpleStreamOptions = reasoning ? { signal, reasoning } : { signal };
					const thinking = reasoning ? ` (thinking: ${reasoning})` : "";
					onUpdate?.(textResult(`Consulting ${model.provider}/${model.id}${thinking}...`, {}));
					const response = await ctx.modelRegistry.streamSimple(
						model, { messages: [{ role: "user", content: [{ type: "text", text: params.prompt }], timestamp: Date.now() }] }, opts,
					).result();

					pendingUsage.set(toolCallId, response.usage);
					if (response.stopReason === "aborted") throw new Error("Consultation cancelled.");
					if (response.stopReason === "error") throw new Error(response.errorMessage ?? "Consultation failed.");

					const text = response.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("\n");
					const usage = response.usage;
					const stats = [usage ? `↑${usage.input} ↓${usage.output}` : "", usage?.cost?.total ? `$${usage.cost.total.toFixed(4)}` : ""].filter(Boolean).join(" ");
					return textResult(
						`response from ${model.provider}/${model.id}${thinking} ${stats}\n\n${text}`,
						{ provider: model.provider, modelId: model.id, thinkingLevel: reasoning }, { usage },
					);
				}
			}
		},
	}, "pi-control-consult");
}
