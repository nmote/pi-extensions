import {
	createAssistantMessageEventStream, type AssistantMessage, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validation = "test -s bakery.txt";
const commit = (color: string) => `printf '${color}\\n' > bakery.txt && git add -- bakery.txt && git commit -m 'Add bakery color' -- bakery.txt`;
const evidence = { summary: "Delivered color", validation, integration: "Merge the local commit" };

function nextCall({ messages }: TranscriptContext): ToolCall {
	if (!process.env.BAKERY_ID) throw new Error("Expected Bakery assignment");
	let step = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "toolResult") {
			if (message.isError && !(process.env.BAKERY_ID === "eeeeee" && JSON.stringify(message.content).includes("deny list"))) {
				throw new Error(`Fixture tool failed: ${message.toolName}: ${JSON.stringify(message.content)}`);
			}
			step++;
		}
		if (message.role !== "user") continue;
		let prompt = typeof message.content === "string" ? message.content :
			message.content.map((part) => part.type === "text" ? part.text : "").join("\n");
		if (prompt.includes("Resume task execution")) {
			const fixture = JSON.stringify(messages.slice(0, i)).match(/FIXTURE_\w+/)?.[0];
			if (fixture) prompt += ` ${fixture}`;
		}
		if (!prompt.includes("FIXTURE_") && !prompt.includes("Bakery supervisor dispatch")) continue;
		const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
			type: "toolCall", id: `bakery-${i}-${step}`, name, arguments: args,
		});
		if (prompt.includes("Bakery supervisor dispatch")) {
			const [{ origin, thread }] = JSON.parse(prompt.slice(prompt.indexOf("[{")));
			return call("escalate", { origin, thread: thread.id, version: thread.messages.length });
		}
		if (prompt.includes("FIXTURE_PAUSE")) {
			if (JSON.stringify(messages).includes("COMPACTED_GREEN")) {
				if (!step) return call("bash", { command: validation });
				return call("finish", evidence);
			}
			if (step > 20) throw new Error("Missing pause request or compacted history");
			return call("bash", { command: step ? "git status --short" : commit("green") });
		}
		if (step === 0 && prompt.includes("FIXTURE_DENY")) return call("bash", { command: "touch denied" });
		if (prompt.includes("FIXTURE_DENY")) {
			if (step === 1) return call("ask", { question: "Policy blocked", kind: "guidance_change" });
			if (step === 2) return call("suspend", { reason: "Denied", until: "question_answered" });
		} else if (prompt.includes("FIXTURE_LEAF") || prompt.includes("FIXTURE_PARENT")) {
			const leaf = prompt.includes("FIXTURE_LEAF");
			if (leaf ? prompt.includes("answered by human: finalize") : /Child \w+ done:/.test(prompt)) {
				if (step === 0) return call("bash", { command: validation });
				if (step === 1) return call("finish", evidence);
			} else {
				if (step === 0) {
					if (leaf) return call("bash", { command: commit(prompt.includes("answered by human: green") ? "green" : "blue") });
					const child = prompt.match(/"commit":"([a-f0-9]+)"/)?.[1];
					if (!child) throw new Error("Missing child checkpoint commit");
					return call("bash", { command: `git merge --ff-only ${child}` });
				}
				if (step === 1) return call("bash", { command: validation });
				if (step === 2) return call("checkpoint", evidence);
				if (leaf && step === 3) return call("ask", { question: "Next color?", kind: "guidance_change" });
				if (step === (leaf ? 4 : 3)) return call("suspend", { reason: "Next color", until: leaf ? "question_answered" : "child_completed" });
			}
		} else if (prompt.includes("FIXTURE_OK") || /\bblue\b/i.test(prompt)) {
			if (step === 0) return call("bash", { command: commit("blue") });
			if (step === 1) return call("bash", { command: validation });
			if (step === 2) return call("finish", evidence);
		} else if (prompt.includes("FIXTURE_WAIT")) {
			if (step === 0) return call("ask", { question: "Which color?" });
			if (step === 1) return call("bash", { command: "git status --short" });
			if (step === 2) return call("suspend", { reason: "Need color", until: "question_answered" });
		}
		throw new Error(`Unexpected fixture step ${step}`);
	}
	throw new Error("No fixture assignment");
}

export default function (pi: ExtensionAPI) {
	if (!process.env.BAKERY_FIXTURE_API_KEY) return;
	pi.registerProvider("bakery-fixture", {
		api: "bakery-fixture", baseUrl: "https://bakery.invalid", apiKey: "$BAKERY_FIXTURE_API_KEY",
		models: [{ id: "test", name: "Bakery fixture", input: ["text"], reasoning: false,
			contextWindow: 128_000, maxTokens: 1_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant", provider: model.provider, model: model.id, api: model.api,
				content: [], stopReason: "pending", timestamp: Date.now(),
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
					cost: { input: 0.125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 } },
			};
			void (async () => {
				try {
					options?.signal?.throwIfAborted();
					const payload = await options?.onPayload?.(context, model) ?? context;
					await options?.onResponse?.({ status: 200, headers: {} }, model);
					const transcript = payload as TranscriptContext;
					const lastUser = [...transcript.messages].reverse().find(m => m.role === "user");
					const summary = JSON.stringify(lastUser)?.includes("<transcript>");
					if (summary || JSON.stringify(lastUser)?.includes("Bakery pause requested")) {
						const text = summary ? "FIXTURE_PAUSE COMPACTED_GREEN" : "Green committed; validation pending.";
						stream.push({ type: "start", partial: message });
						message.content.push({ type: "text", text });
						message.stopReason = "stop";
						stream.push({ type: "done", reason: "stop", message });
						return;
					}
					const block = nextCall(transcript);
					await options?.onProviderStreamEvent?.(block, model);
					options?.signal?.throwIfAborted();
					stream.push({ type: "start", partial: message });
					const event = { contentIndex: 0, partial: message };
					message.content.push({ ...block, arguments: {} });
					stream.push({ type: "toolcall_start", ...event });
					message.content[0] = block;
					stream.push({ type: "toolcall_delta", ...event, delta: JSON.stringify(block.arguments) });
					stream.push({ type: "toolcall_end", ...event, toolCall: block });
					message.stopReason = "toolUse";
					stream.push({ type: "done", reason: message.stopReason, message });
				} catch (error) {
					message.stopReason = options?.signal?.aborted ? "aborted" : "error";
					message.errorMessage = error instanceof Error ? error.message : String(error);
					stream.push({ type: "error", reason: message.stopReason, error: message });
				} finally {
					stream.end();
				}
			})();
			return stream;
		},
	});
}
