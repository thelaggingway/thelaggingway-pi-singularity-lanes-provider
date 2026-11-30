/**
 * Behavioral tests for the Singularity Reserved Lanes provider: runs index.ts
 * against a stubbed ExtensionAPI and a mocked fetch. Run with: bun test
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import extension, { mergeLiveModels } from "../index.ts";

function makePiStub() {
  const registrations: { id: string; config: any }[] = [];
  const handlers = new Map<string, Function>();
  const commands = new Map<string, any>();
  return {
    registrations,
    handlers,
    commands,
    registerCommand(name: string, options: any) {
      commands.set(name, options);
    },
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

// ─── /lanes booking command ──────────────────────────────────────────────────

const H = 3600_000;
const START = new Date(Date.UTC(2026, 11, 1, 5, 0)); // slots start on the UTC hour
// START as the user types it: local wall-clock time (10:30 in IST, 05:00 in UTC).
const pad = (n: number) => String(n).padStart(2, "0");
const LOCAL_START = `${START.getFullYear()}-${pad(START.getMonth() + 1)}-${pad(START.getDate())}T${pad(START.getHours())}:${pad(START.getMinutes())}`;
const slot = (offsetH: number, extra: Record<string, unknown> = {}) => {
  const at = new Date(START.getTime() + offsetH * H);
  return {
    slot_id: `slot_${at.toISOString()}`,
    starts_at: at.toISOString(),
    ends_at: new Date(at.getTime() + H).toISOString(),
    open_lanes: 10,
    my_lanes: 0,
    lane_per_hour_usd: "0.200000000000",
    ...extra,
  };
};

function bookingCtx(confirmAnswer: boolean) {
  const notes: { message: string; type?: string }[] = [];
  const confirms: string[] = [];
  return {
    notes,
    confirms,
    hasUI: true,
    modelRegistry: { getApiKeyForProvider: async () => undefined },
    ui: {
      notify: (message: string, type?: string) => notes.push({ message, type }),
      confirm: async (_title: string, message: string) => {
        confirms.push(message);
        return confirmAnswer;
      },
    },
  };
}

function mockBookingApi(opts: { me?: any; slots?: any[]; post?: (body: any, attempt: number) => Response | Error }) {
  const posts: any[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (u.pathname === "/api/v1/me") {
      return json(opts.me ?? { balance_usd: "4.600000000000", token: { scopes: ["book", "read"], daily_cap_usd: "2.000000000000", spent_today_usd: "0.000000000000", max_lanes: 2 } });
    }
    if (u.pathname === "/api/v1/slots") return json({ slots: opts.slots ?? [] });
    if (u.pathname === "/api/v1/reservations" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      const r = opts.post!(body, posts.length);
      if (r instanceof Error) throw r;
      return r;
    }
    return json({ error: { code: "not_found", message: "unmocked" } }, 404);
  }) as any;
  return posts;
}

async function runLanes(args: string, ctx: any) {
  const pi = makePiStub();
  extension(pi as any);
  await pi.commands.get("lanes").handler(args, ctx);
}

test("/lanes book resolves local hours to slots, confirms the price, and books with one idempotency key", async () => {
  process.env.SINGULARITY_LANE_AGENT_TOKEN = "sk-lane-test";
  // Hour 2 is first-lane-free and the account holds no lane there: 2 lanes × 3 h × $0.20 − $0.20 = $1.00.
  const slots = [slot(0), slot(1), slot(2, { first_lane_free: true }), slot(3)];
  const posts = mockBookingApi({
    slots,
    // First attempt fails on the network; the retry must reuse the same key.
    post: (body, attempt) =>
      attempt === 1
        ? new Error("socket hang up")
        : new Response(JSON.stringify({ reservations: [{ reservation_id: "rsv_1", starts_at: slots[0].starts_at, ends_at: slots[0].ends_at, lanes: 2, total_usd: "0.400000000000" }], total_usd: "1.000000000000", replayed: false }), { status: 201 }),
  });
  const ctx = bookingCtx(true);
  await runLanes(`book ${LOCAL_START} 3 2`, ctx);

  expect(ctx.confirms).toHaveLength(1);
  expect(ctx.confirms[0]).toContain("2 lane(s) × 3 h · $1.00");
  expect(ctx.confirms[0]).toContain("UTC");
  expect(posts).toHaveLength(2);
  expect(posts[0].slot_ids).toEqual([slots[0].slot_id, slots[1].slot_id, slots[2].slot_id]);
  expect(posts[0].lanes).toBe(2);
  expect(posts[0].idempotency_key).toMatch(/^pi-lanes-/);
  expect(posts[1].idempotency_key).toBe(posts[0].idempotency_key);
  expect(ctx.notes.at(-1)!.message).toContain("rsv_1");
  expect(ctx.notes.at(-1)!.message).toContain("Charged $1.00");
});

test("/lanes book sends nothing when the user declines or the cost exceeds the token's cap", async () => {
  process.env.SINGULARITY_LANE_AGENT_TOKEN = "sk-lane-test";
  const local = LOCAL_START;

  const declinedPosts = mockBookingApi({ slots: [slot(0)], post: () => new Response("{}", { status: 201 }) });
  const declined = bookingCtx(false);
  await runLanes(`book ${local} 1`, declined);
  expect(declinedPosts).toHaveLength(0);
  expect(declined.notes.at(-1)!.message).toContain("nothing was booked");

  // $0.10 of the $2 cap left; one lane-hour costs $0.20 → refused before any dialog.
  const capPosts = mockBookingApi({
    slots: [slot(0)],
    me: { balance_usd: "4.6", token: { scopes: ["book"], daily_cap_usd: "2.0", spent_today_usd: "1.9", max_lanes: 2 } },
    post: () => new Response("{}", { status: 201 }),
  });
  const capped = bookingCtx(true);
  await runLanes(`book ${local} 1`, capped);
  expect(capPosts).toHaveLength(0);
  expect(capped.confirms).toHaveLength(0);
  expect(capped.notes.at(-1)!.message).toContain("daily cap has $0.10 left");
});

test("/lanes book rejects a local start that is not a UTC hour, naming the local minute", async () => {
  process.env.SINGULARITY_LANE_AGENT_TOKEN = "sk-lane-test";
  const posts = mockBookingApi({ slots: [slot(0)], post: () => new Response("{}", { status: 201 }) });
  const ctx = bookingCtx(true);
  const off = new Date(START.getTime() + 15 * 60_000);
  await runLanes(`book ${off.getFullYear()}-${pad(off.getMonth() + 1)}-${pad(off.getDate())}T${pad(off.getHours())}:${pad(off.getMinutes())} 1`, ctx);
  expect(posts).toHaveLength(0);
  const minute = pad((((-START.getTimezoneOffset()) % 60) + 60) % 60);
  expect(ctx.notes.at(-1)!.message).toContain(`:${minute} past the hour`);
});

test("/lanes book now reports the API's error code and message verbatim", async () => {
  process.env.SINGULARITY_LANE_AGENT_TOKEN = "sk-lane-test";
  const now = new Date();
  const current = { ...slot(0), starts_at: new Date(now.getTime() - 10 * 60_000).toISOString() };
  const posts = mockBookingApi({
    slots: [current],
    post: () => new Response(JSON.stringify({ error: { code: "conflict", message: "The lane is offline right now." } }), { status: 409 }),
  });
  const ctx = bookingCtx(true);
  await runLanes("book now 1", ctx);
  expect(posts[0]).toMatchObject({ start: "now", hours: 1, lanes: 1 });
  expect(ctx.notes.at(-1)!.message).toBe("Booking failed: conflict: The lane is offline right now.");
});

// ─── Footer countdown ────────────────────────────────────────────────────────

import { laneTimer, laneWindow, laneStatusText } from "../booking.ts";

const rsv = (startMs: number, endMs: number, extra: Record<string, unknown> = {}) => ({
  reservation_id: `rsv_${startMs}`,
  starts_at: new Date(startMs).toISOString(),
  ends_at: new Date(endMs).toISOString(),
  lanes: 1,
  total_usd: "0.2",
  ...extra,
});

test("lane window chains back-to-back hours and skips cancelled or finished ones", () => {
  const t0 = Date.UTC(2026, 11, 1, 5, 0);
  const now = t0 + 10 * 60_000;
  // A start-now hour (05:00:00–06:00:00) followed by two clock hours, then a gap, then a later hour.
  const list = [rsv(t0 + 3 * H, t0 + 4 * H), rsv(t0 + H, t0 + 2 * H), rsv(t0, t0 + H), rsv(t0 + 2 * H - 60_000, t0 + 3 * H - 60_000), rsv(t0 - 2 * H, t0 - H)];
  expect(laneWindow(list as any, now)).toEqual({ activeUntil: t0 + 3 * H - 60_000 });
  expect(laneWindow([rsv(t0, t0 + H, { cancelled_at: "x" }), rsv(t0 + 3 * H, t0 + 4 * H)] as any, now)).toEqual({ nextStart: t0 + 3 * H });
  expect(laneWindow([], now)).toEqual({ nextStart: undefined });
});

test("footer text counts down mm:ss, warns under 5 minutes, and shows the next lane within a day", () => {
  const t0 = Date.UTC(2026, 11, 1, 5, 0);
  expect(laneStatusText({ activeUntil: t0 + 42 * 60_000 + 10_000 }, t0)).toMatch(/^Lane 42:10 left \(until \d\d:\d\d\)$/);
  expect(laneStatusText({ activeUntil: t0 + 4 * 60_000 + 5_000 }, t0)).toMatch(/^⚠ Lane 4:05 left/);
  expect(laneStatusText({ activeUntil: t0 + 95 * 60_000 }, t0)).toMatch(/^Lane 95:00 left/);
  expect(laneStatusText({ nextStart: t0 + 3 * H + 12 * 60_000 }, t0)).toMatch(/^Next lane \d\d:\d\d \(in 3h 12m\)$/);
  expect(laneStatusText({ nextStart: t0 + 25 * H }, t0)).toBeUndefined();
  expect(laneStatusText({}, t0)).toBeUndefined();
});

test("timer reads reservations, warns once at 5 minutes, announces the end, and clears on stop", async () => {
  process.env.SINGULARITY_LANE_AGENT_TOKEN = "sk-lane-test";
  const end = Date.now() + 30 * 60_000;
  globalThis.fetch = (async (url: string) => {
    expect(String(url)).toContain("/reservations?status=upcoming");
    return new Response(JSON.stringify({ reservations: [rsv(end - H, end)] }), { status: 200 });
  }) as any;
  const statuses: (string | undefined)[] = [];
  const notes: { m: string; t?: string }[] = [];
  const ui = { setStatus: (_k: string, t: string | undefined) => statuses.push(t), notify: (m: string, t?: string) => notes.push({ m, t }) };
  laneTimer.start(ui);
  await laneTimer.refresh();
  expect(statuses.at(-1)).toMatch(/^Lane (29:[0-5]\d|30:00) left/);

  laneTimer.tick(end - 4 * 60_000);
  laneTimer.tick(end - 3 * 60_000);
  expect(notes.filter((n) => n.t === "warning")).toHaveLength(1);
  expect(statuses.at(-1)).toBe(`⚠ Lane 3:00 left (until ${new Date(end).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })})`);

  laneTimer.tick(end + 1000);
  laneTimer.tick(end + 20_000);
  expect(notes.filter((n) => n.m.includes("has ended"))).toHaveLength(1);
  expect(statuses.at(-1)).toBeUndefined();

  laneTimer.stop();
  expect(statuses.at(-1)).toBeUndefined();
});
