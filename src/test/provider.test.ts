import * as assert from "assert";
import * as vscode from "vscode";
import { LemonadeChatModelProvider, isVisionModel } from "../provider";
import { convertMessages, convertTools, dataPartToBase64, isDataPart, isImageDataPart, tryParseJSONObject, validateRequest, validateTools } from "../utils";
import type { LemonadeEndpoint, LemonadeModel, OpenAIChatMessage } from "../types";
import { DEFAULT_LOOP_GUARD_REPEATS, addLoopNudge, countRepeatedToolRounds, loopGuardAction, resolveLoopGuardRepeats } from "../loopGuard";

interface OpenAIToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}
interface ConvertedMessage {
	role: "user" | "assistant" | "tool";
	content?: string;
	name?: string;
	tool_calls?: OpenAIToolCall[];
	tool_call_id?: string;
}

suite("Lemonade Chat Provider Extension", () => {
	suite("provider", () => {
		test("prepareLanguageModelChatInformation returns array", async () => {
			const provider = new LemonadeChatModelProvider({
				get: async () => undefined,
				store: async () => {},
				delete: async () => {},
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "GitHubCopilotChat/test VSCode/test");

			const infos = await provider.prepareLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);
			assert.ok(Array.isArray(infos));
		});

		test("provideTokenCount counts simple string", async () => {
			const provider = new LemonadeChatModelProvider({
				get: async () => undefined,
				store: async () => {},
				delete: async () => {},
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "GitHubCopilotChat/test VSCode/test");

			const est = await provider.provideTokenCount(
				{
					id: "m",
					name: "m",
					family: "lemonade",
					version: "1.0.0",
					maxInputTokens: 1000,
					maxOutputTokens: 1000,
					capabilities: {},
				} as unknown as vscode.LanguageModelChatInformation,
				"hello world",
				new vscode.CancellationTokenSource().token
			);
			assert.equal(typeof est, "number");
			assert.ok(est > 0);
		});

		test("provideTokenCount counts message parts", async () => {
			const provider = new LemonadeChatModelProvider({
				get: async () => undefined,
				store: async () => {},
				delete: async () => {},
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "GitHubCopilotChat/test VSCode/test");

			const msg: vscode.LanguageModelChatMessage = {
				role: vscode.LanguageModelChatMessageRole.User,
				content: [new vscode.LanguageModelTextPart("hello world")],
				name: undefined,
			};
			const est = await provider.provideTokenCount(
				{
					id: "m",
					name: "m",
					family: "lemonade",
					version: "1.0.0",
					maxInputTokens: 1000,
					maxOutputTokens: 1000,
					capabilities: {},
				} as unknown as vscode.LanguageModelChatInformation,
				msg,
				new vscode.CancellationTokenSource().token
			);
			assert.equal(typeof est, "number");
			assert.ok(est > 0);
		});

		test("provideLanguageModelChatResponse works without API key", async () => {
			const provider = new LemonadeChatModelProvider({
				get: async () => undefined,
				store: async () => {},
				delete: async () => {},
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "GitHubCopilotChat/test VSCode/test");

			// This should not throw since Lemonade doesn't require API keys
			// However, it will still fail due to no server running, which is expected
			let threw = false;
			try {
				await provider.provideLanguageModelChatResponse(
					{
						id: "m",
						name: "m",
						family: "lemonade",
						version: "1.0.0",
						maxInputTokens: 1000,
						maxOutputTokens: 1000,
						capabilities: {},
					} as unknown as vscode.LanguageModelChatInformation,
					[],
					{} as unknown as vscode.LanguageModelChatRequestHandleOptions,
					{ report: () => {} },
					new vscode.CancellationTokenSource().token
				);
			} catch (error) {
				// Should throw due to connection error, not missing API key
				threw = true;
				const errMsg = error instanceof Error ? error.message : String(error);
				assert.ok(!errMsg.includes("API key"), "Should not fail due to API key");
			}
			assert.ok(threw, "Should throw due to connection error");
		});

		// ------------------------------------------------------------------
		// Multi-endpoint tests
		// ------------------------------------------------------------------

		test("getEndpoints returns default when nothing stored", async () => {
			const provider = new LemonadeChatModelProvider({
				get: async () => undefined,
				store: async () => {},
				delete: async () => {},
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "test/test");

			const endpoints = await provider.getEndpoints();
			assert.ok(Array.isArray(endpoints) && endpoints.length === 1);
			assert.equal(endpoints[0].shortname, "default");
			assert.ok(endpoints[0].url.startsWith("http://localhost"));
		});

		test("getEndpoints migrates legacy serverUrl secret", async () => {
			const store: Record<string, string> = {
				"lemonade.serverUrl": "http://192.168.1.17:8000/api/v1",
				"lemonade.apiKey": "mykey",
			};
			const deleted: string[] = [];
			const provider = new LemonadeChatModelProvider({
				get: async (k: string) => store[k],
				store: async (k: string, v: string) => { store[k] = v; },
				delete: async (k: string) => { deleted.push(k); delete store[k]; },
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "test/test");

			const endpoints = await provider.getEndpoints();
			assert.equal(endpoints.length, 1);
			assert.equal(endpoints[0].shortname, "default");
			assert.equal(endpoints[0].url, "http://192.168.1.17:8000/api/v1");
			assert.equal(endpoints[0].apiKey, "mykey");
			// Legacy keys must be deleted after migration
			assert.ok(deleted.includes("lemonade.serverUrl"));
			assert.ok(deleted.includes("lemonade.apiKey"));
			// New key must be written
			assert.ok(store["lemonade.endpoints"]);
		});

		test("getEndpoints reads multiple stored endpoints", async () => {
			const endpoints: LemonadeEndpoint[] = [
				{ shortname: "node-17", url: "http://192.168.1.17:8000/api/v1" },
				{ shortname: "node-80", url: "http://192.168.1.80:8000/api/v1", apiKey: "secret" },
			];
			const provider = new LemonadeChatModelProvider({
				get: async (k: string) => k === "lemonade.endpoints" ? JSON.stringify(endpoints) : undefined,
				store: async () => {},
				delete: async () => {},
				onDidChange: (_listener: unknown) => ({ dispose() {} }),
			} as unknown as vscode.SecretStorage, "test/test");

			const result = await provider.getEndpoints();
			assert.equal(result.length, 2);
			assert.equal(result[0].shortname, "node-17");
			assert.equal(result[1].shortname, "node-80");
			assert.equal(result[1].apiKey, "secret");
		});

		test("prepareLanguageModelChatInformation prefixes model ids with shortname", async () => {
			const endpoints: LemonadeEndpoint[] = [
				{ shortname: "node-17", url: "http://192.168.1.17:8000/api/v1" },
			];
			// Mock fetch to return a single model
			const originalFetch = global.fetch;
			try {
				(global as unknown as Record<string, unknown>).fetch = async () => ({
					ok: true,
					json: async () => ({ object: "list", data: [{ id: "Llama-3.2-3B", object: "model" }] }),
				});

				const provider = new LemonadeChatModelProvider({
					get: async (k: string) => k === "lemonade.endpoints" ? JSON.stringify(endpoints) : undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");

				const infos = await provider.prepareLanguageModelChatInformation(
					{ silent: true },
					new vscode.CancellationTokenSource().token
				);
				assert.equal(infos.length, 1);
				assert.equal(infos[0].id, "node-17/Llama-3.2-3B");
				assert.equal(infos[0].name, "Llama-3.2-3B");
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
		});

		test("prepareLanguageModelChatInformation derives token budgets from recipe ctx_size and defaults", async () => {
			const endpoints: LemonadeEndpoint[] = [
				{ shortname: "node", url: "http://localhost:13305/api/v1" },
			];
			const originalFetch = global.fetch;
			const originalCtx = process.env["LEMONADE_CTX_SIZE"];
			try {
				delete process.env["LEMONADE_CTX_SIZE"];
				(global as unknown as Record<string, unknown>).fetch = async () => ({
					ok: true,
					json: async () => ({
						object: "list",
						data: [
							{ id: "big", object: "model", recipe_options: { ctx_size: 200000 } },
							{ id: "small", object: "model", recipe_options: { ctx_size: 32768 } },
							{ id: "invalid", object: "model", recipe_options: { ctx_size: 0 } },
							{ id: "none", object: "model" },
						],
					}),
				});

				const provider = new LemonadeChatModelProvider({
					get: async (k: string) => k === "lemonade.endpoints" ? JSON.stringify(endpoints) : undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");

				const infos = await provider.prepareLanguageModelChatInformation(
					{ silent: true },
					new vscode.CancellationTokenSource().token
				);
				const byId = Object.fromEntries(infos.map((i) => [i.id, i]));

				assert.equal(byId["node/big"].maxOutputTokens, 64000);
				assert.equal(byId["node/big"].maxInputTokens, 136000);

				assert.equal(byId["node/small"].maxOutputTokens, 16384);
				assert.equal(byId["node/small"].maxInputTokens, 16384);

				for (const id of ["node/invalid", "node/none"]) {
					assert.equal(byId[id].maxOutputTokens, 64000);
					assert.equal(byId[id].maxInputTokens, 64000);
				}
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
				if (originalCtx === undefined) {
					delete process.env["LEMONADE_CTX_SIZE"];
				} else {
					process.env["LEMONADE_CTX_SIZE"] = originalCtx;
				}
			}
		});

		test("prepareLanguageModelChatInformation applies LEMONADE_CTX_SIZE only to unresolved contexts", async () => {
			const endpoints: LemonadeEndpoint[] = [
				{ shortname: "node", url: "http://localhost:13305/api/v1" },
			];
			const originalFetch = global.fetch;
			const originalCtx = process.env["LEMONADE_CTX_SIZE"];
			try {
				process.env["LEMONADE_CTX_SIZE"] = "32768";
				(global as unknown as Record<string, unknown>).fetch = async (url: string) => ({
					ok: url.endsWith("/models"),
					json: async () => ({
						object: "list",
						data: [
							{ id: "configured", object: "model", recipe_options: { ctx_size: 8192 } },
							{ id: "auto", object: "model", recipe_options: { ctx_size: -1 }, context_length: 262144 },
							{ id: "cloud", object: "model", recipe: "cloud" },
						],
					}),
				});

				const provider = new LemonadeChatModelProvider({
					get: async (k: string) => k === "lemonade.endpoints" ? JSON.stringify(endpoints) : undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");

				const infos = await provider.prepareLanguageModelChatInformation(
					{ silent: true },
					new vscode.CancellationTokenSource().token
				);
				const byId = Object.fromEntries(infos.map((i) => [i.id, i]));

				assert.equal(byId["node/configured"].maxOutputTokens, 4096);
				assert.equal(byId["node/configured"].maxInputTokens, 4096);

				for (const id of ["node/auto", "node/cloud"]) {
					assert.equal(byId[id].maxOutputTokens, 16384);
					assert.equal(byId[id].maxInputTokens, 16384);
				}
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
				if (originalCtx === undefined) {
					delete process.env["LEMONADE_CTX_SIZE"];
				} else {
					process.env["LEMONADE_CTX_SIZE"] = originalCtx;
				}
			}
		});

		test("prepareLanguageModelChatInformation keeps input capacity for an auto-tuned small context", async () => {
			const originalFetch = global.fetch;
			const endpoints: LemonadeEndpoint[] = [
				{ shortname: "node", url: "http://localhost:13305/api/v1" },
			];
			try {
				(global as unknown as Record<string, unknown>).fetch = async (url: string) => ({
					ok: true,
					json: async () => {
						if (url.endsWith("/models")) {
							return { data: [{ id: "auto", object: "model", recipe_options: { ctx_size: -1 }, context_length: 262144 }] };
						}
						if (url.endsWith("/health")) { return { all_models_loaded: [] }; }
						if (url.endsWith("/models/auto/options")) { return { resolved_ctx_size: 8192 }; }
						throw new Error(`Unexpected URL ${url}`);
					},
				});
				const provider = new LemonadeChatModelProvider({
					get: async (k: string) => k === "lemonade.endpoints" ? JSON.stringify(endpoints) : undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");
				const infos = await provider.prepareLanguageModelChatInformation(
					{ silent: true }, new vscode.CancellationTokenSource().token
				);
				assert.equal(infos.length, 1);
				assert.equal(infos[0].maxInputTokens, 4096);
				assert.equal(infos[0].maxOutputTokens, 4096);
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
		});

		test("provideLanguageModelChatResponse keeps thinking IDs stable across deltas", async function () {
			const ThinkingPart = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
				| (new (...args: unknown[]) => object)
				| undefined;
			if (!ThinkingPart) {
				this.skip();
			}

			const originalFetch = global.fetch;
			try {
				const encoder = new TextEncoder();
				(global as unknown as Record<string, unknown>).fetch = async () => ({
					ok: true,
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":{\"text\":\"pondering\",\"id\":\"chunk-1\"}}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":{\"text\":\"\",\"id\":\"empty-marker\"}}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":{\"text\":\" more\",\"id\":\"chunk-2\"}}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"answer\"}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":{\"text\":\"later\",\"id\":\"chunk-3\"}}}]}\n\n"));
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						},
					}),
				});

				const provider = new LemonadeChatModelProvider({
					get: async () => undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");

				const parts: unknown[] = [];
				await provider.provideLanguageModelChatResponse(
					{
						id: "m",
						name: "m",
						family: "lemonade",
						version: "1.0.0",
						maxInputTokens: 1000,
						maxOutputTokens: 1000,
						capabilities: {},
					} as unknown as vscode.LanguageModelChatInformation,
					[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart("hi")], name: undefined }],
					{} as unknown as vscode.LanguageModelChatRequestHandleOptions,
					{ report: (p) => parts.push(p) },
					new vscode.CancellationTokenSource().token
				);

				const thinkingParts = parts.filter((part) => part instanceof ThinkingPart!) as Array<Record<string, unknown>>;
				assert.equal(thinkingParts.length, 3);
				assert.deepEqual(thinkingParts.map((part) => part["id"]), ["chunk-1", "chunk-1", "chunk-3"]);
				assert.deepEqual(thinkingParts.map((part) => part["value"]), ["pondering", " more", "later"]);
				const answer = parts.find((part) => part instanceof vscode.LanguageModelTextPart) as vscode.LanguageModelTextPart | undefined;
				assert.ok(answer);
				assert.equal(answer.value, "answer");
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
		});

		test("provideLanguageModelChatResponse sends a temperature only when VS Code asks for one", async () => {
			const originalFetch = global.fetch;
			const bodies: Record<string, unknown>[] = [];
			try {
				const encoder = new TextEncoder();
				(global as unknown as Record<string, unknown>).fetch = async (_url: string, init?: { body?: string }) => {
					bodies.push(JSON.parse(init?.body ?? "{}"));
					return {
						ok: true,
						body: new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\n"));
								controller.enqueue(encoder.encode("data: [DONE]\n\n"));
								controller.close();
							},
						}),
					};
				};

				const provider = new LemonadeChatModelProvider({
					get: async () => undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");
				const model = {
					id: "m",
					name: "m",
					family: "lemonade",
					version: "1.0.0",
					maxInputTokens: 1000,
					maxOutputTokens: 1000,
					capabilities: {},
				} as unknown as vscode.LanguageModelChatInformation;
				const messages = [{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart("hi")], name: undefined }];

				for (const options of [{}, { modelOptions: { temperature: 0.2 } }]) {
					await provider.provideLanguageModelChatResponse(
						model,
						messages,
						options as unknown as vscode.LanguageModelChatRequestHandleOptions,
						{ report: () => {} },
						new vscode.CancellationTokenSource().token
					);
				}

				assert.equal(bodies.length, 2);
				assert.ok(!("temperature" in bodies[0]), "no temperature unless VS Code asks for one");
				assert.equal(bodies[1].temperature, 0.2);
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
		});

		test("provideLanguageModelChatResponse assigns stable IDs to string reasoning deltas", async function () {
			const ThinkingPart = (vscode as unknown as Record<string, unknown>)["LanguageModelThinkingPart"] as
				| (new (...args: unknown[]) => object)
				| undefined;
			if (!ThinkingPart) {
				this.skip();
			}

			const originalFetch = global.fetch;
			try {
				const encoder = new TextEncoder();
				(global as unknown as Record<string, unknown>).fetch = async () => ({
					ok: true,
					body: new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"pondering\"}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\" more\"}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"answer\"}}]}\n\n"));
							controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"later\"}}]}\n\n"));
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						},
					}),
				});

				const provider = new LemonadeChatModelProvider({
					get: async () => undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");

				const runRequest = async (): Promise<unknown[]> => {
					const parts: unknown[] = [];
					await provider.provideLanguageModelChatResponse(
						{
							id: "m",
							name: "m",
							family: "lemonade",
							version: "1.0.0",
							maxInputTokens: 1000,
							maxOutputTokens: 1000,
							capabilities: {},
						} as unknown as vscode.LanguageModelChatInformation,
						[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart("hi")], name: undefined }],
						{} as unknown as vscode.LanguageModelChatRequestHandleOptions,
						{ report: (part) => parts.push(part) },
						new vscode.CancellationTokenSource().token
					);
					return parts.filter((part) => part instanceof ThinkingPart!);
				};

				const thinkingParts = await runRequest() as Array<Record<string, unknown>>;
				assert.equal(thinkingParts.length, 3);
				const [first, second, third] = thinkingParts.map((part) => part["id"]);
				assert.ok(typeof first === "string" && first.length > 0);
				assert.equal(second, first);
				assert.notEqual(third, first);

				// IDs must not repeat across requests (e.g. agent-mode tool-call rounds within one turn).
				const nextRequestParts = await runRequest() as Array<Record<string, unknown>>;
				assert.notEqual(nextRequestParts[0]["id"], first);
				assert.notEqual(nextRequestParts[0]["id"], third);
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
		});
	});

	suite("stats and usage report", () => {
		/**
		 * Run one chat request against a mocked stream serving the given SSE
		 * payloads; returns the reported parts and the parsed chat request body.
		 */
		async function runUsageRequest(ssePayloads: string[]): Promise<{ parts: unknown[]; body: Record<string, unknown> }> {
			const originalFetch = global.fetch;
			const bodies: string[] = [];
			try {
				const encoder = new TextEncoder();
				(global as unknown as Record<string, unknown>).fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
					bodies.push(String(init?.body));
					return {
						ok: true,
						body: new ReadableStream<Uint8Array>({
							start(controller) {
								for (const payload of ssePayloads) {
									controller.enqueue(encoder.encode(payload));
								}
								controller.close();
							},
						}),
						text: async () => "",
					};
				};

				const provider = new LemonadeChatModelProvider({
					get: async () => undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");

				const parts: unknown[] = [];
				await provider.provideLanguageModelChatResponse(
					{
						id: "m",
						name: "m",
						family: "lemonade",
						version: "1.0.0",
						maxInputTokens: 1000,
						maxOutputTokens: 1000,
						capabilities: {},
					} as unknown as vscode.LanguageModelChatInformation,
					[{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart("usage")], name: undefined }],
					{} as unknown as vscode.LanguageModelChatRequestHandleOptions,
					{ report: (p) => parts.push(p) },
					new vscode.CancellationTokenSource().token
				);
				return { parts, body: JSON.parse(bodies[0]) as Record<string, unknown> };
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
		}

		test("sends stream_options include_usage and reports a usage data part", async () => {
			const DataPart = (vscode as unknown as Record<string, unknown>)["LanguageModelDataPart"] as
				| (new (...args: unknown[]) => { data: Uint8Array; mimeType: string })
				| undefined;
			if (!DataPart) { return; } // older VS Code runtimes have no data parts

			const { parts, body } = await runUsageRequest([
				"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
				"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,\"total_tokens\":15}}\n\n",
				"data: [DONE]\n\n",
			]);

			// The request body must ask for usage in the stream.
			assert.deepEqual(body["stream_options"], { include_usage: true }, "must send stream_options.include_usage");

			// A usage data part must be reported with the token counts.
			const usagePart = parts.find((p) => p instanceof DataPart! && (p as InstanceType<typeof DataPart>).mimeType === "usage") as InstanceType<typeof DataPart> | undefined;
			assert.ok(usagePart, "expected a usage data part");
			assert.deepEqual(JSON.parse(new TextDecoder().decode(usagePart!.data)), {
				prompt_tokens: 10,
				completion_tokens: 5,
				total_tokens: 15,
			});
		});

		test("does not report a usage part when the server returns no token counts", async () => {
			const DataPart = (vscode as unknown as Record<string, unknown>)["LanguageModelDataPart"] as
				| (new (...args: unknown[]) => { mimeType: string })
				| undefined;
			if (!DataPart) { return; }

			const { parts } = await runUsageRequest([
				"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
				"data: {\"choices\":[],\"usage\":{}}\n\n",
				"data: [DONE]\n\n",
			]);

			const usagePart = parts.find((p) => p instanceof DataPart! && (p as InstanceType<typeof DataPart>).mimeType === "usage");
			assert.ok(!usagePart, "no usage part expected when counts are empty");
		});
	});

	suite("utils/convertMessages", () => {
		test("maps user/assistant text", () => {
			const messages: vscode.LanguageModelChatMessage[] = [
				{
					role: vscode.LanguageModelChatMessageRole.User,
					content: [new vscode.LanguageModelTextPart("hi")],
					name: undefined,
				},
				{
					role: vscode.LanguageModelChatMessageRole.Assistant,
					content: [new vscode.LanguageModelTextPart("hello")],
					name: undefined,
				},
			];
			const out = convertMessages(messages) as ConvertedMessage[];
			assert.deepEqual(out, [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "hello" },
			]);
		});

		test("maps tool calls and results", () => {
			const toolCall = new vscode.LanguageModelToolCallPart("abc", "toolA", { foo: 1 });
			const toolResult = new vscode.LanguageModelToolResultPart("abc", [new vscode.LanguageModelTextPart("result")]);
			const messages: vscode.LanguageModelChatMessage[] = [
				{ role: vscode.LanguageModelChatMessageRole.Assistant, content: [toolCall], name: undefined },
				{ role: vscode.LanguageModelChatMessageRole.Assistant, content: [toolResult], name: undefined },
			];
			const out = convertMessages(messages) as ConvertedMessage[];
			const hasToolCalls = out.some((m: ConvertedMessage) => Array.isArray(m.tool_calls));
			const hasToolMsg = out.some((m: ConvertedMessage) => m.role === "tool");
			assert.ok(hasToolCalls && hasToolMsg);
		});

		test("handles mixed text + tool calls in one assistant message", () => {
			const toolCall = new vscode.LanguageModelToolCallPart("call1", "search", { q: "hello" });
			const msg: vscode.LanguageModelChatMessage = {
				role: vscode.LanguageModelChatMessageRole.Assistant,
				content: [
					new vscode.LanguageModelTextPart("before "),
					toolCall,
					new vscode.LanguageModelTextPart(" after"),
				],
				name: undefined,
			};
			const out = convertMessages([msg]) as ConvertedMessage[];
			assert.equal(out.length, 1);
			assert.equal(out[0].role, "assistant");
			assert.ok(out[0].content?.includes("before"));
			assert.ok(out[0].content?.includes("after"));
			assert.ok(Array.isArray(out[0].tool_calls) && out[0].tool_calls.length === 1);
			assert.equal(out[0].tool_calls?.[0].function.name, "search");
		});

		test("handles multimodal image data parts in user messages", () => {
			const fakeImageData = Buffer.from("fake-image-bytes");
			const fakeDataPart = {
				data: fakeImageData,
				mimeType: "image/png",
			};

			assert.ok(isDataPart(fakeDataPart));
			const base64 = dataPartToBase64(fakeDataPart);
			assert.equal(base64, fakeImageData.toString("base64"));

			const msg = {
				role: vscode.LanguageModelChatMessageRole.User,
				content: [
					new vscode.LanguageModelTextPart("What is in this image?"),
					fakeDataPart as unknown as vscode.LanguageModelTextPart,
				],
				name: undefined,
			};

			const out = convertMessages([msg]);
			assert.equal(out.length, 1);
			assert.equal(out[0].role, "user");
			assert.ok(Array.isArray(out[0].content));
			const contentParts = out[0].content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
			assert.equal(contentParts.length, 2);
			assert.equal(contentParts[0].type, "text");
			assert.equal(contentParts[0].text, "What is in this image?");
			assert.equal(contentParts[1].type, "image_url");
			assert.equal(contentParts[1].image_url?.url, `data:image/png;base64,${fakeImageData.toString("base64")}`);
		});

		test("skips cache_control and non-image data parts in convertMessages", () => {
			const cacheControlPart = {
				data: Buffer.from("cache"),
				mimeType: "cache_control",
			};
			const textDataPart = {
				data: Buffer.from("some text"),
				mimeType: "text/plain",
			};
			const untypedDataPart = {
				data: Buffer.from("raw data"),
			};

			assert.ok(!isImageDataPart(cacheControlPart));
			assert.ok(!isImageDataPart(textDataPart));
			assert.ok(!isImageDataPart(untypedDataPart));

			const msg = {
				role: vscode.LanguageModelChatMessageRole.User,
				content: [
					new vscode.LanguageModelTextPart("Hello"),
					cacheControlPart as unknown as vscode.LanguageModelTextPart,
					textDataPart as unknown as vscode.LanguageModelTextPart,
					untypedDataPart as unknown as vscode.LanguageModelTextPart,
				],
				name: undefined,
			};

			const out = convertMessages([msg], true);
			assert.equal(out.length, 1);
			assert.equal(out[0].role, "user");
			assert.equal(typeof out[0].content, "string");
			assert.equal(out[0].content, "Hello");
		});

		test("never attaches image_url to assistant or system messages", () => {
			const fakeImageData = Buffer.from("fake-image-bytes");
			const fakeImagePart = {
				data: fakeImageData,
				mimeType: "image/png",
			};

			const assistantMsg = {
				role: vscode.LanguageModelChatMessageRole.Assistant,
				content: [
					new vscode.LanguageModelTextPart("Assistant response"),
					fakeImagePart as unknown as vscode.LanguageModelTextPart,
				],
				name: undefined,
			};
			const systemMsg = {
				role: vscode.LanguageModelChatMessageRole.User - 999, // maps to system
				content: [
					new vscode.LanguageModelTextPart("System prompt"),
					fakeImagePart as unknown as vscode.LanguageModelTextPart,
				],
				name: undefined,
			};

			const out = convertMessages([assistantMsg, systemMsg]);
			for (const m of out) {
				assert.ok(m.role !== "user");
				assert.equal(typeof m.content, "string");
			}
		});

		test("isVisionModel detects unambiguous vision models and ignores generic instruct models", () => {
			assert.ok(isVisionModel({ id: "qwen2.5-vl-7b-instruct" } as unknown as LemonadeModel));
			assert.ok(isVisionModel({ id: "llava-v1.6-34b" } as unknown as LemonadeModel));
			assert.ok(isVisionModel({ id: "pixtral-12b" } as unknown as LemonadeModel));
			assert.ok(isVisionModel({ id: "some-model", labels: ["vision"] } as unknown as LemonadeModel));
			assert.ok(isVisionModel({ id: "custom", mmproj: "mmproj.gguf" } as unknown as LemonadeModel));

			// Verify gemma instruct model is NOT matched by name heuristic
			assert.ok(!isVisionModel({ id: "gemma-2-9b-it" } as unknown as LemonadeModel));
			assert.ok(!isVisionModel({ id: "gemma-2-27b-it" } as unknown as LemonadeModel));
			assert.ok(!isVisionModel({ id: "llama-3.1-8b-instruct" } as unknown as LemonadeModel));
		});
	});

	suite("utils/tools", () => {
		test("convertTools returns function tool definitions", () => {
			const out = convertTools({
				tools: [
					{
						name: "do_something",
						description: "Does something",
						inputSchema: { type: "object", properties: { x: { type: "number" } }, additionalProperties: false },
					},
				],
			} satisfies vscode.LanguageModelChatRequestHandleOptions);

			assert.ok(out);
			assert.equal(out.tool_choice, "auto");
			assert.ok(Array.isArray(out.tools) && out.tools[0].type === "function");
			assert.equal(out.tools[0].function.name, "do_something");
		});

		test("convertTools respects ToolMode.Required for single tool", () => {
			const out = convertTools({
				toolMode: vscode.LanguageModelChatToolMode.Required,
				tools: [
					{
						name: "only_tool",
						description: "Only tool",
						inputSchema: {},
					},
				],
			} satisfies vscode.LanguageModelChatRequestHandleOptions);
			assert.deepEqual(out.tool_choice, { type: "function", function: { name: "only_tool" } });
		});

	test("validateTools rejects invalid names", () => {
		const badTools: vscode.LanguageModelChatTool[] = [
			{ name: "bad name!", description: "", inputSchema: {} },
		];
		assert.throws(() => validateTools(badTools));
	});
	});

	suite("utils/validation", () => {
		test("validateRequest enforces tool result pairing", () => {
			const callId = "xyz";
			const toolCall = new vscode.LanguageModelToolCallPart(callId, "toolA", { q: 1 });
			const toolRes = new vscode.LanguageModelToolResultPart(callId, [new vscode.LanguageModelTextPart("ok")]);
			const valid: vscode.LanguageModelChatMessage[] = [
				{ role: vscode.LanguageModelChatMessageRole.Assistant, content: [toolCall], name: undefined },
				{ role: vscode.LanguageModelChatMessageRole.User, content: [toolRes], name: undefined },
			];
			assert.doesNotThrow(() => validateRequest(valid));

			const invalid: vscode.LanguageModelChatMessage[] = [
				{ role: vscode.LanguageModelChatMessageRole.Assistant, content: [toolCall], name: undefined },
				{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart("missing")], name: undefined },
			];
			assert.throws(() => validateRequest(invalid));
		});
	});

	suite("utils/json", () => {
		test("tryParseJSONObject handles valid and invalid JSON", () => {
			assert.deepEqual(tryParseJSONObject("{\"a\":1}"), { ok: true, value: { a: 1 } });
			assert.deepEqual(tryParseJSONObject("[1,2,3]"), { ok: false });
			assert.deepEqual(tryParseJSONObject("not json"), { ok: false });
		});
	});

	suite("loopGuard", () => {
		type Msg = OpenAIChatMessage;
		const round = (id: string, name: string, args: string, result: string): Msg[] => [
			{ role: "assistant", tool_calls: [{ id, type: "function", function: { name, arguments: args } }] },
			{ role: "tool", tool_call_id: id, content: result },
		];
		const terminal = (n: number, result = ""): Msg[] =>
			Array.from({ length: n }, (_, i) => round(`c${i}`, "get_terminal_output", "{\"id\":\"t1\"}", result)).flat();

		test("counts identical tool rounds at the end, ignoring call ids", () => {
			const msgs: Msg[] = [{ role: "user", content: "build it" }, ...round("a", "run_in_terminal", "{}", "started"), ...terminal(4)];
			assert.deepEqual(countRepeatedToolRounds(msgs), { repeats: 4, tools: ["get_terminal_output"] });
		});

		test("a changed result or argument ends the run", () => {
			const changedResult: Msg[] = [...terminal(3, "compiling"), ...terminal(2, "done")];
			assert.equal(countRepeatedToolRounds(changedResult)?.repeats, 2);
			const changedArgs: Msg[] = [...terminal(3), ...round("x", "get_terminal_output", "{\"id\":\"t2\"}", "")];
			assert.equal(countRepeatedToolRounds(changedArgs)?.repeats, 1);
		});

		test("a new user message resets the count", () => {
			assert.equal(countRepeatedToolRounds([...terminal(12), { role: "user", content: "continue" }]), undefined);
			assert.equal(countRepeatedToolRounds([...terminal(12), { role: "user", content: "continue" }, ...terminal(2)])?.repeats, 2);
		});

		test("rounds with parallel calls compare every call and result", () => {
			const parallel = (i: number, b: string): Msg[] => [
				{ role: "assistant", tool_calls: [
					{ id: `a${i}`, type: "function", function: { name: "read_file", arguments: "{\"f\":\"a\"}" } },
					{ id: `b${i}`, type: "function", function: { name: "read_file", arguments: "{\"f\":\"b\"}" } },
				] },
				{ role: "tool", tool_call_id: `a${i}`, content: "A" },
				{ role: "tool", tool_call_id: `b${i}`, content: b },
			];
			assert.equal(countRepeatedToolRounds([...parallel(0, "B"), ...parallel(1, "B"), ...parallel(2, "B")])?.repeats, 3);
			assert.equal(countRepeatedToolRounds([...parallel(0, "B"), ...parallel(1, "B2"), ...parallel(2, "B2")])?.repeats, 2);
		});

		test("tells the model at the limit and stops at twice the limit", () => {
			const at = (repeats: number) => loopGuardAction({ repeats, tools: ["t"] }, 10);
			assert.deepEqual([at(9), at(10), at(19), at(20)], ["none", "nudge", "nudge", "stop"]);
			assert.equal(loopGuardAction({ repeats: 50, tools: ["t"] }, 0), "none");
			assert.equal(loopGuardAction(undefined, 10), "none");
		});

		test("the note is added to a copy of the latest tool result only", () => {
			const msgs = terminal(3, "still running");
			const before = JSON.stringify(msgs);
			const out = addLoopNudge(msgs, { repeats: 3, tools: ["get_terminal_output"] });
			assert.equal(JSON.stringify(msgs), before, "the input must not change");
			assert.deepEqual(out.slice(0, -1), msgs.slice(0, -1));
			const last = out[out.length - 1];
			assert.equal(last.role, "tool");
			assert.equal(last.tool_call_id, "c2");
			assert.match(String(last.content), /^still running\n\n\[Lemonade loop guard\].*`get_terminal_output` 3 times/);
		});

		test("a limit of 1 counts as 2", async () => {
			const config = vscode.workspace.getConfiguration("lemonade");
			try {
				await config.update("loopGuard", 1, vscode.ConfigurationTarget.Global);
				assert.equal(resolveLoopGuardRepeats(), 2);
			} finally {
				await config.update("loopGuard", undefined, vscode.ConfigurationTarget.Global);
			}
		});

		/** Send a conversation ending in `rounds` identical tool rounds; returns what was sent and shown. */
		const send = async (rounds: number) => {
			const originalFetch = global.fetch;
			const bodies: { messages: Msg[] }[] = [];
			(global as unknown as Record<string, unknown>).fetch = async (_url: string, init?: { body?: string }) => {
				bodies.push(JSON.parse(init?.body ?? "{}"));
				throw new Error("test stops here");
			};
			const call = (i: number) => new vscode.LanguageModelToolCallPart(`c${i}`, "get_terminal_output", { id: "t1" });
			const result = (i: number) => new vscode.LanguageModelToolResultPart(`c${i}`, [new vscode.LanguageModelTextPart("")]);
			const messages: vscode.LanguageModelChatMessage[] = [
				{ role: vscode.LanguageModelChatMessageRole.User, content: [new vscode.LanguageModelTextPart("wait for the build")], name: undefined },
			];
			for (let i = 0; i < rounds; i++) {
				messages.push({ role: vscode.LanguageModelChatMessageRole.Assistant, content: [call(i)], name: undefined });
				messages.push({ role: vscode.LanguageModelChatMessageRole.User, content: [result(i)], name: undefined });
			}
			const parts: unknown[] = [];
			try {
				const provider = new LemonadeChatModelProvider({
					get: async () => undefined,
					store: async () => {},
					delete: async () => {},
					onDidChange: (_listener: unknown) => ({ dispose() {} }),
				} as unknown as vscode.SecretStorage, "test/test");
				await provider.provideLanguageModelChatResponse(
					{ id: "m", name: "m", family: "lemonade", version: "1.0.0", maxInputTokens: 100000, maxOutputTokens: 1000, capabilities: {} } as unknown as vscode.LanguageModelChatInformation,
					messages,
					{} as unknown as vscode.LanguageModelChatRequestHandleOptions,
					{ report: (p) => parts.push(p) },
					new vscode.CancellationTokenSource().token
				).catch((e: Error) => assert.match(e.message, /test stops here/));
			} finally {
				(global as unknown as Record<string, unknown>).fetch = originalFetch;
			}
			const text = parts.filter((p) => p instanceof vscode.LanguageModelTextPart).map((p) => (p as vscode.LanguageModelTextPart).value).join("");
			return { bodies, text };
		};

		test("a request at the limit is sent with the note", async () => {
			const { bodies, text } = await send(DEFAULT_LOOP_GUARD_REPEATS);
			assert.equal(bodies.length, 1);
			const sent = bodies[0].messages;
			assert.match(String(sent[sent.length - 1].content), /\[Lemonade loop guard\]/);
			assert.equal(sent.filter((m) => String(m.content).includes("loop guard")).length, 1);
			assert.equal(text, "");
		});

		test("a request below the limit is sent unchanged", async () => {
			const { bodies } = await send(DEFAULT_LOOP_GUARD_REPEATS - 1);
			assert.equal(bodies.length, 1);
			assert.ok(!JSON.stringify(bodies[0]).includes("loop guard"));
		});

		test("a request at twice the limit never reaches the server", async () => {
			const { bodies, text } = await send(DEFAULT_LOOP_GUARD_REPEATS * 2);
			assert.equal(bodies.length, 0, "no request may reach the server");
			assert.match(text, /Lemonade stopped this request/);
			assert.match(text, /get_terminal_output/);
		});
	});
});
