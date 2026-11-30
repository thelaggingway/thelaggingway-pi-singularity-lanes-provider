# pi-singularity-lanes-provider

A [pi](https://github.com/earendil-works/pi) provider extension for **Singularity Reserved Lanes** (`api.singularityapi.tech`): DeepSeek V4.1 Flash 1017 on a lane you book by the hour ($0.20 per lane-hour, two concurrent requests per lane).

- **Chat:** run DeepSeek V4.1 Flash 1017 on your booked lane: 1M context, images, tools, reasoning at off/high/max.
- **Booking:** `/lanes` checks open hours, then books (clock hours or start now) and cancels lanes, always asking first.
- **Countdown:** pi's footer shows how long your current lane has left.

[![npm](https://img.shields.io/npm/v/pi-singularity-lanes-provider)](https://www.npmjs.com/package/pi-singularity-lanes-provider)

This is a different product from the pay-per-token SingularityAPI. That one is served by [`pi-singularity-provider`](https://github.com/thelaggingway/pi-singularity-provider). The two use different hosts, keys and credit balances, and neither key works on the other host.

## Setup

1. Get approved and buy or book lane-hours at [app.singularityapi.tech](https://app.singularityapi.tech). Create a key there (it starts with `sk-sing-`).
2. Provide the key in one of two ways:
   ```bash
   export SINGULARITY_LANES_API_KEY=sk-sing-...
   ```
   or add it to `~/.pi/agent/auth.json`:
   ```json
   { "singularity-lanes": { "type": "api_key", "key": "sk-sing-..." } }
   ```
3. For `/lanes` and the footer countdown, also create an **agent token** (`sk-lane-…`) on the dashboard's API access page:
   ```bash
   export SINGULARITY_LANE_AGENT_TOKEN=sk-lane-...
   ```
4. Install the extension and start pi:
   ```bash
   pi install npm:pi-singularity-lanes-provider
   # or, from a checkout: pi -e /path/to/pi-singularity-lanes-provider
   ```
5. Pick `singularity-lanes/deepseek-ai/DeepSeek-V4.1-Flash` with `/model`.

Requests only succeed during an hour you have booked. Outside it the gateway answers `403 No active lane reservation for this key`, and pi shows that message.

## Booking lanes from pi: `/lanes`

Booking uses the booking API (`https://app.singularityapi.tech/api/v1`, [docs](https://app.singularityapi.tech/llms-full.txt)) with an **agent token** (`sk-lane-…`). That's a third credential, separate from the inference key. Create one on the dashboard's API access page and set:

```bash
export SINGULARITY_LANE_AGENT_TOKEN=sk-lane-...
```

| Command | What it does |
|---|---|
| `/lanes status` | Balance, the token's daily cap and today's spend, max lanes per booking, scopes, upcoming reservations |
| `/lanes slots [YYYY-MM-DD]` | Open hours with free lanes and price, for the next 24 h or that local day |
| `/lanes reservations [all]` | Upcoming reservations, or all of them |
| `/lanes book <YYYY-MM-DDTHH:MM> <hours> [lanes]` | Book 1–12 consecutive clock hours from a local start time |
| `/lanes book now <hours> [lanes]` | Start immediately; each hour runs 60 minutes from the booking time. Not cancellable |
| `/lanes cancel <reservation_id>` | Cancel an hour and get a refund, until one hour before it starts |

- **Countdown in the footer:** while a reservation is running, pi's footer shows `Lane 42:10 left (until 20:04)`. Back-to-back hours count as one block, and a `start now` booking shows up as soon as it's made. You get a warning at 5 minutes left and a notice when the lane ends. With no lane running, the footer shows `Next lane 10:30 (in 3h 12m)` when one starts within 24 hours. It needs `SINGULARITY_LANE_AGENT_TOKEN`, checks your reservations every 5 minutes, and updates the display every 15 seconds.
- **Times:** slots start on the hour in **UTC**. In India that's half past the hour, so book `2026-12-01T10:30`, not `10:00`. All times are shown in your time zone with UTC beside them.
- **Confirmation:** every booking and cancellation asks first, showing hours, lanes and cost. Without an interactive UI nothing is booked.
- **Limits:** the cost is checked against the token's daily cap and your balance before the dialog appears, and the request is refused if it doesn't fit.
- **No double bookings:** each booking sends one `idempotency_key`, and its single retry after a network error or server error reuses that key.
- **Errors:** failures are shown with the API's `code` and `message` verbatim.

## Models

| Model ID | Served as | Context | Input | Thinking levels |
|---|---|---|---|---|
| `deepseek-ai/DeepSeek-V4.1-Flash` | `DeepSeek-V4.1-Flash-1017` | 1M | text, image | off, high, max |
| `deepseek-ai/DeepSeek-V4-Flash-0731` | needs its own booking | 262K | text | not verified |

Cost shows as $0 because lanes bill per booked hour, not per token. On session start the extension reads `GET /v1/models`, which works without a booking, and adds any model the lane lists that `models.json` does not know. Because the list gives no output limit, such a model is registered text-only without reasoning, with guessed limits: 8k output, and 128k context unless the list states one. Curate its real values in `models.json` after testing it in a booked hour.

## Verified behaviour (2026-11-30, during a booked hour)

The lanes website's "what's supported" table disagrees with the live gateway in places. This extension follows what the gateway actually did:

- **Context window:** the lanes site and oh-my-pi's notes say 262,144 tokens, but on 2026-11-30 the lane served a 948,017-token prompt (and a 321,017-token one) without error. `GET /v1/models` and the booking API docs both say 1,048,576, so the extension registers 1M context for V4.1, with 65,536 output tokens (our choice; no output limit is documented).
- **Reasoning levels:** the site lists `low`, `high`, `xhigh`, `max` and numbers 1–100, but the gateway rejected `low` and `xhigh` with 400.
- **Reasoning field:** the site says reasoning text arrives in `reasoning`; it arrived in `reasoning_content`.

The probe results:


- The gateway accepts `reasoning_effort` values `none`, `high` and `max`. Sending no effort turns reasoning off. `minimal`, `low`, `medium` and `xhigh` return 400, so pi hides them and moves the selection to an allowed level.
- Reasoning arrives as `reasoning_content`, in both normal and streamed responses. Streams include usage when `stream_options.include_usage` is set.
- Tool calls work, with and without reasoning. Inline `data:` image input works.
- `max_completion_tokens`, the `developer` role and `store: false` are accepted. Unknown parameters return 400.
- Prompt caching works: a repeated 26.5k-token prompt reported 26,368 cached tokens on the second request.
- With more than two concurrent requests, the extra requests wait rather than fail.
- The upstream sometimes returns `429 ... exceeded token rate limit`. The gateway runs on LiteLLM with Azure behind it. pi retries these automatically.
- There are no receipts and no `x-singularity-*` headers, so this extension has no receipt command.

## Development

```bash
bun install
bun test
npx tsc --noEmit
```

CI runs the same checks on every push and pull request. Releases are published to npm from **Actions → Publish**; the one-time setup is in [AGENTS.md](AGENTS.md#releases).

## License

MIT
