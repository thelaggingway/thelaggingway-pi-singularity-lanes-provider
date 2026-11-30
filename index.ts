/**
 * Singularity Reserved Lanes provider extension for pi.
 *
 * Registers Singularity's reserved-lane gateway (api.singularityapi.tech) as
 * the `singularity-lanes` provider. This is a separate product from the
 * pay-per-token SingularityAPI (api.singularityapi.dev, `pi-singularity-provider`):
 * a different host, a different key (sk-sing-...), and hourly billing, so
 * neither key works on the other host.
 *
 * Billing is per booked lane-hour, not per token, so every model costs $0 here.
 * Chat requests only succeed during an hour you booked at
 * app.singularityapi.tech; outside it the gateway answers 403
 * "No active lane reservation for this key", which pi shows as-is.
 *
 * Models: models.json is the curated catalog (limits, reasoning levels,
 * compat). On session start the extension also reads GET /v1/models, which
 * works without a reservation, and registers any model the lane lists that the
 * curated catalog does not know: text-only, no reasoning, and small guessed
 * limits (128k context unless the list gives one, 8k output) until curated.
 *
 * Usage:
 *   export SINGULARITY_LANES_API_KEY=sk-sing-...
 *   # or in ~/.pi/agent/auth.json: "singularity-lanes": { "type": "api_key", "key": "sk-sing-..." }
 *   pi -e /path/to/pi-singularity-lanes-provider
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import modelsData from "./models.json" with { type: "json" };
import { lanesCommand, laneTimer } from "./booking.ts";

const PROVIDER_ID = "singularity-lanes";
const BASE_URL = "https://api.singularityapi.tech/v1";
const API_KEY_REF = "$SINGULARITY_LANES_API_KEY";
// GET /v1/models gives no output limit and not always an input limit, so an
// uncurated model gets small guesses that keep requests well inside any
// plausible limit. Curate the real values in models.json after probing it.
const FALLBACK_CONTEXT_WINDOW = 128000;
const FALLBACK_MAX_TOKENS = 8192;

interface LaneModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: Record<string, string | null>;
  compat?: Record<string, unknown>;
}

const curatedModels = modelsData as LaneModel[];

/** A model the lane lists but models.json does not curate: text-only, no reasoning, no cost, guessed limits. */
function defaultModel(id: string, maxInputTokens?: number): LaneModel {
  return {
    id,
    name: `${id.split("/").pop()} (Lane)`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: maxInputTokens ?? FALLBACK_CONTEXT_WINDOW,
    maxTokens: FALLBACK_MAX_TOKENS,
    compat: { maxTokensField: "max_completion_tokens", supportsDeveloperRole: false, supportsStore: false },
  };
}

/** Curated models first, then any live-listed model the curation does not know. */
export function mergeLiveModels(live: { id: string; max_input_tokens?: number }[], curated: LaneModel[]): LaneModel[] {
  const known = new Set(curated.map((m) => m.id));
  const extras = live.filter((m) => m?.id && !known.has(m.id)).map((m) => defaultModel(m.id, m.max_input_tokens));
  return [...curated, ...extras];
}

async function fetchLiveModels(apiKey: string, signal: AbortSignal): Promise<{ id: string; max_input_tokens?: number }[] | null> {
  try {
    const response = await fetch(`${BASE_URL}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: { id: string; max_input_tokens?: number }[] };
    return Array.isArray(body.data) ? body.data : null;
  } catch {
    return null;
  }
}

let revalidateAbort: AbortController | null = null;

export default function (pi: ExtensionAPI) {
  const register = (models: LaneModel[]) =>
    pi.registerProvider(PROVIDER_ID, {
      baseUrl: BASE_URL,
      apiKey: API_KEY_REF,
      api: "openai-completions",
      models,
    });

  register(curatedModels);

  pi.on("session_start", async (_event, ctx) => {
    // Footer countdown for the current lane reservation (needs the booking token).
    if (ctx.hasUI) laneTimer.start(ctx.ui);
    revalidateAbort?.abort();
    revalidateAbort = new AbortController();
    const signal = revalidateAbort.signal;
    const apiKey = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID);
    if (!apiKey) return;
    const live = await fetchLiveModels(apiKey, signal);
    if (!live || signal.aborted) return;
    const merged = mergeLiveModels(live, curatedModels);
    if (merged.length > curatedModels.length) register(merged);
  });

  pi.on("session_shutdown", () => {
    revalidateAbort?.abort();
    laneTimer.stop();
  });

  // /lanes — check availability and book or cancel lanes (booking API, agent token).
  pi.registerCommand("lanes", {
    description: "Singularity lanes: /lanes status | slots [YYYY-MM-DD] | reservations [all] | book now <hours> [lanes] | book <YYYY-MM-DDTHH:MM> <hours> [lanes] | cancel <id>",
    getArgumentCompletions: (prefix) => {
      const subs = ["status", "slots", "reservations", "book", "cancel"].filter((s) => s.startsWith(prefix));
      return subs.length ? subs.map((s) => ({ value: s, label: s })) : null;
    },
    handler: async (args, ctx) => lanesCommand(args, ctx),
  });
}
