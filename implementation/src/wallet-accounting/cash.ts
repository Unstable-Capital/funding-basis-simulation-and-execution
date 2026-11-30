import { formatUnits, parseUnits } from "viem";
import { z } from "zod";
import { bridgeAddresses } from "../bridge/addresses.ts";
import type { Sample, BridgeRecord } from "../health-report/model.ts";
import type { RunEvidenceReport } from "../run-evidence/collect.ts";
import { fixed, hash } from "./oracle.ts";
import type { RpcRead, WalletReads } from "./source.ts";

const routes = bridgeAddresses("mainnet", "base");
const token = routes.evm.usdc.toLowerCase();
const transfer = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const stamp = z.number().int().nonnegative().safe();
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const quantity = (s: unknown) => {
  if (typeof s !== "string" || !/^0x[a-fA-F0-9]{1,64}$/.test(s)) throw new Error("invalid_quantity");
  return BigInt(s);
};
const amount = (v: unknown, digits = 6) => {
  const s = fixed.parse(v);
  if ((s.split(".")[1]?.length ?? 0) > digits && !/^0*$/.test(s.split(".")[1]!.slice(digits)))
    throw new Error("invalid_precision");
  return parseUnits(s, digits);
};
const micro = (n: bigint) => formatUnits(n, 6);
const hex = (n: number) => "0x" + n.toString(16);
const unique = <T>(xs: T[]) => {
  if (xs.length !== 1) throw new Error("ambiguous_identity");
  return xs[0]!;
};
const endpointSchema = z.strictObject({
  process: z.string().uuid(),
  event: stamp,
  hlTimeMs: stamp,
  baseBlock: stamp,
  baseHash: hash,
  baseUtcMs: stamp,
  baseUsdc: fixed,
  baseWei: z.string().regex(/^\d{1,78}$/),
  hyperCoreUsdc: fixed,
});
type Endpoint = z.infer<typeof endpointSchema>;
const movementSchema = z.strictObject({
  bridge: z.string().regex(/^bridge-[A-Za-z0-9-]{1,100}$/),
  timeMs: stamp,
  ledgerHash: hash,
  direction: z.enum(["toHyperCore", "fromHyperCore"]),
  amountUsdc: fixed,
  walletSendFeeUsdc: fixed,
  protocolFeeUsdc: fixed,
});
export const cashSchema = z.strictObject({
  opening: endpointSchema,
  closing: endpointSchema,
  bridgeMovements: z.array(movementSchema).max(500),
  baseTransfers: stamp,
  fills: stamp,
  fundingPayments: stamp,
  baseTradingAndLendingUsdc: fixed,
  hyperCoreRoundTripUsdc: fixed,
  fillFeesUsdc: fixed,
  fundingUsdc: fixed,
  cctpFeesUsdc: fixed,
  sendFeesUsdc: fixed,
  openingStableUsdc: fixed,
  closingStableUsdc: fixed,
  measuredChangeUsdc: fixed,
  reconstructedChangeUsdc: fixed,
  differenceUsdc: fixed,
  nativeWalletDecreaseWei: z.string().regex(/^-?\d{1,78}$/),
});
async function endpoint(s: Sample, owner: string, reads: WalletReads, signal: AbortSignal): Promise<Endpoint> {
  const n = s.strategyNav,
    c = n?.components;
  if (
    !s.readable ||
    n?.status !== "observed" ||
    !c ||
    !["default", "disabled"].includes(n.abstraction ?? "") ||
    s.collateral !== 0 ||
    s.short !== 0 ||
    s.debtUsd !== 0 ||
    s.inFlight !== false ||
    c.collateralUsd !== 0 ||
    c.debtUsd !== 0 ||
    !Number.isSafeInteger(s.baseBlock) ||
    !Number.isSafeInteger(s.hlAccountAtMs)
  )
    throw new Error("flat_endpoints_unavailable");
  const block = s.baseBlock!,
    tag = hex(block);
  const [raw] = await reads.base([{ method: "eth_getBlockByNumber", params: [tag, false] }], signal);
  const h = z.object({ number: z.string(), hash, timestamp: z.string() }).parse(raw);
  if (quantity(h.number) !== BigInt(block)) throw new Error("block_mismatch");
  const anchor = { blockHash: h.hash, requireCanonical: true },
    data = "0x70a08231" + owner.slice(2).padStart(64, "0");
  const [stable, native] = await reads.base(
    [
      { method: "eth_call", params: [{ to: token, data }, anchor] },
      { method: "eth_getBalance", params: [owner, anchor] },
    ],
    signal,
  );
  const stableUnits = quantity(stable);
  if (stableUnits !== amount(String(c.walletStablesUsd))) throw new Error("base_endpoint_mismatch");
  return endpointSchema.parse({
    process: s.processRunId,
    event: s.eventSeq,
    hlTimeMs: s.hlAccountAtMs,
    baseBlock: block,
    baseHash: h.hash,
    baseUtcMs: Number(quantity(h.timestamp)) * 1000,
    baseUsdc: micro(stableUnits),
    baseWei: String(quantity(native)),
    hyperCoreUsdc: micro(amount(String(c.perpEquityUsd)) + amount(String(c.freeSpotUsdc))),
  });
}
async function baseFlows(
  a: Endpoint,
  b: Endpoint,
  owner: string,
  e: RunEvidenceReport,
  reads: WalletReads,
  signal: AbortSignal,
) {
  const topic = "0x" + owner.slice(2).padStart(64, "0");
  const totals = new Map<string, bigint>(),
    seen = new Map<string, string>();
  const known = new Map(
    e.evmTransactions
      .filter(
        (t) => t.chainId === 8453 && t.withinWindow === true && t.coverage === "verified" && t.receiptStatus === "success",
      )
      .map((t) => [t.hash, t]),
  );
  // Keep each provider response bounded even on long runs. Both range ends are canonical-accounted below.
  for (let from = a.baseBlock + 1; from <= b.baseBlock; from += 8000) {
    const to = Math.min(b.baseBlock, from + 7999);
    const requests: RpcRead[] = [
      [transfer, topic],
      [transfer, null, topic],
    ].map((topics) => ({
      method: "eth_getLogs",
      params: [{ address: token, topics, fromBlock: hex(from), toBlock: hex(to) }],
    }));
    for (const result of await reads.base(requests, signal)) {
      if (!Array.isArray(result) || result.length >= 10000) throw new Error("base_range_incomplete");
      for (const log of result) {
        const tx = known.get(hash.parse(log.transactionHash)),
          height = Number(quantity(log.blockNumber));
        if (
          log.removed !== false ||
          log.address?.toLowerCase() !== token ||
          log.topics?.length !== 3 ||
          log.topics[0] !== transfer ||
          !tx?.block ||
          height !== tx.block.number ||
          log.blockHash !== tx.block.hash ||
          height < from ||
          height > to ||
          !/^0x[0-9a-f]{64}$/i.test(log.data) ||
          !log.topics.slice(1).every((v: unknown) => typeof v === "string" && /^0x0{24}[0-9a-f]{40}$/.test(v)) ||
          !["open", "close", "borrow", "repay", "bridge", "swap"].includes(tx.role)
        )
          throw new Error("unclassified_base_flow");
        const incoming = log.topics[2] === topic,
          outgoing = log.topics[1] === topic;
        if (!incoming && !outgoing) throw new Error("base_transfer_mismatch");
        const id = tx.hash + ":" + quantity(log.logIndex),
          fingerprint = [log.blockHash, ...log.topics, log.data].join(":");
        if (seen.has(id)) {
          if (seen.get(id) !== fingerprint) throw new Error("duplicate_conflict");
          continue;
        }
        seen.set(id, fingerprint);
        totals.set(tx.hash, (totals.get(tx.hash) ?? 0n) + quantity(log.data) * (BigInt(incoming) - BigInt(outgoing)));
      }
    }
  }
  const blocks = await reads.base(
    [a, b].map((ep) => ({ method: "eth_getBlockByNumber", params: [hex(ep.baseBlock), false] })),
    signal,
  );
  for (const [i, ep] of [a, b].entries())
    if (z.object({ hash, number: z.literal(hex(ep.baseBlock)) }).parse(blocks[i]).hash !== ep.baseHash)
      throw new Error("base_endpoint_reorg");
  const change = [...totals.values()].reduce((s, v) => s + v, 0n);
  if (change !== amount(b.baseUsdc) - amount(a.baseUsdc)) throw new Error("base_transfer_residual");
  return { totals, count: seen.size, change };
}
const rawFill = z.object({
  oid: stamp,
  tid: stamp,
  hash,
  time: stamp,
  coin: z.enum(["BTC", "ETH"]),
  side: z.enum(["A", "B"]),
  sz: fixed,
  px: fixed,
  fee: fixed,
  feeToken: z.literal("USDC"),
});
const rawLedger = z.object({
  hash,
  time: stamp,
  delta: z.object({
    type: z.literal("send"),
    user: address,
    destination: address,
    sourceDex: z.string().max(20),
    destinationDex: z.string().max(20),
    token: z.literal("USDC"),
    amount: fixed,
    fee: fixed,
    nativeTokenFee: fixed,
    feeToken: z.string().max(10),
  }),
});
export async function collectCash(
  e: RunEvidenceReport,
  samples: Sample[],
  bridges: BridgeRecord[],
  reads: WalletReads,
  signal: AbortSignal,
) {
  const { startTime, endTime } = e.journal.window,
    owner = address.parse(e.account);
  if (
    e.network !== "mainnet" ||
    owner !== e.evmAccount ||
    e.evmTransactions.some((t) => t.withinWindow !== false && ![8453, 999].includes(t.chainId))
  )
    throw new Error("unsupported_wallet");
  const ss = samples.filter((s) => s.atMs >= startTime && s.atMs <= endTime).sort((l, r) => l.atMs - r.atMs);
  if (ss.length < 2) throw new Error("flat_endpoints_unavailable");
  const [a, b] = await Promise.all([endpoint(ss[0]!, owner, reads, signal), endpoint(ss.at(-1)!, owner, reads, signal)]);
  if (b.baseBlock <= a.baseBlock || b.hlTimeMs <= a.hlTimeMs || b.baseUtcMs < a.baseUtcMs) throw new Error("endpoint_order");
  if (
    e.journal.omittedBridgeRecords ||
    e.evmTransactions.some(
      (t) =>
        t.chainId === 8453 &&
        t.withinWindow !== false &&
        (!t.block ||
          t.withinWindow !== true ||
          t.coverage !== "verified" ||
          t.block.number <= a.baseBlock ||
          t.block.number > b.baseBlock),
    )
  )
    throw new Error("base_interval_incomplete");
  const [base, rawFills, rawSends] = await Promise.all([
    baseFlows(a, b, owner, e, reads, signal),
    reads.history("userFillsByTime", owner, a.hlTimeMs, b.hlTimeMs, signal),
    reads.history("userNonFundingLedgerUpdates", owner, a.hlTimeMs, b.hlTimeMs, signal),
  ]);
  // Exact endpoint window. Reject potentially truncated public pages (500 blocks is the smaller venue cap).
  const fills = z.array(rawFill).max(499).parse(rawFills),
    sends = z.array(rawLedger).max(499).parse(rawSends);
  if ([...fills, ...sends].some((r) => r.time <= a.hlTimeMs || r.time > b.hlTimeMs)) throw new Error("history_window");
  const keyed = new Map<
    string,
    {
      side: string;
      coin: string;
      size: string;
      price: string | undefined;
      fee: string | undefined;
      feeToken: string | undefined;
      time: number;
    }
  >();
  for (const o of e.hyperliquid.orders) {
    if (o.coverage === "not-applied" && !o.fills.length) continue;
    if (o.coverage !== "verified" || o.quantityComplete !== true) throw new Error("order_coverage");
    for (const f of o.fills) {
      const id = [f.transactionHash, f.oid, f.tid].join("/");
      if (!f.withinWindow || f.timeMs <= a.hlTimeMs || f.timeMs > b.hlTimeMs || keyed.has(id))
        throw new Error("fill_window");
      keyed.set(id, {
        side: o.side === "sell" ? "A" : "B",
        coin: o.coin,
        size: f.size,
        price: f.price,
        fee: f.fee,
        feeToken: f.feeToken,
        time: f.timeMs,
      });
    }
  }
  const positions = new Map<string, bigint>();
  let gross = 0n,
    fees = 0n;
  for (const f of fills) {
    const id = [f.hash, f.oid, f.tid].join("/"),
      ref = keyed.get(id);
    const size = amount(f.sz, 8),
      price = amount(f.px, 8),
      fee = amount(f.fee);
    if (
      !ref ||
      ref.coin !== f.coin ||
      ref.side !== f.side ||
      ref.time !== f.time ||
      size <= 0 ||
      price <= 0 ||
      size !== amount(ref.size, 8) ||
      price !== amount(ref.price, 8) ||
      fee !== amount(ref.fee) ||
      ref.feeToken !== f.feeToken
    )
      throw new Error("fill_identity");
    keyed.delete(id);
    const sign = f.side === "A" ? 1n : -1n;
    positions.set(f.coin, (positions.get(f.coin) ?? 0n) + sign * size);
    gross += sign * size * price;
    fees += fee;
  }
  if (keyed.size || [...positions.values()].some((q) => q !== 0n) || gross % 10n ** 10n !== 0n)
    throw new Error("fill_residual");
  const f = e.hyperliquid.funding;
  if (f.coverage !== "reported-window" || !f.apiWindowComplete || f.startTime > a.hlTimeMs || f.endTime < b.hlTimeMs)
    throw new Error("funding_coverage");
  let funding = 0n,
    fundingPayments = 0;
  for (const v of f.entries)
    if (v.timeMs >= a.hlTimeMs && v.timeMs <= b.hlTimeMs) {
      if (v.timeMs === a.hlTimeMs || !positions.has(v.coin)) throw new Error("funding_scope");
      funding += amount(v.usdc);
      fundingPayments++;
    }
  const matched = new Set<string>(),
    baseHashes = new Set<string>(),
    ledgerIds = new Set<string>();
  const moves = [];
  let sendFees = 0n,
    protocolFees = 0n,
    baseBridge = 0n,
    hlBridge = 0n;
  for (const s of sends) {
    const d = s.delta,
      incoming =
        d.destination === owner &&
        d.user === routes.hyperEvm.coreDepositWallet.toLowerCase() &&
        d.sourceDex === "spot" &&
        d.destinationDex === "";
    const outgoing =
      d.user === owner &&
      d.destination === "0x2000000000000000000000000000000000000000" &&
      d.sourceDex === "" &&
      d.destinationDex === "spot";
    const amt = amount(d.amount),
      charged = amount(d.fee);
    if (
      (!incoming && !outgoing) ||
      ledgerIds.has(s.hash) ||
      amt <= 0n ||
      charged < 0n ||
      (outgoing && (amount(d.nativeTokenFee) !== 0n || (charged !== 0n && d.feeToken !== "USDC")))
    )
      throw new Error("unclassified_ledger");
    const br = unique(
      bridges.filter(
        (t) =>
          t.status === "arrived" &&
          t.direction === (incoming ? "toHyperCore" : "fromHyperCore") &&
          (incoming ? ["cctp-fast", "cctp-standard"].includes(t.route ?? "") : t.route === "cctp-withdraw") &&
          t.amountUsd !== undefined &&
          t.attestedProtocolFeeBaseUnits !== undefined &&
          t.startMs - 2000 <= s.time &&
          s.time <= t.lastMs + 5000 &&
          amount(String(t.amountUsd)) - (incoming ? BigInt(t.attestedProtocolFeeBaseUnits) : 0n) === amt,
      ),
    );
    const cost = BigInt(br.attestedProtocolFeeBaseUnits!),
      principal = amount(String(br.amountUsd)),
      baseHash = hash.parse(incoming ? br.sourceTx : br.destinationTx);
    const leg = base.totals.get(baseHash);
    if (
      matched.has(br.id) ||
      baseHashes.has(baseHash) ||
      leg !== (incoming ? -principal : principal - cost) ||
      cost < 0n ||
      cost >= principal ||
      !e.evmTransactions.some(
        (t) => t.chainId === 8453 && t.hash === baseHash && t.role === "bridge" && t.refs.some((r) => r.action === br.id),
      )
    )
      throw new Error("bridge_cash_mismatch");
    ledgerIds.add(s.hash);
    baseHashes.add(baseHash);
    matched.add(br.id);
    sendFees += outgoing ? charged : 0n;
    protocolFees += cost;
    baseBridge += leg;
    hlBridge += incoming ? amt : -amt;
    moves.push({
      bridge: br.id,
      timeMs: s.time,
      ledgerHash: s.hash,
      direction: br.direction,
      amountUsdc: micro(amt),
      walletSendFeeUsdc: micro(outgoing ? charged : 0n),
      protocolFeeUsdc: micro(cost),
    });
  }
  if (
    matched.size !== bridges.length ||
    baseBridge + hlBridge !== -protocolFees ||
    e.evmTransactions.some((t) => t.role === "bridge" && base.totals.has(t.hash) && !baseHashes.has(t.hash))
  )
    throw new Error("bridge_inventory");
  const roundTrip = gross / 10n ** 10n,
    baseTrading = base.change - baseBridge,
    hChange = roundTrip + funding - fees - sendFees + hlBridge;
  const opening = amount(a.hyperCoreUsdc) + amount(a.baseUsdc),
    closing = amount(b.hyperCoreUsdc) + amount(b.baseUsdc);
  const measured = closing - opening,
    reconstructed = baseTrading + roundTrip + funding - fees - sendFees - protocolFees;
  if (hChange !== amount(b.hyperCoreUsdc) - amount(a.hyperCoreUsdc) || measured !== reconstructed)
    throw new Error("cash_residual");
  return cashSchema.parse({
    opening: a,
    closing: b,
    bridgeMovements: moves,
    baseTransfers: base.count,
    fills: fills.length,
    fundingPayments,
    baseTradingAndLendingUsdc: micro(baseTrading),
    hyperCoreRoundTripUsdc: micro(roundTrip),
    fillFeesUsdc: micro(fees),
    fundingUsdc: micro(funding),
    cctpFeesUsdc: micro(protocolFees),
    sendFeesUsdc: micro(sendFees),
    openingStableUsdc: micro(opening),
    closingStableUsdc: micro(closing),
    measuredChangeUsdc: micro(measured),
    reconstructedChangeUsdc: micro(reconstructed),
    differenceUsdc: micro(measured - reconstructed),
    nativeWalletDecreaseWei: String(BigInt(a.baseWei) - BigInt(b.baseWei)),
  });
}
