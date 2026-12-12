# Blockchain IQ Market Brief Agent (Vercel AI SDK + x402)

A [Vercel AI SDK](https://ai-sdk.dev) agent tool, `getMarketBrief`, that buys
[Blockchain IQ](https://www.blockchainiq.co)'s crypto market brief over the
[x402](https://www.x402.org) payment protocol — **$0.01 USDC on Base per
call**, hard-capped, with an on-chain balance precheck and a free-sample
fallback when no wallet is configured.

```bash
npm install
cp .env.example .env   # set PRIVATE_KEY to a Base wallet holding ≥ $0.01 USDC
npm run demo           # one paid x402 call; prints the settlement tx hash
```

No `PRIVATE_KEY`? `npm run demo` calls the free sample endpoint instead and
says so. No LLM API key is needed for the demo — it invokes the tool
directly. The facilitator pays gas (EIP-3009 `transferWithAuthorization`),
so the wallet only needs USDC, no ETH.

## Proof of a real paid call

<!-- PROOF:START -->
One real paid call was made from this exact code on 12 Dec 2026:

- **Settlement tx:** [`0xe29b57fad54f267fdcfe2a8997dea7ca8d44ae6faae093af36481b051fd26d7b`](https://basescan.org/tx/0xe29b57fad54f267fdcfe2a8997dea7ca8d44ae6faae093af36481b051fd26d7b)
- **Transfer:** 10,000 raw units ($0.01) of Base USDC
  (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) from payer
  `0x723C179BF1359e484ACf6E624837673cBa37F247` to Blockchain IQ's payTo
  `0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e`, block 69,499,178.
- **Response:** live brief dated `2026-12-12T15:43:30Z` — 4 coins with
  24h/7d/30d moves, 2 events in the next 48h, flag "BTC moved +5.2% in 24h".
<!-- PROOF:END -->

## What the brief returns

`GET https://www.blockchainiq.co/api/x402/v1/brief` — BTC, ETH, SOL and XRP
prices with 24h / 7d / 30d moves and ranks, crypto events in the next 48
hours, and short risk flags, as JSON. It is designed as the opening call of
a trading, portfolio, or research agent loop: one cent for a grounded
market read before the agent reasons or acts. Market data and analysis, not
investment advice.

## How payment works (and how it can't overspend)

Built on the official x402 v2 client (`@x402/fetch` + `@x402/evm`, exact
scheme). On top of it, `src/client.ts` enforces, in order:

1. **Hard spend cap** — a payment policy filters out any requirement that
   is not Base USDC or exceeds `MAX_PAYMENT_USDC` (default `0.01`). The
   client physically cannot sign a larger payment; if the server ever
   raises its price, the call fails instead of paying more.
2. **Balance precheck** — the wallet's USDC balance is read on-chain
   before any authorization is signed (`insufficient_balance` error,
   no request sent).
3. **Exactly one attempt** — one 402 → one signed retry. No retry loop
   that could double-pay; a second 402 is reported, not re-paid.
4. **Settlement receipt** — the `PAYMENT-RESPONSE` header is decoded and
   the settlement transaction hash + Basescan link are returned with the
   data, so every paid call is auditable.

Typed errors (`BriefError.code`): `payment_required`,
`insufficient_balance`, `spend_cap_exceeded`, `timeout`,
`invalid_response`, `http_error`, `payment_failed`. The tool turns
`payment_required` / `insufficient_balance` into the free sample (with a
note saying so) when `allowFreeFallback` is on — an agent always gets
data, and always knows whether it paid.

## Use it in an agent

```ts
import { generateText, stepCountIs } from "ai";
import { getMarketBrief } from "./src/tool.js";

const { text } = await generateText({
  model, // any AI SDK provider model
  tools: { getMarketBrief },
  stopWhen: stepCountIs(3),
  prompt: "Give me a short market read before we plan today's trades.",
});
```

`src/agent.ts` contains a complete `runBriefAgent(model)` example.
`getMarketBrief` is configured from the environment; use
`createGetMarketBriefTool(new BriefClient({ privateKey, maxAmountRaw }))`
for explicit configuration.

## Configuration

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PRIVATE_KEY` | for paid calls | — | Base wallet key holding ≥ $0.01 USDC. Never commit it. |
| `MAX_PAYMENT_USDC` | no | `0.01` | Hard cap per payment, in USDC. |
| `BASE_RPC_URL` | no | `https://mainnet.base.org` | RPC for the balance precheck. |
| `BLOCKCHAINIQ_BASE_URL` | no | `https://www.blockchainiq.co` | API origin override. |

## Tests

```bash
npm test        # 8 unit tests, mocked fetch — no network, no payment
npm run typecheck
```

Covered: free sample parsing, 402 without a wallet, the full
402 → signed retry → settlement-receipt flow, insufficient-balance
precheck (zero requests sent), spend cap refusing an above-cap price
(no paid retry), timeout, invalid JSON, and the tool's free fallback.

## Layout

- `src/client.ts` — x402 client, spend-cap policy, balance precheck, typed errors
- `src/tool.ts` — the `getMarketBrief` AI SDK tool
- `src/agent.ts` — `generateText` agent wiring example
- `src/demo.ts` — CLI demo (the judge path above)
- `test/client.test.ts` — unit tests

## License

MIT — see [LICENSE](LICENSE).
