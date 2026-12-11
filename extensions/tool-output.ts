import {
	DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, keyText, truncateHead,
	type AgentToolResult, type ExtensionAPI, type Theme, type ToolDefinition, type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TSchema } from "typebox";

const NOTICE_RE = /^\[(?:Showing |Line )/;
const CONTINUATION_RE = /\[\d{1,16} (?:more (?:results|labels|fork points)|older (?:entry|entries))\. Use offset=\d{1,16} to continue\.\]$/;

export const textResult = <T extends Record<string, unknown>>(text: string, details: T, extra?: Record<string, unknown>) =>
	({ content: [{ type: "text" as const, text }], details, ...extra });

export function splitTruncationFooter(text: string, truncated: boolean): { body: string; footer: string | null } {
	if (!truncated) return { body: text, footer: null };
	const sep = Math.max(text.lastIndexOf("\n\n[Showing "), text.lastIndexOf("\n\n[Line "));
	if (sep >= 0) return { body: text.slice(0, sep), footer: text.slice(sep + 2) };
	return NOTICE_RE.test(text) ? { body: "", footer: text } : { body: text, footer: null };
}

export function styleToolOutput(text: string, truncated: boolean, theme: Theme): string {
	const { footer } = splitTruncationFooter(text, truncated);
	if (footer === null) return theme.fg("toolOutput", text);
	const start = text.length - footer.length;
	const end = text.indexOf("\n", start);
	const cut = end >= 0 ? end : text.length;
	return theme.fg("toolOutput", text.slice(0, start)) + theme.fg("warning", text.slice(start, cut)) + theme.fg("toolOutput", text.slice(cut));
}

export interface CollapseSpec { header?: string[]; items: string[]; max: number; footers: string[]; sep?: "\n" | "\n\n" }

export function collapseList(text: string, prefix: string, max: number, withHeader = false): CollapseSpec {
	const lines = text.split("\n"), items = lines.filter((l) => l.startsWith(prefix));
	const footers = items.length ? lines.slice(lines.lastIndexOf(items.at(-1)!) + 1).filter(Boolean) : [];
	return { header: withHeader ? [lines[0]!] : undefined, items, max, footers };
}

export function collapseBody(text: string, truncated: boolean, max: number, header?: string[]): CollapseSpec {
	const { body, footer } = splitTruncationFooter(text, truncated), items = body.split("\n");
	while (items.at(-1) === "") items.pop();
	return { header, items, max, footers: footer !== null ? [footer] : [] };
}

export function renderRouterResult(
	result: AgentToolResult<unknown>,
	options: { expanded: boolean; isPartial?: boolean },
	theme: Theme,
	context: { isError: boolean; keyText?: typeof keyText },
	collapse?: (text: string, truncated: boolean) => CollapseSpec | null,
): Component {
	const text = result.content.find((p) => p.type === "text")?.text ?? "";
	const truncated = (result.details as { truncation?: { truncated?: boolean } } | undefined)?.truncation?.truncated === true;
	if (context.isError) return new Text(theme.fg("error", text), 0, 0);
	const spec = !options.expanded && !options.isPartial ? collapse?.(text, truncated) : null;
	if (!spec || spec.items.length <= spec.max) return new Text(styleToolOutput(text, truncated, theme), 0, 0);

	const sep = spec.sep ?? "\n";
	const hidden = new Text(spec.items.slice(spec.max).join(sep), 0, 0);
	return {
		render(width) {
			const hint = theme.fg("muted", `... (${hidden.render(width).length} more lines, ${(context.keyText ?? keyText)("app.tools.expand")} to expand)`);
			const footers = spec.footers.map((f) => styleToolOutput(f, truncated, theme));
			const head = (spec.header ?? []).map((s) => (s ? theme.fg("toolOutput", s) : ""));
			const shown = spec.items.slice(0, spec.max).map((s) => theme.fg("toolOutput", s));
			const parts = sep === "\n\n" ? [...head, ...shown, hint, ...footers] : [...head, ...shown, "", hint, ...(footers.length ? ["", ...footers] : [])];
			return new Text(parts.join(sep), 0, 0).render(width);
		},
		invalidate: () => hidden.invalidate(),
	};
}

export const pageBounds = (p: { limit?: number; offset?: number }, def: number, max: number) => ({
	limit: typeof p.limit === "number" && Number.isFinite(p.limit) ? Math.max(1, Math.min(Math.trunc(p.limit), max)) : def,
	offset: typeof p.offset === "number" && Number.isFinite(p.offset) ? Math.max(0, Math.min(Math.trunc(p.offset), Number.MAX_SAFE_INTEGER)) : 0,
});

export function paginatePage<T>(
	items: T[], offset: number, limit: number, format: (item: T) => string, render: (lines: string[]) => string,
	moreLabel: string | ((remaining: number) => string) = "more results",
): { text: string; items: T[]; shown: number } {
	const page = items.slice(offset, offset + limit);
	const lines = page.map(format);
	let shown = lines.length;
	while (shown > 1 && truncateHead(render(lines.slice(0, shown)), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES }).truncated) shown--;
	const remaining = items.length - offset - shown;
	const label = typeof moreLabel === "function" ? moreLabel(remaining) : moreLabel;
	const suffix = remaining > 0 ? `\n\n[${remaining} ${label}. Use offset=${offset + shown} to continue.]` : "";
	return { text: render(lines.slice(0, shown)) + suffix, items: page.slice(0, shown), shown };
}

async function boundText(value: string, tempPrefix: string): Promise<{ text: string; truncation?: TruncationResult; fullOutputPath?: string }> {
	const full = truncateHead(value, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!full.truncated) return { text: value };
	const fullOutputPath = join(await mkdtemp(join(tmpdir(), `${tempPrefix}-`)), "output.txt");
	await writeFile(fullOutputPath, value, "utf8");
	const summary = full.firstLineExceedsLimit
		? `Line 1 is ${formatSize(Buffer.byteLength(value.split("\n")[0]!, "utf8"))}, exceeds ${formatSize(full.maxBytes)} limit.`
		: `Showing lines 1-${full.outputLines} of ${full.totalLines}${full.truncatedBy === "bytes" ? ` (${formatSize(full.maxBytes)} limit)` : ""}.`;
	const cont = value.match(CONTINUATION_RE);
	const nextPage = cont && cont.index! + cont[0].length > full.content.length ? `\n\n${cont[0]}` : "";
	return { text: `${full.content}\n\n[${summary} Full output: ${fullOutputPath}]${nextPage}`, truncation: full, fullOutputPath };
}

export function withToolOutputContract<TParams extends TSchema, TDetails, TState>(
	definition: ToolDefinition<TParams, TDetails, TState>,
	options: { tempPrefix?: string } = {},
): ToolDefinition<TParams, TDetails, TState> {
	const execute = definition.execute.bind(definition);
	const tempPrefix = options.tempPrefix ?? `pi-control-${definition.name}`;
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			let result: AgentToolResult<TDetails>;
			try { result = await execute(id, params, signal, onUpdate, ctx); } catch (error) {
				const bounded = await boundText(error instanceof Error ? error.message : String(error), tempPrefix);
				throw new Error(bounded.text, { cause: error });
			}
			const text = result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
			const bounded = await boundText(text, tempPrefix);
			if (!bounded.truncation) return result;
			const details = result.details && typeof result.details === "object" ? (result.details as Record<string, unknown>) : {};
			return {
				...result,
				content: [{ type: "text", text: bounded.text }, ...result.content.filter((p) => p.type !== "text")],
				details: { ...details, truncation: bounded.truncation, fullOutputPath: bounded.fullOutputPath } as TDetails,
			};
		},
	};
}

export function registerRouter<TParams extends TSchema, TDetails, TState>(
	pi: ExtensionAPI,
	definition: Omit<ToolDefinition<TParams, TDetails, TState>, "constrainedSampling" | "renderCall">,
	tempPrefix?: string,
) {
	pi.registerTool(withToolOutputContract({
		...definition,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderCall(args, theme, context) {
			const list = Object.entries((args ?? {}) as Record<string, unknown>)
				.filter(([, v]) => v !== undefined)
				.map(([k, v]) => `${k}=${JSON.stringify(v) ?? String(v)}`)
				.join(", ");
			return new Text(theme.fg("toolTitle", theme.bold(definition.name)) + theme.fg("text", `(${list})`) + (!context.isPartial ? "\n" : ""), 0, 0);
		},
	}, { tempPrefix }));
}
