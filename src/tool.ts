/**
 * Vercel AI SDK tool: `getMarketBrief`.
 *
 * An agent calls this tool when it needs a current crypto market read. The
 * tool buys Blockchain IQ's market brief over x402 ($0.01 USDC on Base,
 * hard-capped) when a wallet is configured, and transparently falls back to
 * the free sample endpoint when it is not — the agent always gets data, and
 * the result says plainly whether it was paid or free.
 */
import { tool } from "ai";
import { z } from "zod";
import { BriefClient, BriefError, briefClientFromEnv } from "./client.js";

export interface MarketBriefToolResult {
  paid: boolean;
  settlementTx: string | null;
  explorerUrl: string | null;
  note?: string;
  error?: { code: string; message: string };
  brief: unknown;
}

/** Plain runner behind the tool — also what the demo CLI calls. */
export async function runGetMarketBrief(
  client: BriefClient,
  input: { allowFreeFallback?: boolean } = {},
): Promise<MarketBriefToolResult> {
  const allowFreeFallback = input.allowFreeFallback ?? true;
  try {
    const result = await client.getBrief();
    return {
      paid: result.paid,
      settlementTx: result.settlement?.transaction ?? null,
      explorerUrl: result.explorerUrl ?? null,
      brief: result.data,
    };
  } catch (err) {
    const code = err instanceof BriefError ? err.code : "payment_failed";
    const message = err instanceof Error ? err.message : String(err);
    if (
      allowFreeFallback &&
      (code === "payment_required" || code === "insufficient_balance")
    ) {
      const sample = await client.getSample();
      return {
        paid: false,
        settlementTx: null,
        explorerUrl: null,
        note: `Paid brief unavailable (${code}: ${message}) — returning the free sample instead.`,
        brief: sample.data,
      };
    }
    return {
      paid: false,
      settlementTx: null,
      explorerUrl: null,
      error: { code, message },
      brief: null,
    };
  }
}

export function createGetMarketBriefTool(client: BriefClient) {
  return tool({
    description:
      "Get Blockchain IQ's crypto market brief (BTC, ETH, SOL, XRP prices with " +
      "24h/7d/30d moves, ranks, and crypto events in the next 48h). " +
      "Costs $0.01 USDC on Base via x402 when a wallet is configured; " +
      "otherwise returns the free sample dataset. Use it as the opening " +
      "call of a trading, portfolio, or research agent loop.",
    inputSchema: z.object({
      allowFreeFallback: z
        .boolean()
        .default(true)
        .describe(
          "If no wallet is configured (or payment is impossible), return the free sample instead of failing.",
        ),
    }),
    execute: async ({ allowFreeFallback }) =>
      runGetMarketBrief(client, { allowFreeFallback }),
  });
}

/** Ready-to-use tool configured from environment variables. */
export const getMarketBrief = createGetMarketBriefTool(briefClientFromEnv());
