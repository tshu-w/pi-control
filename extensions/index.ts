import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { patchBindCommandContext, registerBridge, getRunner } from "./command-actions.js";
import { registerSessionsRouter } from "./session.js";
import { registerTreeRouter } from "./tree.js";
import { registerModelsRouter } from "./model.js";
import { registerCommandsRouter } from "./commands.js";

export default function (pi: ExtensionAPI) {
	const patchOk = patchBindCommandContext();

	registerSessionsRouter(pi);
	registerTreeRouter(pi);
	registerModelsRouter(pi);
	registerCommandsRouter(pi);

	registerBridge(pi);

	let warnedOnce = false;
	pi.on("session_start", async (_event, ctx) => {
		if (warnedOnce || (patchOk && getRunner(ctx))) return;
		warnedOnce = true;
		if (ctx.hasUI) ctx.ui.notify("pi-control: commands(action='run') is unavailable in this Pi version.", "warning");
	});
}
