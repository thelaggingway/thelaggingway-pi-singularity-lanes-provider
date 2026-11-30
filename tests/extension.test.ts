/**
 * Behavioral tests for the Singularity Reserved Lanes provider: runs index.ts
 * against a stubbed ExtensionAPI and a mocked fetch. Run with: bun test
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import extension, { mergeLiveModels } from "../index.ts";

function makePiStub() {
  const registrations: { id: string; config: any }[] = [];
  const handlers = new Map<string, Function>();
  return {
    registrations,
    handlers,
    registerProvider(id: string, config: any) {
      registrations.push({ id, config });
    },
    on(event: string, handler: Function) {
      handlers.set(event, handler);
    },
  };
}

const ctx = (apiKey: string | undefined) => ({ modelRegistry: { getApiKeyForProvider: async () => apiKey } });

let realFetch: typeof globalThis.fetch;
let requests: { url: string; auth: string | null }[];

beforeEach(() => {
  realFetch = globalThis.fetch;
  requests = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return new Response(
      JSON.stringify({
        object: "list",
        data: [
          { id: "deepseek-ai/DeepSeek-V4.1-Flash", object: "model", max_input_tokens: 1048576 },
          { id: "deepseek-ai/DeepSeek-V4-Flash-0731", object: "model" },
          { id: "deepseek-ai/DeepSeek-V5-Flash", object: "model", max_input_tokens: 500000 },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("registers the lane gateway with its own key and the probed V4.1 thinking levels", () => {
  const pi = makePiStub();
  extension(pi as any);

  expect(pi.registrations).toHaveLength(1);
  const { id, config } = pi.registrations[0];
  expect(id).toBe("singularity-lanes");
  expect(config.baseUrl).toBe("https://api.singularityapi.tech/v1");
  expect(config.apiKey).toBe("$SINGULARITY_LANES_API_KEY");
  expect(config.api).toBe("openai-completions");

  const flash = config.models.find((m: any) => m.id === "deepseek-ai/DeepSeek-V4.1-Flash");
  // 2026-11-30 lane probe: the gateway allows only none/high/max; off sends no effort.
  expect(flash.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" });
  expect(flash.thinkingLevelMap.off).toBeUndefined();
  expect(flash.input).toEqual(["text", "image"]);
  // Hourly billing: per-token cost must be zero, not the pay-per-token API's price.
  for (const m of config.models) expect(m.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("adds models the lane lists but the curated catalog lacks, keeping curated entries", async () => {
  const pi = makePiStub();
  extension(pi as any);
  await pi.handlers.get("session_start")!({}, ctx("sk-sing-test"));

  expect(requests).toEqual([{ url: "https://api.singularityapi.tech/v1/models", auth: "Bearer sk-sing-test" }]);
  expect(pi.registrations).toHaveLength(2);
  const models = pi.registrations[1].config.models;
  expect(models.map((m: any) => m.id)).toEqual([
    "deepseek-ai/DeepSeek-V4.1-Flash",
    "deepseek-ai/DeepSeek-V4-Flash-0731",
    "deepseek-ai/DeepSeek-V5-Flash",
  ]);
  const added = models[2];
  expect(added).toMatchObject({ reasoning: false, input: ["text"], contextWindow: 500000, maxTokens: 8192 });
  // Listed without max_input_tokens and uncurated → small guessed context, not 1M.
  expect(mergeLiveModels([{ id: "x/Unknown" }], [])[0]).toMatchObject({ contextWindow: 128000, maxTokens: 8192 });
  expect(models[0].thinkingLevelMap.max).toBe("max");
});

test("does nothing on session start without a key", async () => {
  const pi = makePiStub();
  extension(pi as any);
  await pi.handlers.get("session_start")!({}, ctx(undefined));
  expect(requests).toHaveLength(0);
  expect(pi.registrations).toHaveLength(1);
});
