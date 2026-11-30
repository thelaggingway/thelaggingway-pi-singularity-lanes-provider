# pi-singularity-lanes-provider

A [pi](https://github.com/earendil-works/pi) provider extension for **Singularity Reserved Lanes** (`api.singularityapi.tech`): DeepSeek V4.1 Flash 1017 on a lane you book by the hour ($0.20 per lane-hour, two concurrent requests per lane).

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
3. Run pi with the extension:
   ```bash
   pi install npm:pi-singularity-lanes-provider   # once published
   pi -e /path/to/pi-singularity-lanes-provider    # from a checkout
   ```
4. Pick `singularity-lanes/deepseek-ai/DeepSeek-V4.1-Flash` with `/model`.

Requests only succeed during an hour you have booked. Outside it the gateway answers `403 No active lane reservation for this key`, and pi shows that message.

## Models

| Model ID | Served as | Context | Input | Thinking levels |
|---|---|---|---|---|
| `deepseek-ai/DeepSeek-V4.1-Flash` | `DeepSeek-V4.1-Flash-1017` | 262K | text, image | off, high, max |
| `deepseek-ai/DeepSeek-V4-Flash-0731` | needs its own booking | 262K | text | not verified |

Cost shows as $0 because lanes bill per booked hour, not per token. On session start the extension reads `GET /v1/models`, which works without a booking, and adds any model the lane lists that `models.json` does not know. Because the list gives no output limit, such a model is registered text-only without reasoning, with guessed limits: 8k output, and 128k context unless the list states one. Curate its real values in `models.json` after testing it in a booked hour.

## Verified behaviour (2026-11-30, during a booked hour)

The lanes website's "what's supported" table disagrees with the live gateway in places. This extension follows what the gateway actually did:

- **Context window:** the site says 262,144 tokens, while `GET /v1/models` lists 1,048,576. oh-my-pi's notes, taken from the dashboard's model guide, say 262,144 covers prompt plus completion, that the gateway lowers an oversized `max_tokens` itself, and that a prompt within about 1K tokens of the limit returns 400. The extension registers 262,144 context with 65,536 output, so the two fit together. The output figure is our choice; the guide states no separate output limit.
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

## License

MIT
