/**
 * Demo CLI — the exact judge path.
 *
 *   npm install
 *   cp .env.example .env   # set PRIVATE_KEY to a Base wallet holding ≥ $0.01 USDC
 *   npm run demo           # makes ONE paid x402 call and prints the settlement tx
 *
 * Without PRIVATE_KEY the demo calls the free sample endpoint instead and
 * says so — no payment is attempted.
 */
import { BriefError, briefClientFromEnv } from "./client.js";
import { runGetMarketBrief } from "./tool.js";

// Load .env if present (Node ≥ 21.7); environment variables win.
try {
  process.loadEnvFile(".env");
} catch {
  // No .env file — rely on the shell environment / free fallback.
}

async function main(): Promise<void> {
  const client = briefClientFromEnv();

  if (client.payerAddress) {
    console.log(`Payer wallet: ${client.payerAddress} (Base)`);
    console.log("Calling getMarketBrief — one paid x402 call, $0.01 USDC, hard-capped…\n");
  } else {
    console.log("No PRIVATE_KEY set — running the free sample path (no payment).\n");
  }

  const result = await runGetMarketBrief(client, { allowFreeFallback: true });

  console.log(JSON.stringify(result, null, 2));

  if (result.error) {
    console.error(`\nFailed (${result.error.code}): ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (result.paid) {
    console.log(`\nPaid ✓  settlement tx: ${result.settlementTx}`);
    console.log(`        ${result.explorerUrl}`);
  } else {
    console.log("\nFree sample returned (no payment made).");
  }
}

main().catch((err: unknown) => {
  if (err instanceof BriefError) {
    console.error(`Failed (${err.code}): ${err.message}`);
  } else {
    console.error("Failed:", err instanceof Error ? err.message : err);
  }
  process.exitCode = 1;
});
