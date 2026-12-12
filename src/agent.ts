/**
 * Agent wiring example (Vercel AI SDK `generateText` + tool calling).
 *
 * The demo (`npm run demo`) does not need an LLM key — it invokes the tool
 * directly so anyone can verify the x402 payment path with only a funded
 * Base wallet. This module shows how the same tool drops into an agent loop
 * once you plug in a model provider:
 *
 * ```ts
 * import { openai } from "@ai-sdk/openai"; // or any AI SDK provider
 * import { runBriefAgent } from "./agent.js";
 *
 * const answer = await runBriefAgent(openai("gpt-4o-mini"));
 * console.log(answer);
 * ```
 */
import { generateText, stepCountIs, type LanguageModel } from "ai";
import { getMarketBrief } from "./tool.js";

export async function runBriefAgent(model: LanguageModel): Promise<string> {
  const { text } = await generateText({
    model,
    tools: { getMarketBrief },
    stopWhen: stepCountIs(3),
    system:
      "You are a market research agent. Before answering, call getMarketBrief " +
      "to ground yourself in current data. Cite the figures you use, mention " +
      "whether the brief was paid or the free sample, and never present the " +
      "data as investment advice.",
    prompt:
      "Give me a short market read: what moved, what events are coming in " +
      "the next 48 hours, and what risk flags stand out?",
  });
  return text;
}
