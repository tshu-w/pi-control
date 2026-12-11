import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getRunner, patchBindCommandContext, registerBridge } from "./command-actions.js";
import { registerCommandsRouter } from "./commands.js";
import { registerModelsRouter } from "./model.js";
import { registerSessionsRouter } from "./session.js";
import { registerTreeRouter } from "./tree.js";

export default function (pi: ExtensionAPI) {
	const patchOk = patchBindCommandContext();
	for (const register of [registerSessionsRouter, registerTreeRouter, registerModelsRouter, registerCommandsRouter, registerBridge]) register(pi);

	let warned = false;
	pi.on("session_start", async (_event, ctx) => {
		if (warned || (patchOk && getRunner(ctx))) return;
		warned = true;
		if (ctx.hasUI) ctx.ui.notify("pi-control: commands(action='run') is unavailable in this Pi version.", "warning");
	});
}
