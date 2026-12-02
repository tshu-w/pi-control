import { keyText } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";

type ToolCallTheme = {
	bold(text: string): string;
	fg(color: "toolTitle" | "text", text: string): string;
};

function renderValue(value: unknown): string {
	return JSON.stringify(value) ?? String(value);
}

export function renderToolCall(name: string, args: unknown, theme: ToolCallTheme, resultReady = false): Text {
	const entries = Object.entries((args ?? {}) as Record<string, unknown>)
		.filter(([, value]) => value !== undefined);
	let text = theme.fg("toolTitle", theme.bold(name)) + theme.fg("text", "(");
	for (let index = 0; index < entries.length; index += 1) {
		const [key, value] = entries[index]!;
		if (index > 0) text += theme.fg("text", ", ");
		text += theme.fg("text", `${key}=${renderValue(value)}`);
	}
	return new Text(text + theme.fg("text", ")") + (resultReady ? "\n" : ""), 0, 0);
}

export function formatExpandHint(
	hiddenLines: number,
	theme: { fg(color: "muted", text: string): string },
	context: { keyText?: typeof keyText },
): string {
	return theme.fg("muted", `... (${hiddenLines} more lines, ${(context.keyText ?? keyText)("app.tools.expand")} to expand)`);
}

export function renderCollapsed(hiddenText: string, render: (hiddenLines: number) => Text): Component {
	const hidden = new Text(hiddenText, 0, 0);
	return {
		render(width) {
			return render(hidden.render(width).length).render(width);
		},
		invalidate() {
			hidden.invalidate();
		},
	};
}
