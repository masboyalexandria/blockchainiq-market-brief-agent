/**
 * Blockchain IQ x402 market-brief client.
 *
 * Pays for `GET /api/x402/v1/brief` ($0.01 USDC on Base) using the official
 * x402 v2 client (`@x402/fetch` + `@x402/evm`, exact scheme, EIP-3009
 * `transferWithAuthorization` — the facilitator pays gas, the payer only
 * needs USDC).
 *
 * Payment safety, in order:
 *  1. Hard spend cap: a payment policy rejects any requirement whose amount
 *     exceeds `maxAmountRaw` (default 10000 = $0.01), whose network is not
 *     Base, or whose asset is not Base USDC. The client physically cannot
 *     sign a larger payment.
 *  2. Balance precheck: the wallet's USDC balance is read on-chain before
 *     any payment authorization is signed.
 *  3. One attempt only: `wrapFetchWithPayment` retries exactly once with the
 *     payment header; this module never loops a second paid attempt.
 *  4. Settlement receipt: the `PAYMENT-RESPONSE` header is decoded and the
 *     settlement transaction hash is returned to the caller.
 */
import { ExactEvmScheme } from "@x402/evm";
import {
  decodePaymentResponseHeader,
  wrapFetchWithPayment,
  x402Client,
} from "@x402/fetch";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

export const BASE_NETWORK = "eip155:8453" as const;
export const BASE_USDC: Address =
  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const DEFAULT_BASE_URL = "https://www.blockchainiq.co";
export const BRIEF_PATH = "/api/x402/v1/brief";
export const SAMPLE_PATH = "/api/x402/v1/sample";
/** $0.01 in USDC raw units (6 decimals) — the brief's listed price. */
export const BRIEF_PRICE_RAW = 10_000n;

export type BriefErrorCode =
  | "payment_required"
  | "insufficient_balance"
  | "spend_cap_exceeded"
  | "timeout"
  | "invalid_response"
  | "http_error"
  | "payment_failed";

export class BriefError extends Error {
  readonly code: BriefErrorCode;
  constructor(code: BriefErrorCode, message: string) {
    super(message);
    this.name = "BriefError";
    this.code = code;
  }
}

export interface Settlement {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
}

export interface BriefResult {
  /** Parsed JSON body returned by Blockchain IQ. */
  data: unknown;
  /** True when the paid endpoint was used, false for the free sample. */
  paid: boolean;
  /** Settlement receipt; present only for a paid call. */
  settlement?: Settlement;
  /** Basescan link for the settlement transaction, when available. */
  explorerUrl?: string;
}

export interface BriefClientOptions {
  /** EVM private key (0x…). Omit to use only the free sample endpoint. */
  privateKey?: Hex;
  /** API origin. Default https://www.blockchainiq.co */
  baseUrl?: string;
  /**
   * Hard cap on a single payment, in USDC raw units (6 decimals).
   * Default 10000 ($0.01). Requirements above the cap are never signed.
   */
  maxAmountRaw?: bigint;
  /** Per-request timeout in ms. Default 30_000. */
  timeoutMs?: number;
  /** Base RPC URL for the balance precheck. Default https://mainnet.base.org */
  rpcUrl?: string;
  /** Injectable fetch (tests). Default globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable balance reader (tests). Default on-chain USDC balanceOf. */
  balanceChecker?: (address: Address) => Promise<bigint>;
}

const ERC20_BALANCE_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

export class BriefClient {
  readonly payerAddress?: Address;
  private readonly baseUrl: string;
  private readonly maxAmountRaw: bigint;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly balanceChecker: (address: Address) => Promise<bigint>;
  private readonly paidFetch?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;

  constructor(options: BriefClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.maxAmountRaw = options.maxAmountRaw ?? BRIEF_PRICE_RAW;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;

    const rpcUrl = options.rpcUrl ?? "https://mainnet.base.org";
    this.balanceChecker =
      options.balanceChecker ??
      (async (address: Address) => {
        const publicClient = createPublicClient({
          chain: base,
          transport: http(rpcUrl),
        });
        return publicClient.readContract({
          address: BASE_USDC,
          abi: ERC20_BALANCE_ABI,
          functionName: "balanceOf",
          args: [address],
        });
      });

    if (options.privateKey) {
      const account = privateKeyToAccount(options.privateKey);
      this.payerAddress = account.address;
      const cap = this.maxAmountRaw;
      const client = new x402Client()
        .register(BASE_NETWORK, new ExactEvmScheme(account))
        // Spend-cap policy: only Base USDC, only up to the cap. Anything
        // else is filtered out before a signature can be produced.
        .registerPolicy((_version, requirements) =>
          requirements.filter(
            (r) =>
              r.network === BASE_NETWORK &&
              r.asset.toLowerCase() === BASE_USDC.toLowerCase() &&
              BigInt(r.amount) <= cap,
          ),
        );
      this.paidFetch = wrapFetchWithPayment(this.fetchImpl, client);
    }
  }

  /** Free sample endpoint — no wallet, no payment. */
  async getSample(): Promise<BriefResult> {
    const data = await this.getJson(`${this.baseUrl}${SAMPLE_PATH}`, false);
    return { data, paid: false };
  }

  /**
   * Paid market brief ($0.01 USDC on Base).
   *
   * Throws BriefError with a machine-readable `code`:
   * - `payment_required`     no wallet configured; server answered 402
   * - `insufficient_balance` wallet USDC balance below the price (precheck)
   * - `spend_cap_exceeded`   server asked for more than the configured cap
   * - `timeout`              request exceeded timeoutMs
   * - `invalid_response`     200 but body was not valid JSON
   * - `http_error`           other non-200 status
   * - `payment_failed`       payment authorization/settlement failed
   */
  async getBrief(): Promise<BriefResult> {
    const url = `${this.baseUrl}${BRIEF_PATH}`;

    if (!this.paidFetch || !this.payerAddress) {
      // No wallet: surface the 402 honestly instead of pretending.
      const res = await this.fetchWithTimeout(url);
      if (res.status === 402) {
        throw new BriefError(
          "payment_required",
          "The market brief costs $0.01 USDC on Base (x402). " +
            "Set PRIVATE_KEY to a funded Base wallet, or use getSample() for the free endpoint.",
        );
      }
      const data = await this.parseJson(res);
      return { data, paid: false };
    }

    // Balance precheck — never sign an authorization the wallet can't cover.
    const balance = await this.balanceChecker(this.payerAddress);
    if (balance < BRIEF_PRICE_RAW) {
      throw new BriefError(
        "insufficient_balance",
        `Wallet ${this.payerAddress} holds ${balance} USDC raw units on Base; ` +
          `the brief costs ${BRIEF_PRICE_RAW} ($0.01). Fund the wallet and retry.`,
      );
    }

    let res: Response;
    try {
      res = await this.fetchWithTimeout(url, this.paidFetch);
    } catch (err) {
      if (err instanceof BriefError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // The policy filtered out every requirement (price above cap, wrong
      // network/asset): the x402 client refuses to create a payment.
      if (/no payment|not supported|no matching|requirements/i.test(message)) {
        throw new BriefError(
          "spend_cap_exceeded",
          `Server payment requirements exceed the configured spend cap ` +
            `(${this.maxAmountRaw} USDC raw units on Base) or use an unsupported rail: ${message}`,
        );
      }
      throw new BriefError("payment_failed", `x402 payment failed: ${message}`);
    }

    if (res.status === 402) {
      throw new BriefError(
        "payment_failed",
        "Server still returned 402 after the payment attempt; the payment was not accepted. " +
          "No second attempt was made.",
      );
    }
    const data = await this.parseJson(res);

    const header =
      res.headers.get("payment-response") ??
      res.headers.get("x-payment-response");
    let settlement: Settlement | undefined;
    if (header) {
      try {
        const decoded = decodePaymentResponseHeader(header);
        settlement = {
          success: decoded.success,
          transaction: decoded.transaction,
          network: decoded.network,
          payer: decoded.payer,
        };
      } catch {
        // Body arrived; a malformed receipt header must not hide the data.
        settlement = undefined;
      }
    }

    return {
      data,
      paid: true,
      settlement,
      explorerUrl: settlement?.transaction
        ? `https://basescan.org/tx/${settlement.transaction}`
        : undefined,
    };
  }

  private async getJson(url: string, _paid: boolean): Promise<unknown> {
    const res = await this.fetchWithTimeout(url);
    return this.parseJson(res);
  }

  private async fetchWithTimeout(
    url: string,
    fetchFn: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = this.fetchImpl,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === "AbortError" || /abort/i.test(err.message))
      ) {
        throw new BriefError(
          "timeout",
          `Request to ${url} timed out after ${this.timeoutMs} ms.`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseJson(res: Response): Promise<unknown> {
    const text = await res.text();
    if (!res.ok) {
      throw new BriefError(
        "http_error",
        `Blockchain IQ answered HTTP ${res.status}: ${text.slice(0, 200)}`,
      );
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new BriefError(
        "invalid_response",
        `Expected JSON but received: ${text.slice(0, 200)}`,
      );
    }
  }
}

/** Convenience factory reading configuration from the environment. */
export function briefClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BriefClient {
  const privateKey = env.PRIVATE_KEY?.trim();
  const maxUsdc = env.MAX_PAYMENT_USDC?.trim();
  return new BriefClient({
    privateKey: privateKey ? (privateKey as Hex) : undefined,
    baseUrl: env.BLOCKCHAINIQ_BASE_URL?.trim() || undefined,
    rpcUrl: env.BASE_RPC_URL?.trim() || undefined,
    maxAmountRaw: maxUsdc
      ? BigInt(Math.round(Number(maxUsdc) * 1_000_000))
      : undefined,
  });
}
