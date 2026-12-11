import { randomUUID } from "node:crypto";
import { ExtensionRunner, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export const BRIDGE_COMMAND = "pi-control-internal";
export type CommandOwner = object;
export type PendingAction =
	| { kind: "resume"; file: string; message?: string }
	| { kind: "new"; parentSession?: string; message?: string }
	| { kind: "nav"; targetId: string; summarize?: boolean; customInstructions?: string; message?: string }
	| { kind: "fork"; id: string; message?: string }
	| { kind: "reload"; message?: string }
	| { kind: "rawOp"; token: symbol; label: string; exec: (ctx: ExtensionCommandContext) => Promise<{ cancelled?: boolean } | void> }
	| { kind: "deferred"; label: string; exec: () => Promise<void> };
export interface ScheduleParams { action: PendingAction; successText: string; details?: Record<string, unknown> }

interface CommandState {
	pending: PendingAction | null;
	inFlight: { kind: string; label: string } | null;
	dispatchToken: string | null;
	followUp: { ready: boolean; drop: boolean } | null;
	runner: ExtensionRunner | null;
}

const registry: { states: WeakMap<object, CommandState>; patched: boolean } =
	((globalThis as any)[Symbol.for("pi-control:command-actions")] ??= { states: new WeakMap(), patched: false });

const KIND_LABELS: Record<string, string> = {
	resume: "session switch", new: "new session", nav: "tree navigation", fork: "fork", reload: "reload",
};
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const actionLabel = (action: PendingAction) => ("label" in action ? action.label : KIND_LABELS[action.kind]!);

function stateFor(owner: CommandOwner, create = false): CommandState | undefined {
	const sm = (owner as any)?.sessionManager;
	const key = sm && typeof sm === "object" ? sm : owner;
	let state = registry.states.get(key);
	if (!state && create) registry.states.set(key, (state = { pending: null, inFlight: null, dispatchToken: null, followUp: null, runner: null }));
	return state;
}

export const hasPending = (owner: CommandOwner): boolean => { const s = stateFor(owner); return s?.pending != null || s?.inFlight != null; };
export const getRunner = (owner: CommandOwner): ExtensionRunner | null => stateFor(owner)?.runner ?? null;

function enqueue(owner: CommandOwner, action: PendingAction): { ok: true } | { ok: false; reason: string } {
	const state = stateFor(owner, true)!;
	if (state.inFlight) return { ok: false, reason: `a ${state.inFlight.label} is in progress` };
	if (state.pending) return { ok: false, reason: `a ${actionLabel(state.pending)} is already scheduled` };
	state.pending = action;
	return { ok: true };
}

export function scheduleAction(owner: CommandOwner, params: ScheduleParams) {
	const queued = enqueue(owner, params.action);
	if (!queued.ok) throw new Error(`Cannot schedule this change: ${queued.reason}. Try again after it takes effect.`);
	return { content: [{ type: "text" as const, text: params.successText }], details: params.details ?? {}, terminate: true as const };
}

export const scheduleDeferred = (owner: CommandOwner, label: string, exec: () => Promise<void>) =>
	enqueue(owner, { kind: "deferred", label, exec });

export function scheduleRawOp(owner: CommandOwner, label: string, exec: (ctx: ExtensionCommandContext) => Promise<{ cancelled?: boolean } | void>) {
	const token = Symbol(label);
	const queued = enqueue(owner, { kind: "rawOp", token, label, exec });
	return queued.ok ? { ok: true as const, token } : queued;
}

export function clearPendingRawOp(owner: CommandOwner, token: symbol): boolean {
	const state = stateFor(owner);
	if (state?.pending?.kind !== "rawOp" || state.pending.token !== token) return false;
	state.pending = null;
	return true;
}

export function patchBindCommandContext(): boolean {
	if (registry.patched) return true;
	try {
		const orig = ExtensionRunner.prototype.bindCommandContext;
		if (typeof orig !== "function") return false;
		ExtensionRunner.prototype.bindCommandContext = function (actions: any) {
			stateFor(this, true)!.runner = actions ? this : null;
			return orig.call(this, actions);
		};
		return (registry.patched = true);
	} catch { return false; }
}

type Notify = (msg: string, level: "info" | "warning" | "error") => void;

export function registerBridge(pi: ExtensionAPI): void {
	pi.on("agent_settled", async (event, ctx) => {
		const state = stateFor(ctx);
		const action = state?.pending;
		if (!state || !action) return;
		if (event.aborted) { state.pending = null; return; }
		if (action.kind === "deferred") {
			state.pending = null;
			state.inFlight = { kind: action.kind, label: action.label };
			try { await action.exec(); } catch (e) {
				const msg = `${cap(action.label)} failed: ${e instanceof Error ? e.message : String(e)}`;
				ctx.hasUI ? ctx.ui.notify(msg, "error") : console.error(`[pi-control] ${msg}`);
			} finally { state.inFlight = null; }
			return;
		}
		state.dispatchToken = randomUUID();
		pi.sendUserMessage(`/${BRIDGE_COMMAND} ${state.dispatchToken}`, { expandPromptTemplates: true });
		if ((action.kind === "nav" || action.kind === "reload") && action.message) {
			state.followUp = { ready: false, drop: false };
			pi.sendUserMessage(action.message);
		}
	});

	pi.on("session_shutdown", async (_e, ctx) => {
		const s = stateFor(ctx);
		if (s?.pending) { console.warn("[pi-control] session_shutdown fired while a transition was pending; dropping it."); s.pending = null; }
	});

	pi.registerCommand(BRIDGE_COMMAND, {
		description: "Internal step of pi-control tools; does nothing when run by hand",
		handler: async (args, ctx) => {
			const state = stateFor(ctx);
			if (!state?.dispatchToken || args.trim() !== state.dispatchToken) return;
			state.dispatchToken = null;
			const action = state.pending;
			if (!action || action.kind === "deferred") return;
			state.pending = null;
			state.inFlight = { kind: action.kind, label: actionLabel(action) };
			const notify: Notify | undefined = action.kind === "nav"
				? (msg) => pi.sendMessage({ customType: "pi-control", content: msg, display: true })
				: ctx.hasUI ? (msg, level) => ctx.ui.notify(msg, level) : undefined;
			let done = false;
			try { await ctx.waitForIdle(); done = await runAction(ctx, action, notify); } finally {
				state.inFlight = null;
				if (state.followUp) state.followUp = { ready: true, drop: !done };
			}
		},
	});

	pi.on("input", (event, ctx) => {
		const s = event.source === "extension" ? stateFor(ctx) : undefined;
		if (!s?.followUp?.ready) return;
		const { drop } = s.followUp;
		s.followUp = null;
		if (drop) return { action: "handled" };
	});
	pi.on("agent_start", (_e, ctx) => { const s = stateFor(ctx); if (s?.followUp?.ready) s.followUp = null; });
}

async function runAction(ctx: ExtensionCommandContext, action: Exclude<PendingAction, { kind: "deferred" }>, notify?: Notify): Promise<boolean> {
	const done = (res: { cancelled?: boolean } | void, cancelledMsg: string) => {
		if (!res?.cancelled) return true;
		notify ? notify(cancelledMsg, "warning") : console.warn(`[pi-control] ${cancelledMsg}`);
		return false;
	};
	const message = "message" in action ? action.message : undefined;
	const withSession = message ? async (c: { sendUserMessage(t: string): Promise<void> }) => { await c.sendUserMessage(message); } : undefined;
	try {
		switch (action.kind) {
			case "resume": return done(await ctx.switchSession(action.file, { withSession }), "Session switch cancelled");
			case "new": return done(await ctx.newSession({ parentSession: action.parentSession, withSession }), "New session cancelled");
			case "nav": {
				const wasLeaf = ctx.sessionManager.getLeafId() === action.targetId;
				const ok = done(await ctx.navigateTree(action.targetId, { summarize: action.summarize, customInstructions: action.customInstructions }), "Navigation cancelled");
				return ok && !(wasLeaf && ctx.sessionManager.getLeafId() === action.targetId);
			}
			case "fork": return done(await ctx.fork(action.id, { withSession }), "Fork cancelled");
			case "reload": await ctx.reload(); return true;
			case "rawOp": return done(await action.exec(ctx), `Command-triggered ${action.label} cancelled`);
		}
	} catch (e) {
		const label = actionLabel(action);
		const msg = action.kind === "rawOp" ? `Command-triggered ${label} failed` : `${cap(label)} failed`;
		notify ? notify(`${msg}: ${e}`, "error") : console.error(`[pi-control] ${msg}:`, e);
		return false;
	}
}
