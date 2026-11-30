/**
 * /lanes — book Singularity reserved lanes from pi through the booking API
 * (https://app.singularityapi.tech/api/v1, docs: https://app.singularityapi.tech/llms-full.txt).
 *
 * Uses an agent token (sk-lane-…) from $SINGULARITY_LANE_AGENT_TOKEN, a different
 * credential from the inference key. Every booking is confirmed in a dialog
 * showing local time, UTC, lanes and cost; without a UI nothing is booked.
 * Each booking sends one idempotency key, reused on its single retry, so a
 * network failure can never double-book. Errors are shown verbatim.
 */

import { randomUUID } from "crypto";

export const BOOKING_BASE_URL = "https://app.singularityapi.tech/api/v1";
export const TOKEN_ENV = "SINGULARITY_LANE_AGENT_TOKEN";
const PLAN = "flash-40";

interface Slot {
  slot_id: string;
  starts_at: string;
  ends_at: string;
  open_lanes: number;
  my_lanes: number;
  lane_per_hour_usd: string;
  first_lane_free?: boolean;
}

interface Me {
  balance_usd: string;
  token: { scopes: string[]; daily_cap_usd: string; spent_today_usd: string; max_lanes: number };
}

interface Reservation {
  reservation_id: string;
  starts_at: string;
  ends_at: string;
  lanes: number;
  total_usd: string;
  cancelled_at?: string | null;
  cancellation_cutoff_at?: string | null;
  kind?: string;
}

type ApiResult<T> = { ok: true; status: number; data: T } | { ok: false; status: number; error: string };

export interface CommandCtx {
  hasUI: boolean;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    confirm(title: string, message: string): Promise<boolean>;
  };
}

// ─── HTTP ──────────────────────────────────────────────────────────────────────

async function call<T>(token: string, method: string, path: string, body?: unknown, retries = 0): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${BOOKING_BASE_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    if (retries > 0) return call(token, method, path, body, retries - 1);
    return { ok: false, status: 0, error: `network error: ${error instanceof Error ? error.message : String(error)}` };
  }
  // The docs ask for one retry on 500; the same body keeps the same idempotency key.
  if (response.status >= 500 && retries > 0) {
    await new Promise((r) => setTimeout(r, 1500));
    return call(token, method, path, body, retries - 1);
  }
  const json = (await response.json().catch(() => null)) as any;
  if (!response.ok) {
    const e = json?.error;
    return { ok: false, status: response.status, error: e ? `${e.code}: ${e.message}` : `HTTP ${response.status}` };
  }
  return { ok: true, status: response.status, data: json as T };
}

// ─── Formatting ────────────────────────────────────────────────────────────────

const usd = (s: string | number) => `$${Number(s).toFixed(2)}`;

/** "Tue 1 Dec, 15:30 IST (10:00 UTC)" style: the user's local time with UTC beside it. */
export function when(iso: string): string {
  const d = new Date(iso);
  const local = d.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
  const utc = d.toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });
  return `${local} (${utc} UTC)`;
}

/** Cost per the docs: lanes × price × hours, less one lane in each first-lane-free hour where the account holds none. */
export function quote(slots: Slot[], lanes: number): number {
  let total = 0;
  for (const s of slots) {
    const price = Number(s.lane_per_hour_usd);
    total += lanes * price - (s.first_lane_free && s.my_lanes === 0 ? price : 0);
  }
  return total;
}

/** Parses "2026-12-01T10:00" (or with a space) as the user's local time. */
export function parseLocalStart(text: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return Number.isNaN(d.getTime()) ? null : d;
}

// ─── Subcommands ───────────────────────────────────────────────────────────────

const USAGE = [
  "/lanes status                      balance, token cap, upcoming reservations",
  "/lanes slots [YYYY-MM-DD]          open hours (next 24h, or that local day)",
  "/lanes reservations [all]          upcoming reservations, or all of them",
  "/lanes book now <hours> [lanes]    start immediately; runs 60 min per hour from now",
  "/lanes book <YYYY-MM-DDTHH:MM> <hours> [lanes]   book clock hours (local start of a UTC hour)",
  "/lanes cancel <reservation_id>     cancel an hour (until 1h before it starts)",
].join("\n");

async function status(token: string, ctx: CommandCtx) {
  const [me, res] = await Promise.all([call<Me>(token, "GET", "/me"), call<{ reservations: Reservation[] }>(token, "GET", "/reservations?status=upcoming")]);
  if (!me.ok) return ctx.ui.notify(`Booking API error: ${me.error}`, "error");
  const t = me.data.token;
  const lines = [
    `Balance ${usd(me.data.balance_usd)} · spent today ${usd(t.spent_today_usd)} of ${usd(t.daily_cap_usd)} cap · max ${t.max_lanes} lanes/booking · scopes ${t.scopes.join(", ")}`,
  ];
  if (!res.ok) lines.push(`Reservations: ${res.error}`);
  else if (res.data.reservations.length === 0) lines.push("No upcoming reservations.");
  else for (const r of res.data.reservations) lines.push(`${r.reservation_id}  ${when(r.starts_at)} → ${when(r.ends_at)}  ${r.lanes} lane(s)  ${usd(r.total_usd)}`);
  ctx.ui.notify(lines.join("\n"), "info");
}

function dayWindow(day?: string): { from: Date; to: Date } | null {
  if (!day) {
    const from = new Date();
    return { from, to: new Date(from.getTime() + 24 * 3600_000) };
  }
  const start = parseLocalStart(`${day}T00:00`);
  return start ? { from: start, to: new Date(start.getTime() + 24 * 3600_000) } : null;
}

async function reservations(token: string, ctx: CommandCtx, which?: string) {
  const res = await call<{ reservations: Reservation[] }>(token, "GET", `/reservations?status=${which === "all" ? "all" : "upcoming"}`);
  if (!res.ok) return ctx.ui.notify(`Booking API error: ${res.error}`, "error");
  if (res.data.reservations.length === 0) return ctx.ui.notify("No reservations.", "info");
  const lines = res.data.reservations.map(
    (r) => `${r.reservation_id}  ${when(r.starts_at)} → ${when(r.ends_at)}  ${r.lanes} lane(s)  ${usd(r.total_usd)}${r.kind && r.kind !== "hourly" ? `  ${r.kind}` : ""}${r.cancelled_at ? "  cancelled" : ""}`,
  );
  ctx.ui.notify(lines.join("\n"), "info");
}

async function slots(token: string, ctx: CommandCtx, day?: string) {
  const w = dayWindow(day);
  if (!w) return ctx.ui.notify(`Bad date "${day}". Use YYYY-MM-DD.\n${USAGE}`, "error");
  const q = `/slots?plan=${PLAN}&from=${encodeURIComponent(w.from.toISOString())}&to=${encodeURIComponent(w.to.toISOString())}`;
  const res = await call<{ slots: Slot[] }>(token, "GET", q);
  if (!res.ok) return ctx.ui.notify(`Booking API error: ${res.error}`, "error");
  if (res.data.slots.length === 0) return ctx.ui.notify("No bookable hours in that window.", "info");
  const lines = res.data.slots.map(
    (s) => `${when(s.starts_at)}  open ${s.open_lanes}  mine ${s.my_lanes}  ${usd(s.lane_per_hour_usd)}/lane-h${s.first_lane_free ? "  first lane free" : ""}`,
  );
  ctx.ui.notify(lines.join("\n"), "info");
}

async function book(token: string, ctx: CommandCtx, args: string[]) {
  const [startArg, hoursArg, lanesArg = "1"] = args;
  const hours = Number(hoursArg);
  const lanes = Number(lanesArg);
  if (!startArg || !Number.isInteger(hours) || hours < 1 || hours > 12 || !Number.isInteger(lanes) || lanes < 1) {
    return ctx.ui.notify(`Usage:\n${USAGE}`, "error");
  }
  if (!ctx.hasUI) return ctx.ui.notify("Booking needs an interactive confirmation; nothing was booked.", "error");

  const me = await call<Me>(token, "GET", "/me");
  if (!me.ok) return ctx.ui.notify(`Booking API error: ${me.error}`, "error");
  if (lanes > me.data.token.max_lanes) return ctx.ui.notify(`This token books at most ${me.data.token.max_lanes} lane(s) at a time.`, "error");

  let body: Record<string, unknown>;
  let summary: string;
  let cost: number;
  if (startArg === "now") {
    // Price from the current slot; the promotion is re-evaluated at booking time, so this is an estimate.
    const now = new Date();
    const res = await call<{ slots: Slot[] }>(token, "GET", `/slots?plan=${PLAN}&from=${encodeURIComponent(new Date(now.getTime() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(now.getTime() + hours * 3600_000).toISOString())}`);
    if (!res.ok) return ctx.ui.notify(`Booking API error: ${res.error}`, "error");
    const price = Number(res.data.slots[0]?.lane_per_hour_usd ?? NaN);
    if (Number.isNaN(price)) return ctx.ui.notify("Could not read the current lane price; nothing was booked.", "error");
    cost = lanes * price * hours;
    const end = new Date(now.getTime() + hours * 3600_000);
    summary = `Start now: ${when(now.toISOString())} → ${when(end.toISOString())}\n${lanes} lane(s) × ${hours} h · about ${usd(cost)} (not cancellable)`;
    body = { start: "now", hours, lanes, plan: PLAN };
  } else {
    const start = parseLocalStart(startArg);
    if (!start) return ctx.ui.notify("Start must be a local time like 2026-12-01T10:30, or \"now\".", "error");
    // Slots start on the UTC hour, which is :30 local in India and similar zones.
    if (start.getUTCMinutes() !== 0) {
      const minute = String((((-start.getTimezoneOffset()) % 60) + 60) % 60).padStart(2, "0");
      return ctx.ui.notify(`Slots start on the hour in UTC, which is :${minute} past the hour in your time zone; nothing was booked.`, "error");
    }
    const end = new Date(start.getTime() + hours * 3600_000);
    const res = await call<{ slots: Slot[] }>(token, "GET", `/slots?plan=${PLAN}&from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(end.toISOString())}`);
    if (!res.ok) return ctx.ui.notify(`Booking API error: ${res.error}`, "error");
    const wanted: Slot[] = [];
    for (let h = 0; h < hours; h++) {
      const at = new Date(start.getTime() + h * 3600_000).getTime();
      const slot = res.data.slots.find((s) => new Date(s.starts_at).getTime() === at);
      if (!slot) return ctx.ui.notify(`No bookable slot at ${when(new Date(at).toISOString())}; nothing was booked.`, "error");
      if (slot.open_lanes < lanes) return ctx.ui.notify(`Only ${slot.open_lanes} lane(s) open at ${when(slot.starts_at)}; nothing was booked.`, "error");
      wanted.push(slot);
    }
    cost = quote(wanted, lanes);
    summary = `${when(start.toISOString())} → ${when(end.toISOString())}\n${lanes} lane(s) × ${hours} h · ${usd(cost)} (cancellable until 1h before each hour)`;
    body = { slot_ids: wanted.map((s) => s.slot_id), lanes };
  }

  const t = me.data.token;
  const capLeft = Number(t.daily_cap_usd) - Number(t.spent_today_usd);
  if (cost > capLeft + 1e-9) return ctx.ui.notify(`That costs ${usd(cost)} but the token's daily cap has ${usd(capLeft)} left; nothing was booked.`, "error");
  if (cost > Number(me.data.balance_usd) + 1e-9) return ctx.ui.notify(`That costs ${usd(cost)} but the balance is ${usd(me.data.balance_usd)}; nothing was booked.`, "error");

  const ok = await ctx.ui.confirm("Book Singularity lanes?", `${summary}\nBalance ${usd(me.data.balance_usd)} · cap left today ${usd(capLeft)}`);
  if (!ok) return ctx.ui.notify("Cancelled; nothing was booked.", "info");

  const result = await call<{ reservations: Reservation[]; total_usd: string; replayed: boolean }>(
    token, "POST", "/reservations", { ...body, idempotency_key: `pi-lanes-${randomUUID()}` }, 1,
  );
  if (!result.ok) return ctx.ui.notify(`Booking failed: ${result.error}`, "error");
  const lines = result.data.reservations.map((r) => `${r.reservation_id}  ${when(r.starts_at)} → ${when(r.ends_at)}  ${r.lanes} lane(s)  ${usd(r.total_usd)}`);
  lines.push(`Charged ${usd(result.data.total_usd)}${result.data.replayed ? " (replayed: this booking already existed)" : ""}`);
  ctx.ui.notify(lines.join("\n"), "info");
  await laneTimer.refresh();
}

async function cancel(token: string, ctx: CommandCtx, id?: string) {
  if (!id) return ctx.ui.notify(`Usage:\n${USAGE}`, "error");
  if (!ctx.hasUI) return ctx.ui.notify("Cancelling needs an interactive confirmation; nothing was cancelled.", "error");
  if (!(await ctx.ui.confirm("Cancel reservation?", id))) return ctx.ui.notify("Kept the reservation.", "info");
  const res = await call<{ reservation_id: string; cancelled_at: string; refunded_usd: string }>(token, "DELETE", `/reservations/${encodeURIComponent(id)}`);
  if (!res.ok) return ctx.ui.notify(`Cancel failed: ${res.error}`, "error");
  ctx.ui.notify(`Cancelled ${res.data.reservation_id}, refunded ${usd(res.data.refunded_usd)}.`, "info");
  await laneTimer.refresh();
}

export async function lanesCommand(args: string, ctx: CommandCtx): Promise<void> {
  const token = process.env[TOKEN_ENV];
  if (!token) return ctx.ui.notify(`Set ${TOKEN_ENV} to a booking agent token (sk-lane-…) from the lanes dashboard's API access page.`, "error");
  const [sub, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  switch (sub) {
    case "status": return status(token, ctx);
    case "slots": return slots(token, ctx, rest[0]);
    case "reservations": return reservations(token, ctx, rest[0]);
    case "book": return book(token, ctx, rest);
    case "cancel": return cancel(token, ctx, rest[0]);
    default: return ctx.ui.notify(USAGE, "info");
  }
}

// ─── Footer countdown ──────────────────────────────────────────────────────────
//
// Shows how long the current lane reservation has left in pi's footer, or when
// the next one starts. Back-to-back reservations count as one block.

const WARN_MS = 5 * 60_000;
const TICK_MS = 15_000;
const REFRESH_MS = 5 * 60_000;
const SHOW_NEXT_WITHIN_MS = 24 * 3600_000;
const STATUS_KEY = "singularity-lanes";

const clock = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function span(ms: number): string {
  const totalMin = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** The reservation block covering `now` (chaining back-to-back hours), or the next upcoming start. */
export function laneWindow(reservations: Reservation[], now: number): { activeUntil?: number; nextStart?: number } {
  const live = reservations
    .filter((r) => !r.cancelled_at)
    .map((r) => ({ start: Date.parse(r.starts_at), end: Date.parse(r.ends_at) }))
    .filter((r) => r.end > now)
    .sort((a, b) => a.start - b.start);
  const current = live.find((r) => r.start <= now);
  if (!current) return { nextStart: live[0]?.start };
  let until = current.end;
  for (const r of live) if (r.start <= until && r.end > until) until = r.end;
  return { activeUntil: until };
}

/** Footer text for a lane window, e.g. "Lane 42:10 left (until 20:04)". */
export function laneStatusText(w: { activeUntil?: number; nextStart?: number }, now: number): string | undefined {
  if (w.activeUntil) {
    const left = w.activeUntil - now;
    const mmss = `${Math.floor(left / 60_000)}:${String(Math.floor((left % 60_000) / 1000)).padStart(2, "0")}`;
    return `${left <= WARN_MS ? "⚠ " : ""}Lane ${mmss} left (until ${clock(new Date(w.activeUntil))})`;
  }
  if (w.nextStart && w.nextStart - now <= SHOW_NEXT_WITHIN_MS) {
    return `Next lane ${clock(new Date(w.nextStart))} (in ${span(w.nextStart - now)})`;
  }
  return undefined;
}

interface TimerUI {
  setStatus(key: string, text: string | undefined): void;
  notify(message: string, type?: "info" | "warning" | "error"): void;
}

class LaneTimer {
  private ui: TimerUI | undefined;
  private reservations: Reservation[] = [];
  private tickHandle: ReturnType<typeof setInterval> | undefined;
  private refreshHandle: ReturnType<typeof setInterval> | undefined;
  private warnedFor: number | undefined;
  private endedFor: number | undefined;
  private lastUntil: number | undefined;

  start(ui: TimerUI) {
    this.stop();
    if (!process.env[TOKEN_ENV]) return;
    this.ui = ui;
    this.tickHandle = setInterval(() => this.tick(), TICK_MS);
    this.refreshHandle = setInterval(() => void this.refresh(), REFRESH_MS);
    // Never keep pi alive just for the timer.
    (this.tickHandle as any).unref?.();
    (this.refreshHandle as any).unref?.();
    void this.refresh();
  }

  stop() {
    if (this.tickHandle) clearInterval(this.tickHandle);
    if (this.refreshHandle) clearInterval(this.refreshHandle);
    this.tickHandle = this.refreshHandle = undefined;
    this.ui?.setStatus(STATUS_KEY, undefined);
    this.ui = undefined;
  }

  async refresh() {
    const token = process.env[TOKEN_ENV];
    if (!this.ui || !token) return;
    const res = await call<{ reservations: Reservation[] }>(token, "GET", "/reservations?status=upcoming");
    // On an API error keep the last known reservations; the countdown stays right.
    if (res.ok) this.reservations = res.data.reservations;
    this.tick();
  }

  tick(now = Date.now()) {
    if (!this.ui) return;
    const w = laneWindow(this.reservations, now);
    if (w.activeUntil) {
      this.lastUntil = w.activeUntil;
      if (w.activeUntil - now <= WARN_MS && this.warnedFor !== w.activeUntil) {
        this.warnedFor = w.activeUntil;
        this.ui.notify(`Your Singularity lane ends at ${clock(new Date(w.activeUntil))} (${span(w.activeUntil - now)} left).`, "warning");
      }
    } else if (this.lastUntil && this.lastUntil <= now && this.endedFor !== this.lastUntil) {
      this.endedFor = this.lastUntil;
      this.ui.notify("Your Singularity lane hour has ended; requests now return 403 until the next booking.", "info");
    }
    this.ui.setStatus(STATUS_KEY, laneStatusText(w, now));
  }
}

export const laneTimer = new LaneTimer();
