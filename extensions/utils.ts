import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const PI_CONTROL_TOOLS = new Set(["sessions", "tree", "models", "commands"]);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const parseJson = (line: string): Record<string, unknown> | null => {
	try { const p: unknown = JSON.parse(line); return isRecord(p) ? p : null; } catch { return null; }
};

export const stringEnum = <const T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }) =>
	Type.Unsafe<T[number]>(StringEnum(values, options));

export const clampLimit = (value: unknown, fallback: number, maximum: number): number =>
	typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(Math.trunc(value), maximum)) : fallback;

export function extractText(content: unknown, firstOnly = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const p of content) {
		if (isRecord(p) && p.type === "text" && typeof p.text === "string") {
			if (firstOnly) return p.text;
			parts.push(p.text);
		}
	}
	return parts.join(" ");
}

function readScopedFile(file: string, cwd: string): string | undefined {
	const fd = fs.openSync(file, "r");
	try {
		const buf = Buffer.alloc(4096);
		const nl = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).indexOf(0x0a);
		if (nl !== -1) {
			const h = parseJson(buf.toString("utf-8", 0, nl));
			if (h?.type === "session" && typeof h.cwd === "string" && h.cwd !== cwd) return;
		}
		return fs.readFileSync(fd, "utf-8");
	} finally { fs.closeSync(fd); }
}

function listSessionFiles(): string[] {
	const root = path.join(getAgentDir(), "sessions");
	if (!fs.existsSync(root)) return [];
	const all: Array<{ file: string; mtime: number }> = [];
	for (const sub of fs.readdirSync(root)) {
		const dir = path.join(root, sub);
		try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
		for (const name of fs.readdirSync(dir)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = path.join(dir, name);
			try { all.push({ file, mtime: fs.statSync(file).mtimeMs }); } catch {}
		}
	}
	return all.sort((a, b) => b.mtime - a.mtime).map((x) => x.file);
}

export interface SessionScanResult {
	file: string; sessionId: string; timestamp: string;
	name?: string; firstMessage?: string; matchSnippets?: string[]; cwd?: string;
}

export async function scanSessions(
	keyword?: string, limit = 10, signal?: AbortSignal, options?: { scope?: "cwd" | "all"; cwd?: string },
): Promise<SessionScanResult[]> {
	const checkAbort = () => { if (signal?.aborted) throw new Error("Session search cancelled."); };
	const filterCwd = (options?.scope ?? "all") === "cwd" ? options?.cwd : undefined;
	const lowerKw = keyword?.toLowerCase();
	const results: SessionScanResult[] = [];

	checkAbort();
	for (const file of listSessionFiles()) {
		if (results.length >= limit) break;
		await setImmediate();
		checkAbort();

		let raw: string | undefined;
		try { raw = filterCwd ? readScopedFile(file, filterCwd) : fs.readFileSync(file, "utf-8"); } catch { continue; }
		if (raw === undefined || (lowerKw && !raw.toLowerCase().includes(lowerKw))) continue;

		const lines = raw.split("\n");
		let header: { id?: string; timestamp?: string; cwd?: string } | null = null;
		let firstMessage: string | undefined;
		let skip = false;
		for (let i = 0, seen = 0; i < lines.length && seen < 50 && !(header && firstMessage); i++) {
			checkAbort();
			if (!lines[i]!.trim()) continue;
			seen++;
			const entry = parseJson(lines[i]!);
			if (!entry) continue;
			if (entry.type === "session") {
				header = { id: str(entry.id), timestamp: str(entry.timestamp), cwd: str(entry.cwd) };
				if (filterCwd && header.cwd !== filterCwd) { skip = true; break; }
			} else if (!firstMessage && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
				firstMessage = extractText(entry.message.content, true).slice(0, 300) || undefined;
			}
		}
		if (skip) continue;

		let name: string | undefined;
		for (let i = lines.length - 1; i >= 0; i--) {
			checkAbort();
			const entry = lines[i]!.includes("session_info") ? parseJson(lines[i]!) : null;
			if (entry?.type === "session_info") { name = str(entry.name)?.trim() || undefined; break; }
		}

		let matchSnippets: string[] | undefined;
		if (lowerKw) {
			matchSnippets = [];
			for (const line of lines) {
				checkAbort();
				if (matchSnippets.length >= 3) break;
				if (!line.toLowerCase().includes(lowerKw)) continue;
				const entry = parseJson(line);
				const text = entry ? getEntryText(entry) : "";
				const idx = text ? text.toLowerCase().indexOf(lowerKw) : -1;
				if (idx < 0) continue;
				const role = (entry!.type === "message" && isRecord(entry!.message) && str(entry!.message.role)) || str(entry!.type) || "entry";
				const start = Math.max(0, idx - 40), end = Math.min(text.length, idx + lowerKw.length + 60);
				matchSnippets.push(`[${role}] ${start > 0 ? "..." : ""}${text.slice(start, end).replace(/\n/g, " ")}${end < text.length ? "..." : ""}`);
			}
			if (!matchSnippets.length) {
				if (![name, header?.cwd, firstMessage].some((v) => v?.toLowerCase().includes(lowerKw))) continue;
				matchSnippets = undefined;
			}
		}

		results.push({ file, sessionId: header?.id ?? path.basename(file, ".jsonl"), timestamp: header?.timestamp ?? "", name, firstMessage, matchSnippets, cwd: header?.cwd });
	}
	return results;
}

export function getEntryText(entry: SessionEntry | Record<string, unknown>): string {
	if (entry.type === "message") {
		const msg = "message" in entry && isRecord(entry.message) ? entry.message : null;
		if (!msg || msg.role === "system" || (msg.role === "toolResult" && typeof msg.toolName === "string" && PI_CONTROL_TOOLS.has(msg.toolName))) return "";
		return extractText(msg.content);
	}
	if (entry.type === "compaction" || entry.type === "branch_summary") return "summary" in entry && typeof entry.summary === "string" ? entry.summary : "";
	return entry.type === "custom_message" && "content" in entry ? extractText(entry.content) : "";
}

export function formatEntryPreview(entry: SessionEntry): string {
	const prefix = `[${entry.id}] ${typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 19) : ""}`;
	switch (entry.type) {
		case "message": {
			const msg = entry.message;
			if (!msg) return `${prefix} message: (empty)`;
			let preview = msg.role as string;
			if (msg.role === "user" || msg.role === "assistant") {
				const c = msg.content;
				const part = Array.isArray(c) ? c.find((p) => p.type === "text" || p.type === "toolCall") : undefined;
				preview = typeof c === "string" ? c.slice(0, 120) : part?.type === "text" ? part.text.slice(0, 120) : part?.type === "toolCall" ? `[tool: ${part.name ?? "?"}]` : "";
			} else if (msg.role === "toolResult") preview = `[${msg.toolName}] ${msg.isError ? "ERROR" : "OK"}`;
			else if (msg.role === "custom") preview = `[${msg.customType}]`;
			return `${prefix} ${msg.role}: ${preview.replace(/\n/g, " ")}`;
		}
		case "model_change": return `${prefix} model_change: ${entry.provider}/${entry.modelId}`;
		case "thinking_level_change": return `${prefix} thinking: ${entry.thinkingLevel}`;
		case "compaction":
		case "branch_summary": { const s = entry.summary ?? ""; return `${prefix} ${entry.type}: ${s.slice(0, 80)}${s.length > 80 ? "..." : ""}`; }
		case "label": return `${prefix} label: "${entry.label}" → ${entry.targetId}`;
		case "session_info": return `${prefix} session_info: name="${entry.name}"`;
		case "custom": return `${prefix} custom: ${entry.customType}`;
		case "custom_message": return `${prefix} custom_message: [${entry.customType}] ${extractText(entry.content).slice(0, 80).replace(/\n/g, " ")}`;
		default: return `${prefix} ${entry.type}`;
	}
}
