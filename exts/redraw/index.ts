import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

const WIDGET_KEY = "redraw";

export default function redraw(pi: ExtensionAPI): void {
	pi.registerShortcut("alt+l", {
		description: "Redraw the screen",
		handler: (ctx) => {
			if (!ctx.hasUI) return;
			// Pi exposes the TUI only to component factories. A zero-line widget below the
			// editor adds no spacer, so registering and removing it leaves the layout intact.
			let tui: TUI | undefined;
			ctx.ui.setWidget(WIDGET_KEY, (t) => {
				tui = t;
				return { render: () => [], invalidate: () => {} };
			}, { placement: "belowEditor" });
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			tui?.requestRender(true);
		},
	});
}
