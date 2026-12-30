import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("turn_start", async ({ turnIndex }, ctx) => {
		if (turnIndex === 0) await ctx.ui.confirm("Ready for steering", "Release the first turn");
	});
	pi.registerProvider("steering", {
		api: "steering-test", baseUrl: "https://test.invalid", apiKey: "test",
		models: [{ id: "echo", name: "Echo", input: ["text"], reasoning: false, contextWindow: 100_000, maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model, { messages }) {
			const stream = createAssistantMessageEventStream();
			const user = [...messages].reverse().find(message => message.role === "user");
			stream.push({ type: "done", reason: "stop", message: {
				role: "assistant", provider: model.provider, model: model.id, api: model.api, stopReason: "stop", timestamp: Date.now(),
				content: [{ type: "text", text: JSON.stringify(user?.content) }],
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			} });
			stream.end();
			return stream;
		},
	});
}
