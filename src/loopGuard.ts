import * as vscode from "vscode";
import type { OpenAIChatMessage } from "./types";

/**
 * Loop guard: acts when the model has made the same tool call and received the
 * same result many times in a row. It first tells the model, and if the model
 * carries on to twice the limit it stops the request.
 *
 * Some local models occasionally get stuck in long agent sessions, for example
 * reading an idle terminal hundreds of times without thinking or trying anything
 * else. Copilot keeps going as long as the model keeps calling tools, so such a
 * loop can run for hours. The guard looks only at the conversation VS Code sends,
 * so it needs no state and resets as soon as the user writes a new message.
 */

export const DEFAULT_LOOP_GUARD_REPEATS = 10;

/**
 * `lemonade.loopGuard`: repeats after which the model is told it is looping;
 * 0 turns the guard off. 1 counts as 2, since a single call is not a repeat.
 */
export function resolveLoopGuardRepeats(): number {
	try {
		const raw = vscode.workspace.getConfiguration("lemonade").get<number>("loopGuard");
		if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
			const repeats = Math.floor(raw);
			return repeats === 1 ? 2 : repeats;
		}
	} catch {
		// Running outside VS Code (e.g., tests) — fall through
	}
	return DEFAULT_LOOP_GUARD_REPEATS;
}

export interface RepeatedToolRounds {
	/** How many tool rounds in a row, ending with the latest one, are identical. */
	repeats: number;
	/** Tool name(s) of the repeated round, for the message shown to the user. */
	tools: string[];
}

function contentKey(content: OpenAIChatMessage["content"]): string {
	return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

/**
 * Count the identical tool rounds at the end of the conversation. A round is an
 * assistant message with tool calls followed by the results of those calls. Two
 * rounds are identical when they call the same tools with the same arguments and
 * get the same results; call ids and any assistant text are ignored. Returns
 * undefined unless the conversation ends with a tool result. Pure; exported for tests.
 */
export function countRepeatedToolRounds(messages: readonly OpenAIChatMessage[]): RepeatedToolRounds | undefined {
	let end = messages.length;
	let first: string | undefined;
	let tools: string[] = [];
	let repeats = 0;
	while (end > 0 && messages[end - 1].role === "tool") {
		let start = end;
		while (start > 0 && messages[start - 1].role === "tool") {
			start--;
		}
		const assistant = messages[start - 1];
		if (!assistant || assistant.role !== "assistant" || !assistant.tool_calls?.length) {
			break;
		}
		const results = new Map<string, string>();
		for (const m of messages.slice(start, end)) {
			results.set(m.tool_call_id ?? "", contentKey(m.content));
		}
		const key = JSON.stringify(assistant.tool_calls.map((c) => [c.function.name, c.function.arguments, results.get(c.id) ?? null]));
		if (first === undefined) {
			first = key;
			tools = assistant.tool_calls.map((c) => c.function.name);
		} else if (key !== first) {
			break;
		}
		repeats++;
		end = start - 1;
	}
	return repeats > 0 ? { repeats, tools } : undefined;
}

function toolList(rounds: RepeatedToolRounds): string {
	return [...new Set(rounds.tools)].map((t) => `\`${t}\``).join(", ");
}

export type LoopGuardAction = "none" | "nudge" | "stop";

/** Tell the model at `limit` identical rounds, stop at twice that. */
export function loopGuardAction(rounds: RepeatedToolRounds | undefined, limit: number): LoopGuardAction {
	if (!rounds || limit <= 0 || rounds.repeats < limit) {
		return "none";
	}
	return rounds.repeats < limit * 2 ? "nudge" : "stop";
}

/**
 * A copy of the conversation with a note for the model at the end of the latest
 * tool result. The note goes inside the result because some chat templates reject
 * a user message straight after one. The input is not changed, so VS Code's
 * history never holds the note and the repeat count is unaffected.
 */
export function addLoopNudge(messages: readonly OpenAIChatMessage[], rounds: RepeatedToolRounds): OpenAIChatMessage[] {
	const last = messages[messages.length - 1];
	if (last?.role !== "tool") {
		return [...messages];
	}
	const note = `[Lemonade loop guard] You have now called ${toolList(rounds)} ${rounds.repeats} times in a row `
		+ "with the same arguments and got the same result each time. Calling it again will not change anything. "
		+ "Try a different approach, or tell the user what is blocking you.";
	const content = Array.isArray(last.content)
		? [...last.content, { type: "text" as const, text: note }]
		: last.content ? `${last.content}\n\n${note}` : note;
	return [...messages.slice(0, -1), { ...last, content }];
}

/** The text shown in chat when the guard stops a request. */
export function loopGuardMessage(rounds: RepeatedToolRounds): string {
	return `**Lemonade stopped this request:** the model called ${toolList(rounds)} ${rounds.repeats} times in a row with the same arguments `
		+ "and got the same result each time, even after being told, so it looks stuck in a loop. Nothing was sent to the server.\n\n"
		+ "Reply to continue, ideally with a hint about what to do next. "
		+ "You can change the limit, or turn the check off with 0, in the `lemonade.loopGuard` setting.";
}
