/** Private owner-direct preparation boundary; the registrar and physical transport supply actual authority. */
import { AsyncLocalStorage } from "node:async_hooks";
import { OrderRequest, UpdateIsolatedMarginRequest, UpdateLeverageRequest } from "@nktkas/hyperliquid/api/exchange";
import { canonicalize, createL1ActionHash } from "@nktkas/hyperliquid/signing";
import { parse } from "valibot";
import { hashTypedData, parseSignature, recoverTypedDataAddress, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { configHash, signedHlActionSchema, type SignedHlAction } from "../engine/types.ts";
import { SubmissionDeniedError } from "../exec/admission.ts";
import { hlNonceManager } from "./nonce.ts";
import { checkHlSizingAction, type HlActionSizing } from "../exec/hl-sizing.ts";

export interface HlPreparationOrigin { episode: string; step: number; attempt: number; operation: "resizeShort" | "addMargin" | "removeMargin" }
export interface PreparedHlRequest {
  schemaVersion: 1;
  kind: "prepared-hl-request.v1";
  origin: HlPreparationOrigin;
  network: "mainnet" | "testnet";
  account: Address;
  signer: Address;
  action: SignedHlAction["action"];
  nonce: number;
  expiresAfter: number;
  actionHash: Hex;
  typedDataHash: Hex;
  /** Original calculation witness; a concrete registrar must separately authenticate its inputs and plan. */
  sizing?: HlActionSizing;
  requestSha256: string;
}
export interface HlPreparationReceipt {
  requestSha256: string;
  notAfterUtcMs: number;
  assertCurrent(): void;
  /** After the original keep/beforeSend succeeds. Must independently verify exact durable key and journal origin. */
  recorded(signed: Readonly<SignedHlAction>): Promise<void>;
}
export type HlPreparation = (request: PreparedHlRequest) => Promise<HlPreparationReceipt>;
const deny = (): never => { throw new SubmissionDeniedError("verification-failed"); };
const uint = (n: number) => Number.isSafeInteger(n) && n >= 0;
function freeze<T>(x: T): T {
  if (x && typeof x === "object") { for (const value of Object.values(x)) freeze(value); Object.freeze(x); }
  return x;
}
function canonical(action: SignedHlAction["action"]): SignedHlAction["action"] {
  switch (action.type) {
    case "order": return canonicalize(OrderRequest.entries.action, parse(OrderRequest.entries.action, action));
    case "updateIsolatedMargin": return canonicalize(UpdateIsolatedMarginRequest.entries.action, parse(UpdateIsolatedMarginRequest.entries.action, action));
    case "updateLeverage": return canonicalize(UpdateLeverageRequest.entries.action, parse(UpdateLeverageRequest.entries.action, action));
    default: return deny();
  }
}
const agentData = (network: PreparedHlRequest["network"], connectionId: Hex) => ({
  domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" as const },
  types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
  primaryType: "Agent" as const,
  message: { source: network === "mainnet" ? "a" : "b", connectionId },
});
interface Context {
  origin: HlPreparationOrigin;
  action: SignedHlAction["action"];
  sizing?: HlActionSizing;
  expiresAfter: number;
  nonce?: number;
  signed?: SignedHlAction;
  current?: () => void;
  bind?: HlPreparationReceipt["recorded"];
  recording: boolean;
  recorded: boolean;
  closed: boolean;
}

/** One context per actual SDK call. Nonces are allocated inside the SDK's existing signer lock. */
export class PreparedHlSigner {
  readonly wallet: PrivateKeyAccount;
  private readonly contexts = new AsyncLocalStorage<Context>();
  constructor(private readonly network: PreparedHlRequest["network"], private readonly account: Address,
    wallet: PrivateKeyAccount, private readonly prepare: HlPreparation, private readonly now: () => number = Date.now) {
    if (!["mainnet", "testnet"].includes(network) || account.toLowerCase() !== wallet.address.toLowerCase() || typeof prepare !== "function") deny();
    this.wallet = { ...wallet, signTypedData: async args => {
      try {
        const c = this.context(), fixed = freeze(structuredClone(args));
        if (c.nonce === undefined || c.signed || c.current) deny();
        const nonce = c.nonce!;
        const actionHash = createL1ActionHash({ action: c.action, nonce, expiresAfter: c.expiresAfter });
        const typedDataHash = hashTypedData(agentData(network, actionHash));
        if (hashTypedData(fixed) !== typedDataHash) deny();
        const body = { schemaVersion: 1 as const, kind: "prepared-hl-request.v1" as const, origin: c.origin,
          network, account, signer: wallet.address, action: c.action, nonce, expiresAfter: c.expiresAfter, actionHash, typedDataHash,
          ...(c.sizing && { sizing: c.sizing }) };
        const request = freeze({ ...body, requestSha256: configHash(body) });
        const startUtc = now(), startMono = performance.now();
        if (!uint(startUtc) || startUtc >= c.expiresAfter) deny();
        const receipt = await prepare(request), digest = receipt?.requestSha256, expiry = receipt?.notAfterUtcMs;
        if (digest !== request.requestSha256 || !uint(expiry)) deny();
        const deadline = Math.min(c.expiresAfter, expiry), seal = receipt.assertCurrent.bind(receipt);
        c.bind = receipt.recorded.bind(receipt);
        const clock = () => {
          const utc = now(), elapsed = performance.now() - startMono;
          if (c.closed || !uint(utc) || utc < startUtc || utc >= deadline || elapsed < 0 || elapsed >= deadline - startUtc) deny();
        };
        c.current = () => {
          clock(); const returned: unknown = seal();
          if (returned !== undefined) { if (returned instanceof Promise) void returned.catch(() => {}); deny(); }
          clock();
        };
        c.current();
        const hex = await wallet.signTypedData(fixed);
        c.current();
        if ((await recoverTypedDataAddress({ ...agentData(network, actionHash), signature: hex })).toLowerCase() !== wallet.address.toLowerCase()) deny();
        c.current();
        const sig = parseSignature(hex);
        c.signed = freeze({ action: c.action, nonce, expiresAfter: c.expiresAfter,
          signature: { r: sig.r, s: sig.s, v: Number(sig.v ?? BigInt(27 + sig.yParity!)) } });
        return hex;
      } catch { return deny(); }
    } };
  }

  readonly nonceManager = (signer: string): number => {
    const c = this.context();
    if (signer.toLowerCase() !== this.account.toLowerCase() || c.nonce !== undefined) deny();
    const nonce = hlNonceManager(signer);
    if (!uint(nonce) || nonce <= 0 || nonce > c.expiresAfter) deny();
    c.nonce = nonce;
    return nonce;
  };

  async run<T>(action: SignedHlAction["action"], origin: HlPreparationOrigin | undefined, expiresAfter: number, call: () => Promise<T>, sizing?: HlActionSizing): Promise<T> {
    let c: Context;
    try {
      const o = structuredClone(origin);
      if (!o || !/^episode-[A-Za-z0-9-]+$/.test(o.episode) || !uint(o.step) || !uint(o.attempt) ||
        !["resizeShort", "addMargin", "removeMargin"].includes(o.operation) || !uint(expiresAfter) || expiresAfter <= this.now()) deny();
      const fixed = freeze(canonical(structuredClone(action)));
      const witness = sizing === undefined ? undefined : checkHlSizingAction(structuredClone(sizing), fixed, o!);
      c = { origin: freeze(o!), action: fixed, ...(witness && { sizing: witness }), expiresAfter, recording: false, recorded: false, closed: false };
    } catch { return deny(); }
    return this.contexts.run(c, async () => { try { return await call(); } finally { c.closed = true; } });
  }

  beforeRecord(payload: Record<string, unknown>): void {
    try {
      const c = this.context();
      if (c.recording || c.recorded) deny();
      this.match(c, payload); c.current!(); c.recording = true;
    } catch { deny(); }
  }

  async recorded(payload: Record<string, unknown>): Promise<void> {
    try {
      const c = this.context();
      if (!c.recording || c.recorded) deny();
      this.match(c, payload); c.current!();
      await c.bind!(freeze(structuredClone(c.signed!)));
      c.current!(); c.recorded = true;
    } catch { deny(); }
  }

  private context(): Context {
    const c = this.contexts.getStore(); if (!c || c.closed) return deny(); return c;
  }
  private match(c: Context, payload: Record<string, unknown>): void {
    if (!c.signed || !c.current || !c.bind || payload.vaultAddress != null ||
      Object.keys(payload).some(k => !["action", "nonce", "expiresAfter", "signature", "vaultAddress"].includes(k))) deny();
    const signed = signedHlActionSchema.parse({ action: payload.action, nonce: payload.nonce, expiresAfter: payload.expiresAfter, signature: payload.signature });
    // MessagePack uses insertion order. Preserve it, as well as the exact signature produced above.
    if (JSON.stringify(signed.action) !== JSON.stringify(c.signed!.action) || configHash(signed) !== configHash(c.signed)) deny();
  }
}
