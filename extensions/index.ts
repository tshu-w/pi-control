import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { patchBindCommandContext, runPendingDeferredInline, dispatchPending, registerBridge, clearPending, getRunner, hasQueuedAction } from "./command-actions.js";
import { registerSessionsRouter } from "./session.js";
import { registerTreeRouter } from "./tree.js";
import { registerModelsRouter } from "./model.js";
import { registerCommandsRouter } from "./commands.js";

export default function (pi: ExtensionAPI) {
	const patchOk = patchBindCommandContext();

	registerBridge(pi);

	registerSessionsRouter(pi);
	registerTreeRouter(pi);
	registerModelsRouter(pi);
	registerCommandsRouter(pi);

	pi.on("agent_settled", async (event, ctx) => {
		if (!hasQueuedAction(ctx)) return;
		if (event.aborted) {
			clearPending(ctx);
			return;
		}
		const notify = ctx.hasUI
			? (msg: string, level: "info" | "warning" | "error") => ctx.ui.notify(msg, level)
			: undefined;
		// Deferred public-API work (model switch) completes inside this emit:
		// core publishes settled to external listeners and resolves idle only
		// after extension handlers return, so an external prompt racing the
		// settled event already sees the new model.
		if (await runPendingDeferredInline(ctx, notify)) return;
		dispatchPending(pi, ctx);
	});

	let warnedOnce = false;
	pi.on("session_start", async (_event, ctx) => {
		if (warnedOnce || (patchOk && getRunner(ctx))) return;
		warnedOnce = true;
		if (ctx.hasUI) ctx.ui.notify("pi-control: commands(action='run') is unavailable in this Pi version.", "warning");
	});

	// Clear stale pending state on session shutdown. Only unclaimed queued
	// actions are stale: a transition in flight fires session_shutdown itself
	// (core emits it before switchSession/reload resolve) and is released by
	// the bridge command's finally, not here.
	pi.on("session_shutdown", async (_event, ctx) => {
		if (hasQueuedAction(ctx)) {
			console.warn("[pi-control] session_shutdown fired while a transition was pending; dropping it.");
		}
		clearPending(ctx);
	});
}
