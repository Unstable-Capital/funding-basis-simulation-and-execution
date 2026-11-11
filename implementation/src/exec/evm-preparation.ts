import { validateExecutionTerms, type BuilderExecutionTerms } from "../markets/execution-terms.ts";
/** Private prepared-call boundary. Exact transaction bytes are never telemetry. Not a standalone spend permit. */
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex, type TransactionSerialized } from "viem";
import { configHash } from "../engine/types.ts";
import type { BaseTxKey } from "../chain/txlane.ts";
import { SubmissionDeniedError } from "./admission.ts";

export interface EvmPreparationOrigin {
  episode: string;
  step: number;
  attempt: number;
  operation: "resizeLong" | "borrow" | "repay" | "settlement";
  /** Index in the actual builder's call list. Settlement/cancellation has no new builder list. */
  ordinal: number | null;
  total: number | null;
}
export interface PreparedEvmRequest {
  schemaVersion: 1;
  kind: "prepared-evm-request.v1";
  origin: EvmPreparationOrigin;
  chainId: number;
  account: Hex;
  to: Hex;
  data: Hex;
  value: "0";
  nonce: number;
  gas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  deadline: number;
  cancelOf: Hex | null;
  /** Exact builder result for this calldata. Missing means unsupported; cancellations have no economic builder. */
  builder: BuilderExecutionTerms | null;
  requestSha256: string;
}
export interface EvmPreparationReceipt {
  requestSha256: string;
  notAfterUtcMs: number;
  assertCurrent(): void;
  /** Called only after the exact signed key has been fsynced and found by the nonce allocator. */
  recorded(key: Readonly<BaseTxKey>): Promise<void>;
}
export type EvmPreparation = (request: PreparedEvmRequest) => Promise<EvmPreparationReceipt>;
const deny = (): never => { throw new SubmissionDeniedError("verification-failed"); };
const uint = (x: number) => Number.isSafeInteger(x) && x >= 0;
const address = (s: unknown) => typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);

export async function prepareEvm(admit: EvmPreparation, input: Omit<PreparedEvmRequest, "schemaVersion" | "kind" | "requestSha256">,
  now: () => number): Promise<{ request: PreparedEvmRequest; assertCurrent(): void; validateSigned(key: BaseTxKey): Promise<void>; recorded(key: BaseTxKey): Promise<void> }> {
  try {
    const startUtc = now(), startMono = performance.now();
    const body = structuredClone({ schemaVersion: 1 as const, kind: "prepared-evm-request.v1" as const, ...input });
    const o = body.origin;
    if (!uint(startUtc) || !uint(body.deadline) || body.deadline <= startUtc || !o || !/^episode-[A-Za-z0-9-]+$/.test(o.episode) ||
      !uint(o.step) || !uint(o.attempt) || !["resizeLong", "borrow", "repay", "settlement"].includes(o.operation) ||
      (o.operation === "settlement" ? o.ordinal !== null || o.total !== null : !uint(o.ordinal!) || !uint(o.total!) || o.total! <= o.ordinal!) ||
      !address(body.account) || !address(body.to) || !Number.isSafeInteger(body.chainId) || body.chainId <= 0 || !uint(body.nonce) ||
      body.value !== "0" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(body.data) ||
      ![body.gas, body.maxFeePerGas, body.maxPriorityFeePerGas].every(s => /^(0|[1-9][0-9]*)$/.test(s)) ||
      BigInt(body.gas) <= 0n || BigInt(body.maxFeePerGas) <= 0n || BigInt(body.maxPriorityFeePerGas) > BigInt(body.maxFeePerGas) ||
      body.cancelOf !== null && !/^0x[0-9a-fA-F]{64}$/.test(body.cancelOf)) deny();
    if (body.builder !== null) validateExecutionTerms(body.builder, body);
    const freeze = (x: unknown): void => { if (x && typeof x === "object") { for (const value of Object.values(x)) freeze(value); Object.freeze(x); } };
    freeze(body);
    const request = Object.freeze({ ...body, requestSha256: configHash(body) });
    const receipt = await admit(request);
    const receiptDigest = receipt?.requestSha256, receiptDeadline = receipt?.notAfterUtcMs;
    if (!receipt || receiptDigest !== request.requestSha256 || !uint(receiptDeadline)) deny();
    const deadline = Math.min(request.deadline, receiptDeadline), seal = receipt.assertCurrent.bind(receipt), recorded = receipt.recorded.bind(receipt);
    if (!uint(deadline)) deny();
    const checkClock = () => {
      const at = now(), elapsed = performance.now() - startMono;
      if (!uint(at) || at < startUtc || at >= deadline || elapsed < 0 || elapsed >= deadline - startUtc) deny();
    };
    const assertCurrent = () => {
      try {
        checkClock(); const returned: unknown = seal();
        if (returned !== undefined) { if (returned instanceof Promise) void returned.catch(() => {}); deny(); }
        checkClock();
      } catch { deny(); }
    };
    assertCurrent();
    const validateSigned = async (key: BaseTxKey) => {
      try {
        const frozen = Object.freeze(structuredClone(key)), tx = parseTransaction(frozen.raw);
        if (frozen.kind !== "baseTx" || frozen.hash !== keccak256(frozen.raw) || frozen.nonce !== request.nonce || frozen.deadline !== request.deadline ||
          (frozen.cancelOf ?? null) !== request.cancelOf || tx.type !== "eip1559" || tx.chainId !== request.chainId ||
          tx.to?.toLowerCase() !== request.to.toLowerCase() || (tx.data ?? "0x") !== request.data || (tx.value ?? 0n) !== 0n ||
          tx.nonce !== request.nonce || tx.gas !== BigInt(request.gas) || tx.maxFeePerGas !== BigInt(request.maxFeePerGas) ||
          tx.maxPriorityFeePerGas !== BigInt(request.maxPriorityFeePerGas) || tx.accessList?.length ||
          (await recoverTransactionAddress({ serializedTransaction: frozen.raw as TransactionSerialized })).toLowerCase() !== request.account.toLowerCase()) deny();
        assertCurrent();
      } catch { deny(); }
    };
    return { request, assertCurrent, validateSigned, recorded: async key => {
      try {
        const frozen = Object.freeze(structuredClone(key)); await validateSigned(frozen);
        await recorded(frozen); assertCurrent();
      } catch { deny(); }
    } };
  } catch { return deny(); }
}
