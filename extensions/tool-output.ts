import type { AgentToolResult, Theme, ToolDefinition, TruncationResult } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "@earendil-works/pi-coding-agent";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TSchema } from "typebox";

export function isOutputTruncated(details: unknown): boolean {
	if (!details || typeof details !== "object") return false;
	const value = details as { truncation?: { truncated?: boolean } };
	return value.truncation?.truncated === true;
}

const TRUNCATION_NOTICE_RE = /^\[(?:Showing |Line )/;

export function isTruncationNotice(text: string): boolean {
	return TRUNCATION_NOTICE_RE.test(text);
}

export function splitTruncationFooter(text: string, truncated: boolean): { body: string; footer: string | null } {
	if (!truncated) return { body: text, footer: null };
	const separated = Math.max(text.lastIndexOf("\n\n[Showing "), text.lastIndexOf("\n\n[Line "));
	if (separated >= 0) return { body: text.slice(0, separated), footer: text.slice(separated + 2) };
	if (TRUNCATION_NOTICE_RE.test(text)) return { body: "", footer: text };
	return { body: text, footer: null };
}

export function styleToolOutput(text: string, truncated: boolean, theme: Theme): string {
	const { footer } = splitTruncationFooter(text, truncated);
	if (footer === null) return theme.fg("toolOutput", text);
	const noticeStart = text.length - footer.length;
	const nextLine = text.indexOf("\n", noticeStart);
	const noticeEnd = nextLine >= 0 ? nextLine : text.length;
	return theme.fg("toolOutput", text.slice(0, noticeStart))
		+ theme.fg("warning", text.slice(noticeStart, noticeEnd))
		+ theme.fg("toolOutput", text.slice(noticeEnd));
}

/**
 * How many of `records`, from the first, fit Pi's output limits as `render` shows them, at least one, so that the next
 * page starts after the last one shown and none is cut in the middle (pi-domo's `fitRecords`). One past the limits by
 * itself is still one, which the output contract cuts.
 */
export function fitRecords(records: string[], render: (shown: string[]) => string): number {
	let shown = records.length;
	while (shown > 1 && truncateHead(render(records.slice(0, shown)), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES }).truncated) shown--;
	return shown;
}

interface OutputContractOptions {
	tempPrefix?: string;
}

async function boundText(value: string, tempPrefix: string): Promise<{
	text: string;
	truncation?: TruncationResult;
	fullOutputPath?: string;
}> {
	const full = truncateHead(value, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	if (!full.truncated) return { text: value };

	const directory = await mkdtemp(join(tmpdir(), `${tempPrefix}-`));
	const fullOutputPath = join(directory, "output.txt");
	await writeFile(fullOutputPath, value, "utf8");

	const summary = full.firstLineExceedsLimit
		? `Line 1 is ${formatSize(Buffer.byteLength(value.split("\n")[0]!, "utf8"))}, exceeds ${formatSize(full.maxBytes)} limit.`
		: `Showing lines 1-${full.outputLines} of ${full.totalLines}${full.truncatedBy === "bytes" ? ` (${formatSize(full.maxBytes)} limit)` : ""}.`;
	const notice = `\n\n[${summary} Full output: ${fullOutputPath}]`;
	const continuation = value.match(/\[\d{1,16} (?:more (?:results|labels|fork points)|older (?:entry|entries))\. Use offset=\d{1,16} to continue\.\]$/);
	const nextPage = continuation && continuation.index! + continuation[0].length > full.content.length
		? `\n\n${continuation[0]}`
		: "";

	return {
		text: full.content + notice + nextPage,
		truncation: full,
		fullOutputPath,
	};
}

async function boundResult<TDetails>(
	result: AgentToolResult<TDetails>,
	tempPrefix: string,
): Promise<AgentToolResult<TDetails>> {
	const text = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	const bounded = await boundText(text, tempPrefix);
	if (!bounded.truncation) return result;

	const nonText = result.content.filter((part) => part.type !== "text");
	const details = result.details && typeof result.details === "object"
		? result.details as Record<string, unknown>
		: {};
	return {
		...result,
		content: [{ type: "text", text: bounded.text }, ...nonText],
		details: {
			...details,
			truncation: bounded.truncation,
			fullOutputPath: bounded.fullOutputPath,
		} as TDetails,
	};
}

export function withToolOutputContract<TParams extends TSchema, TDetails, TState>(
	definition: ToolDefinition<TParams, TDetails, TState>,
	options: OutputContractOptions = {},
): ToolDefinition<TParams, TDetails, TState> {
	const execute = definition.execute.bind(definition);
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			const tempPrefix = options.tempPrefix ?? `pi-control-${definition.name}`;
			let result: AgentToolResult<TDetails>;
			try {
				result = await execute(id, params, signal, onUpdate, ctx);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const bounded = await boundText(message, tempPrefix);
				throw new Error(bounded.text, { cause: error });
			}
			return boundResult(result, tempPrefix);
		},
	};
}
