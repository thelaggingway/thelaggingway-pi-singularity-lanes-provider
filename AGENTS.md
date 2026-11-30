# AGENTS.md

pi provider extension for Singularity Reserved Lanes (`https://api.singularityapi.tech/v1`, OpenAI-compatible, LiteLLM in front of Azure). Provider ID `singularity-lanes`, key `$SINGULARITY_LANES_API_KEY` (`sk-sing-...`). The pay-per-token gateway lives in the sibling repo `pi-singularity-provider`; keep the two separate, since they share no key, billing or model IDs.

## Files

| File | Purpose |
|---|---|
| `models.json` | Curated catalog, edited by hand. It is the source of truth for limits, input types, thinking levels and compat. |
| `index.ts` | Registers the curated models, then on `session_start` adds models that `GET /v1/models` lists but `models.json` lacks. |
| `booking.ts` | Footer countdown (`laneTimer`, started on `session_start` when pi has a UI) and the `/lanes` command: booking API client (`/me`, `/slots`, `/reservations`, book, cancel) with confirmation, cap/balance checks and idempotency keys. |
| `tests/extension.test.ts` | Behavioural tests against a stubbed pi API and mocked fetch. |

## What needs a booked hour

- `GET /v1/models` works with a valid key at any time. It returns only IDs, plus `max_input_tokens` on some models; no prices, output limits or reasoning data.
- Every inference request returns 403 `No active lane reservation` outside a booked hour, for any key, even an invalid one. A 403 therefore says nothing about whether a key is valid; check the key with `/v1/models` instead.
- Probing thinking levels, tools, images or streaming needs a booked hour for that model. A booking covers only the models it names: a V4.1 booking returns 403 for `DeepSeek-V4-Flash-0731`.

## Verified 2026-11-30 (V4.1 lane)

`reasoning_effort` accepts only `none`, `high` and `max`; LiteLLM's 400 lists them. `xhigh` once returned 200 and then 400 on retry, so treat it as unsupported. The thinking map omits `off`, so pi sends no effort when thinking is off, which was verified to produce zero reasoning tokens. Intermittent `429 exceeded token rate limit` errors come from the Azure upstream; space out probe requests by about 5 seconds. Responses carry no receipt or `x-singularity-*` headers.

## Checks

`bun test` and `npx tsc --noEmit` must pass. For a live check during a booked hour, run: `pi --no-session -e ./index.ts --provider singularity-lanes --model deepseek-ai/DeepSeek-V4.1-Flash --thinking high -p "Is 391 prime?"`.

## Booking API

Docs: https://app.singularityapi.tech/llms.txt and llms-full.txt (OpenAPI at `/api/v1/openapi.json`). It needs an agent token (`sk-lane-…`, `$SINGULARITY_LANE_AGENT_TOKEN`) and works without a booked hour. Never book in tests or live checks without the owner's say-so: mock `fetch` for POST/DELETE, as `tests/extension.test.ts` does. Slots start on the UTC hour, so local start times in half-hour zones such as IST end in :30.

## Releases

- **CI:** `.github/workflows/ci.yml` runs `bun test` and `tsc` on pushes to main and on PRs.
- **Publish:** `.github/workflows/publish.yml` runs only when started from **Actions → Publish → Run workflow** (`patch`, `minor`, `major` or `skip`). It publishes through npm trusted publishing (OIDC), with no `NPM_TOKEN`. A version counts as released when its `v<version>` git tag exists or npm lists it, because npm can take minutes to show a new version.
- **First release (done):** npm accepts a trusted publisher only for a package that already exists, so 0.1.0 was published by hand on 2026-11-30 with `npm login` and `npm publish --access public`. Every later version goes through the Publish workflow, with provenance.
- **Trusted publisher setup**, on npmjs.com under package → Settings → Trusted Publisher:
  - GitHub Actions
  - user `thelaggingway`
  - repository `thelaggingway-pi-singularity-lanes-provider`
  - workflow `publish.yml`
  - allow **npm publish**; new publishers start as stage-only
- **Timing:** a new trusted publisher expires unless its first publish succeeds within 2 days.
- **`repository.url`** in `package.json` must keep matching this repo, or provenance fails.

## Footer countdown

`laneTimer` polls `GET /reservations?status=upcoming` every 5 minutes, and right after `/lanes book` or `/lanes cancel`. It re-renders `ctx.ui.setStatus("singularity-lanes", …)` every 15 seconds; its timers are `unref`'d so they never keep pi running.

To see it without a booking, fake that response from a throwaway extension's `session_start` handler. pi replaces `globalThis.fetch` after startup, so a `NODE_OPTIONS --import` preload gets overwritten.
