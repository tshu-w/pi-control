import * as fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { getAgentDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export function stringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
) {
	return Type.Unsafe<T[number]>(StringEnum(values, options));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(line);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function extractFirstText(content: unknown, maxLen: number): string | undefined {
	if (typeof content === "string") return content.slice(0, maxLen);
	if (!Array.isArray(content)) return undefined;
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
			return part.text.slice(0, maxLen);
		}
	}
	return undefined;
}

function extractAllText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
			parts.push(part.text);
		}
	}
	return parts.join(" ");
}

export function getSessionsDir(): string {
	return path.join(getAgentDir(), "sessions");
}

export function clampLimit(value: unknown, fallback: number, maximum: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(0, Math.min(Math.trunc(value), maximum));
}

const PI_CONTROL_TOOL_NAMES = new Set(["sessions", "tree", "models", "commands"]);

function readScopedSessionFile(file: string, cwd: string, prefix: Buffer): string | undefined {
	const fd = fs.openSync(file, "r");
	try {
		let length = 0;
		try { length = fs.readSync(fd, prefix, 0, prefix.length, 0); } catch {}
		const end = prefix.subarray(0, length).indexOf(0x0a);
		if (end !== -1) {
			const header = parseJsonRecord(prefix.toString("utf-8", 0, end));
			if (header?.type === "session" && typeof header.cwd === "string" && header.cwd !== cwd) return;
		}
		return fs.readFileSync(fd, "utf-8");
	} finally {
		fs.closeSync(fd);
	}
}

function listSessionFiles(): Array<{ file: string; mtime: number; regularFile: boolean }> {
	const sessionsDir = getSessionsDir();
	if (!fs.existsSync(sessionsDir)) return [];

	const all: ReturnType<typeof listSessionFiles> = [];
	for (const subdir of fs.readdirSync(sessionsDir)) {
		const subdirPath = path.join(sessionsDir, subdir);
		let stat: fs.Stats;
		try { stat = fs.statSync(subdirPath); } catch { continue; }
		if (!stat.isDirectory()) continue;
		for (const file of fs.readdirSync(subdirPath)) {
			if (!file.endsWith(".jsonl")) continue;
			const fullPath = path.join(subdirPath, file);
			try {
				const fstat = fs.statSync(fullPath);
				all.push({ file: fullPath, mtime: fstat.mtimeMs, regularFile: fstat.isFile() });
			} catch {}
		}
	}
	all.sort((a, b) => b.mtime - a.mtime);
	return all;
}

export interface SessionScanResult {
	file: string;
	sessionId: string;
	timestamp: string;
	name?: string;
	firstMessage?: string;
	matchSnippets?: string[];
	cwd?: string;
}

export async function scanSessions(
	keyword?: string,
	limit = 10,
	signal?: AbortSignal,
	options?: { scope?: "cwd" | "all"; cwd?: string },
): Promise<SessionScanResult[]> {
	const scope = options?.scope ?? "all";
	const filterCwd = scope === "cwd" ? options?.cwd : undefined;
	const lowerKw = keyword?.toLowerCase();
	const results: SessionScanResult[] = [];

	if (signal?.aborted) throw new Error("Session search cancelled.");
	const prefix = filterCwd ? Buffer.alloc(4096) : undefined;
	for (const { file, regularFile } of listSessionFiles()) {
		if (results.length >= limit) break;
		await setImmediate();
		if (signal?.aborted) throw new Error("Session search cancelled.");

		let raw: string | undefined;
		try {
			raw = filterCwd && prefix && regularFile
				? readScopedSessionFile(file, filterCwd, prefix)
				: fs.readFileSync(file, "utf-8");
		} catch { continue; }
		if (raw === undefined || (lowerKw && !raw.toLowerCase().includes(lowerKw))) continue;

		const lines = raw.split("\n");
		let header: { id?: string; timestamp?: string; cwd?: string } | null = null;
		let sessionName: string | undefined;
		let firstUserMsg: string | undefined;
		let skip = false;
		let seen = 0;

		for (const line of lines) {
			if (signal?.aborted) throw new Error("Session search cancelled.");
			if (!line.trim()) continue;
			seen++;
			if (seen > 50) break;
			if (header && firstUserMsg) break;
			const entry = parseJsonRecord(line);
			if (!entry) continue;

			if (entry.type === "session") {
				header = {
					id: typeof entry.id === "string" ? entry.id : undefined,
					timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
					cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
				};
				if (filterCwd && header.cwd !== filterCwd) { skip = true; break; }
			}
			if (!firstUserMsg && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
				firstUserMsg = extractFirstText(entry.message.content, 300);
			}
		}
		if (skip) continue;

		// Session names can be changed at any point in a long session. Match
		// SessionManager.getSessionName() by taking the latest session_info entry,
		// including an empty name that explicitly clears the title.
		for (let i = lines.length - 1; i >= 0; i--) {
			if (signal?.aborted) throw new Error("Session search cancelled.");
			const line = lines[i]!;
			if (!line.includes("session_info")) continue;
			const entry = parseJsonRecord(line);
			if (!entry || entry.type !== "session_info") continue;
			sessionName = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
			break;
		}

		let snippets: string[] | undefined;
		if (lowerKw) {
			snippets = [];
			for (const line of lines) {
				if (signal?.aborted) throw new Error("Session search cancelled.");
				if (snippets.length >= 3) break;
				if (!line.toLowerCase().includes(lowerKw)) continue;
				const entry = parseJsonRecord(line);
				if (!entry) continue;
				const text = getEntryText(entry);
				const role = entry.type === "message" && isRecord(entry.message) && typeof entry.message.role === "string"
					? entry.message.role
					: typeof entry.type === "string" ? entry.type : "entry";
				if (!text || !text.toLowerCase().includes(lowerKw)) continue;
				const idx = text.toLowerCase().indexOf(lowerKw);
				const start = Math.max(0, idx - 40);
				const end = Math.min(text.length, idx + lowerKw.length + 60);
				const snippet = (start > 0 ? "..." : "") + text.slice(start, end).replace(/\n/g, " ") + (end < text.length ? "..." : "");
				snippets.push(`[${role}] ${snippet}`);
			}
			if (snippets.length === 0) {
				const metaHit =
					(sessionName && sessionName.toLowerCase().includes(lowerKw)) ||
					(header?.cwd && header.cwd.toLowerCase().includes(lowerKw)) ||
					(firstUserMsg && firstUserMsg.toLowerCase().includes(lowerKw));
				if (!metaHit) continue;
				snippets = undefined;
			}
		}

		results.push({
			file,
			sessionId: header?.id ?? path.basename(file, ".jsonl"),
			timestamp: header?.timestamp ?? "",
			name: sessionName,
			firstMessage: firstUserMsg,
			matchSnippets: snippets,
			cwd: header?.cwd,
		});
	}

	return results;
}

export function getEntryText(entry: SessionEntry | Record<string, unknown>): string {
	switch (entry.type) {
		case "message": {
			const msg = "message" in entry && isRecord(entry.message) ? entry.message : null;
			if (!msg) return "";
			if (msg.role === "toolResult" && typeof msg.toolName === "string" && PI_CONTROL_TOOL_NAMES.has(msg.toolName)) return "";
			return extractAllText(msg.content);
		}
		case "compaction":
		case "branch_summary":
			return "summary" in entry && typeof entry.summary === "string" ? entry.summary : "";
		case "custom_message":
			return "content" in entry && typeof entry.content === "string" ? entry.content : "";
		default:
			return "";
	}
}

export function formatEntryPreview(entry: SessionEntry): string {
	const id = entry.id;
	const ts = typeof entry.timestamp === "string" ? entry.timestamp.slice(0, 19) : "";
	switch (entry.type) {
		case "message": {
			const msg = entry.message;
			if (!msg) return `[${id}] ${ts} message: (empty)`;
			const role = msg.role;
			let preview = "";
			if (role === "user" || role === "assistant") {
				const content = msg.content;
				if (typeof content === "string") preview = content.slice(0, 120);
				else if (Array.isArray(content)) {
					for (const c of content) {
						if (c.type === "text") { preview = c.text.slice(0, 120); break; }
						if (c.type === "toolCall") { preview = `[tool: ${c.name ?? "?"}]`; break; }
					}
				}
			} else if (role === "toolResult") {
				preview = `[${msg.toolName}] ${msg.isError ? "ERROR" : "OK"}`;
			} else if (role === "custom") {
				preview = `[${msg.customType}]`;
			} else {
				preview = role;
			}
			return `[${id}] ${ts} ${role}: ${preview.replace(/\n/g, " ")}`;
		}
		case "model_change":
			return `[${id}] ${ts} model_change: ${entry.provider}/${entry.modelId}`;
		case "thinking_level_change":
			return `[${id}] ${ts} thinking: ${entry.thinkingLevel}`;
		case "compaction": {
			const s = entry.summary ?? "";
			return `[${id}] ${ts} compaction: ${s.slice(0, 80)}${s.length > 80 ? "..." : ""}`;
		}
		case "branch_summary": {
			const s = entry.summary ?? "";
			return `[${id}] ${ts} branch_summary: ${s.slice(0, 80)}${s.length > 80 ? "..." : ""}`;
		}
		case "label":
			return `[${id}] ${ts} label: "${entry.label}" → ${entry.targetId}`;
		case "session_info":
			return `[${id}] ${ts} session_info: name="${entry.name}"`;
		case "custom":
			return `[${id}] ${ts} custom: ${entry.customType}`;
		case "custom_message": {
			const content = typeof entry.content === "string" ? entry.content : "";
			return `[${id}] ${ts} custom_message: [${entry.customType}] ${content.slice(0, 80).replace(/\n/g, " ")}`;
		}
		default:
			return `[${id}] ${ts} ${entry.type}`;
	}
}
