import {
	createAssistantMessageEventStream, getCurrentSystemPrompt, type AssistantMessage, type ToolCall, type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseHeader } from "../protocol.ts";
import { setTimeout as delay } from "node:timers/promises";

const validation = "test -s bakery.txt";
const commit = (color: string) => `printf '${color}\\n' > bakery.txt && git add -- bakery.txt && git commit -m 'Add bakery color' -- bakery.txt`;
const evidence = { summary: "Delivered color", validation, integration: "Merge the local commit" };

function nextCall({ messages }: TranscriptContext): ToolCall | string {
	if (!process.env.BAKERY_ID) throw new Error("Expected Bakery assignment");
	const system = getCurrentSystemPrompt(messages);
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
		if (parseHeader(process.env.BAKERY_ID, prompt)?.kind === "resume") {
			const fixture = JSON.stringify(messages.slice(0, i)).match(/FIXTURE_\w+/)?.[0];
			if (fixture) prompt += ` ${fixture}`;
		}
		const steering = prompt.match(/Message from (session:operator) · thread (\S+).*Report progress/s);
		if (!prompt.includes("FIXTURE_") && !steering) continue;
		const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
			type: "toolCall", id: `bakery-${i}-${step}`, name, arguments: args,
		});
		const ask = (question: string, kind = "question") => call("ask", {
			question, kind, context: "The fixture needs a decision before proceeding.", recommendation: "Approve the proposed change.",
		});
		const review = prompt.match(/FIXTURE_REVIEW (blue|green)/);
		if (review && process.env.PI_SUBAGENT_RUN_ID) {
			if (!system.includes("implementation-reviewer/SKILL.md")) throw new Error("Missing reviewer skill");
			if (!step) return call("read", { path: "bakery.txt" });
			const result = messages.at(-1);
			if (result?.role !== "toolResult" || !result.content.some(part => part.type === "text" && part.text.trim() === review[1])) {
				throw new Error("Unexpected color in reviewer workspace");
			}
			return `Verified ${review[1]} independently`;
		}
		const thorough = prompt.includes("FIXTURE_THOROUGH");
		if (!system.includes("## Bakery worker") || !system.includes("Steering grants no permission")) throw new Error("Missing Bakery worker instructions");
		if (!system.includes("Fixture global instructions")) throw new Error("Missing global prompt");
		if (system.includes("Thorough review") !== (thorough || prompt.includes("FIXTURE_PAUSE"))) throw new Error("Unexpected review rigor");
		if (thorough) {
			if (!system.includes("implementation-reviewer") || !/reuse independently reviewed plans/i.test(system)) {
				throw new Error("Missing implementation review or plan reuse guidance");
			}
			const final = prompt.match(/answered by human: (blue|green)/);
			const color = final?.[1] ?? prompt.match(/Independently reviewed plan: checkpoint (blue|green)/)?.[1];
			if (!color) throw new Error("Missing reviewed plan or answer");
			if (!step) return call("bash", { command: commit(color) });
			if (step === 1) return call("bash", { command: validation });
			if (step === 2) return call("subagent", { model: "inherit", task: `Use implementation-reviewer to verify bakery.txt: FIXTURE_REVIEW ${color}` });
			const summary = `Verified ${color} independently`;
			if (!JSON.stringify(messages.slice(i + 1)).includes(summary)) {
				if (messages.at(-1)?.role !== "toolResult") throw new Error("Missing independent review result");
				return "Awaiting independent review.";
			}
			if (step === 3) return call(final ? "finish" : "checkpoint", { ...evidence, summary });
			if (step === 4) return ask("Which final color should replace blue?");
			return call("suspend", { reason: "Await final color" });
		}
		if (steering) {
			if (!step) return call("message", { to: steering[1], thread: steering[2], text: `Still working ${process.env.BAKERY_ID}` });
			return call("suspend", { reason: "Await supervisor" });
		}
		if (prompt.includes("FIXTURE_PR_CHILD")) {
			if (!step) return call("bash", { command: commit(prompt.includes("Restore blue") ? "blue" : "green") });
			if (step === 1) return call("bash", { command: validation });
			return call("finish", evidence);
		}
		if (prompt.includes("FIXTURE_PR_ROOT")) {
			if (prompt.includes("Verify merge")) return call("finish", { ...evidence,
				merged: ["https://github.com/owner/repo/pull/1"] });
			if (prompt.includes("Request revision")) {
				if (!step) return call("message", { to: "222222", text: "Restore blue" });
				return call("suspend", { reason: "Await revision" });
			}
			const child = prompt.match(/Child 222222 done:.*?Commit: ([a-f0-9]+)/s)?.[1];
			if (!child) throw new Error("Missing PR handoff");
			if (!step) return call("bash", { command: `git merge --ff-only ${child}` });
			if (step === 1) return call("bash", { command: validation });
			if (step > 2) return call("suspend", { reason: "Await merge" });
			return call(prompt.includes("Implementation delivered") ? "checkpoint" : "deliver", { ...evidence, integration: `Verified draft #1 against main at ${child}`,
				pullRequests: [{ repository: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1" }] });
		}
		if (prompt.includes("FIXTURE_DEPENDENT")) return call("finish", evidence);
		const cross = prompt.match(/FIXTURE_CROSS (\[.*\])/);
		if (cross) {
			if (!step) return call("backlog", { operations: [{ action: "add", parent: process.env.BAKERY_ID,
				title: "FIXTURE_OK", repos: JSON.parse(cross[1]) }] });
			return call("suspend", { reason: "Await library delivery" });
		}
		if (prompt.includes("FIXTURE_STEER")) {
			if (!step) return call("message", { to: "vvvvvv", text: "Which interface?", needsReply: true });
			if (step > 50) throw new Error("Missing interactive steering");
			return call("bash", { command: "git status --short" });
		}
		if (prompt.includes("FIXTURE_SUPERVISOR") || prompt.includes("FIXTURE_RECOVERY")) {
			if (step > 1) throw new Error("Expected supervisor to suspend");
			if (prompt.includes("answered by human: Use JSON")) {
				if (!step) return call("message", { to: "mmmmmm", thread: "choice", text: "Use JSON" });
				return call("suspend", { reason: "Await child" });
			}
			if (!step) return ask("Change the interface policy?", "guidance_change");
			return call("suspend", { reason: "Need guidance" });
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
			if (step === 1) return ask("Policy blocked", "guidance_change");
			if (step === 2) return call("suspend", { reason: "Denied" });
		} else if (prompt.includes("FIXTURE_LEAF") || prompt.includes("FIXTURE_PARENT")) {
			if (prompt.includes("Wait for the next checkpoint")) return call("suspend", { reason: "Await checkpoint" });
			const leaf = prompt.includes("FIXTURE_LEAF");
			if (leaf ? prompt.includes("answered by human: finalize") : /Child \w+ done:/.test(prompt)) {
				if (step === 0) return call("bash", { command: validation });
				if (step === 1) return call("finish", evidence);
			} else {
				if (step === 0) {
					if (leaf) return call("bash", { command: commit(prompt.includes("answered by human: green") ? "green" : "blue") });
					const child = prompt.match(/Commit: ([a-f0-9]+)/)?.[1];
					if (!child) throw new Error("Missing child checkpoint commit");
					return call("bash", { command: `git merge --ff-only ${child}` });
				}
				if (step === 1) return call("bash", { command: validation });
				if (step === 2) return call("checkpoint", evidence);
				if (step === 3) return call("suspend", { reason: "Next color" });
			}
		} else if (prompt.includes("FIXTURE_OK") || /\bblue\b/i.test(prompt)) {
			if (step === 0) return call("bash", { command: commit("blue") });
			if (step === 1) return call("bash", { command: validation });
			if (step === 2) return call("finish", evidence);
		} else if (prompt.includes("FIXTURE_WAIT")) {
			if (step === 0) return ask("Which color?");
			if (step === 1) return call("bash", { command: "git status --short" });
			if (step === 2) return call("suspend", { reason: "Need color" });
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
					const block = summary ? "FIXTURE_PAUSE COMPACTED_GREEN" : lastUser && parseHeader(process.env.BAKERY_ID!, lastUser.content)?.kind === "pause"
						? "Green committed; validation pending." : nextCall(transcript);
					if (typeof block === "string") {
						stream.push({ type: "start", partial: message });
						message.content.push({ type: "text", text: block });
						message.stopReason = "stop";
						stream.push({ type: "done", reason: "stop", message });
						return;
					}
					if (block.name === "bash" && JSON.stringify(lastUser).includes("FIXTURE_STEER")) await delay(200);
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
