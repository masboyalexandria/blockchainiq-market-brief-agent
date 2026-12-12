import assert from "node:assert/strict";
import { test } from "node:test";
import { BriefClient, BriefError } from "../src/client.js";
import { runGetMarketBrief } from "../src/tool.js";

// Well-known public Hardhat test account #0 — never funded, tests only.
const TEST_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const PAY_TO = "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function paymentRequiredHeader(amount: string): string {
  const body = {
    x402Version: 2,
    error: "Payment required",
    resource: {
      url: "https://www.blockchainiq.co/api/x402/v1/brief",
      description: "Crypto Market Brief for Agents",
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount,
        asset: BASE_USDC,
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
  return Buffer.from(JSON.stringify(body)).toString("base64");
}

function paymentResponseHeader(tx: string): string {
  const body = {
    success: true,
    transaction: tx,
    network: "eip155:8453",
    payer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  };
  return Buffer.from(JSON.stringify(body)).toString("base64");
}

const BRIEF_BODY = {
  source: "Blockchain IQ",
  data: { coins: [{ symbol: "BTC", price: 82651 }] },
};

test("free sample parses JSON and reports paid=false", async () => {
  const client = new BriefClient({
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: { chain: "btc" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const result = await client.getSample();
  assert.equal(result.paid, false);
  assert.deepEqual(result.data, { data: { chain: "btc" } });
});

test("brief without wallet surfaces 402 as payment_required", async () => {
  const client = new BriefClient({
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: "Payment required" }), {
        status: 402,
        headers: { "payment-required": paymentRequiredHeader("10000") },
      }),
  });
  await assert.rejects(client.getBrief(), (err: unknown) => {
    assert.ok(err instanceof BriefError);
    assert.equal(err.code, "payment_required");
    return true;
  });
});

test("paid brief: 402 -> signed retry -> settlement tx returned", async () => {
  const tx =
    "0x1111111111111111111111111111111111111111111111111111111111111111";
  let calls = 0;
  let sawPaymentHeader = false;
  const client = new BriefClient({
    privateKey: TEST_KEY,
    balanceChecker: async () => 14_714n,
    fetchImpl: async (input, init) => {
      calls += 1;
      const headers = new Headers(
        input instanceof Request ? input.headers : init?.headers,
      );
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "Payment required" }), {
          status: 402,
          headers: { "payment-required": paymentRequiredHeader("10000") },
        });
      }
      sawPaymentHeader =
        headers.has("payment-signature") || headers.has("x-payment");
      return new Response(JSON.stringify(BRIEF_BODY), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "payment-response": paymentResponseHeader(tx),
        },
      });
    },
  });

  const result = await client.getBrief();
  assert.equal(calls, 2);
  assert.equal(sawPaymentHeader, true);
  assert.equal(result.paid, true);
  assert.equal(result.settlement?.success, true);
  assert.equal(result.settlement?.transaction, tx);
  assert.equal(result.explorerUrl, `https://basescan.org/tx/${tx}`);
  assert.deepEqual(result.data, BRIEF_BODY);
});

test("insufficient balance fails precheck before any request", async () => {
  let calls = 0;
  const client = new BriefClient({
    privateKey: TEST_KEY,
    balanceChecker: async () => 5_000n, // $0.005 < $0.01
    fetchImpl: async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    },
  });
  await assert.rejects(client.getBrief(), (err: unknown) => {
    assert.ok(err instanceof BriefError);
    assert.equal(err.code, "insufficient_balance");
    return true;
  });
  assert.equal(calls, 0);
});

test("spend cap: price above cap is never signed", async () => {
  let calls = 0;
  const client = new BriefClient({
    privateKey: TEST_KEY,
    maxAmountRaw: 10_000n,
    balanceChecker: async () => 1_000_000n,
    fetchImpl: async () => {
      calls += 1;
      // Server suddenly asks $0.02 — above the $0.01 cap.
      return new Response(JSON.stringify({ error: "Payment required" }), {
        status: 402,
        headers: { "payment-required": paymentRequiredHeader("20000") },
      });
    },
  });
  await assert.rejects(client.getBrief(), (err: unknown) => {
    assert.ok(err instanceof BriefError);
    assert.ok(
      err.code === "spend_cap_exceeded" || err.code === "payment_failed",
      `unexpected code ${err.code}`,
    );
    return true;
  });
  assert.equal(calls, 1, "no paid retry may be attempted above the cap");
});

test("timeout aborts with code timeout", async () => {
  const client = new BriefClient({
    timeoutMs: 50,
    fetchImpl: (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  await assert.rejects(client.getSample(), (err: unknown) => {
    assert.ok(err instanceof BriefError);
    assert.equal(err.code, "timeout");
    return true;
  });
});

test("invalid JSON on 200 is invalid_response", async () => {
  const client = new BriefClient({
    fetchImpl: async () => new Response("<html>nope</html>", { status: 200 }),
  });
  await assert.rejects(client.getSample(), (err: unknown) => {
    assert.ok(err instanceof BriefError);
    assert.equal(err.code, "invalid_response");
    return true;
  });
});

test("tool falls back to free sample when no wallet is configured", async () => {
  const client = new BriefClient({
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/sample")) {
        return new Response(JSON.stringify({ data: { chain: "btc" } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ error: "Payment required" }), {
        status: 402,
        headers: { "payment-required": paymentRequiredHeader("10000") },
      });
    },
  });
  const result = await runGetMarketBrief(client, { allowFreeFallback: true });
  assert.equal(result.paid, false);
  assert.equal(result.settlementTx, null);
  assert.deepEqual(result.brief, { data: { chain: "btc" } });
});
