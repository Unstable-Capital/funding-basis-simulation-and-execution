import { formatUnits } from "viem";
import { z } from "zod";
import type { EvmEvidence } from "../run-evidence/collect.ts";
import type { WalletReads, RpcRead } from "./source.ts";

// Base mainnet Chainlink ETH/USD SVR proxy (8 decimals, 1200 s heartbeat) and sequencer uptime proxy.
// https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json
export const PRICE_FEED = "0xa4250ce1aa15ff4cb5e5a8655293b65694e436ed";
export const UPTIME_FEED = "0xbcf85224fc0756b9fa45aa7892530b47e10b6433";
export const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
export const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/);
export const fixed = z.string().regex(/^-?\d{1,77}(?:\.\d{1,36})?$/);
const stamp = z.number().int().nonnegative().safe();
export const markSchema = z.strictObject({
  hash,
  blockHash: hash,
  blockNumber: stamp,
  blockTimeMs: stamp,
  nativeWei: uint,
  roundId: uint,
  updatedAt: stamp,
  sequencerSince: stamp,
  ethUsd: fixed,
  usd: fixed,
});
export type GasMark = z.infer<typeof markSchema>;
function words(raw: unknown) {
  if (typeof raw !== "string" || !/^0x(?:[a-fA-F0-9]{64}){5}$/.test(raw)) throw new Error("oracle_result_invalid");
  return Array.from({ length: 5 }, (_, n) => BigInt("0x" + raw.slice(2 + n * 64, 66 + n * 64))) as [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
}
export function parseMark(tx: EvmEvidence, decimals: unknown, price: unknown, uptime: unknown): GasMark {
  const block = tx.block!,
    wei = tx.gas!.totalWei!;
  const [round, answer, started, updated, answered] = words(price),
    [seq, state, since, refreshed, seqAnswered] = words(uptime);
  const at = BigInt(Math.floor(block.timeMs / 1000));
  if (
    typeof decimals !== "string" ||
    !/^0x0{63}8$/.test(decimals) ||
    round === 0n ||
    answered < round ||
    answer <= 0n ||
    answer >= 2n ** 255n ||
    started <= 0n ||
    started > updated ||
    updated > at ||
    at - updated > 1200n ||
    seq === 0n ||
    seqAnswered < seq ||
    state !== 0n ||
    since <= 0n ||
    since > refreshed ||
    refreshed > at ||
    at - since <= 3600n
  )
    throw new Error("oracle_round_unqualified");
  return markSchema.parse({
    hash: tx.hash,
    blockHash: block.hash,
    blockNumber: block.number,
    blockTimeMs: block.timeMs,
    nativeWei: wei,
    roundId: String(round),
    updatedAt: Number(updated),
    sequencerSince: Number(since),
    ethUsd: formatUnits(answer, 8),
    usd: formatUnits(BigInt(wei) * answer, 26),
  });
}
export async function collectMarks(txs: EvmEvidence[], reads: WalletReads, signal: AbortSignal) {
  const selected = txs.filter(
    (t) =>
      t.chainId === 8453 && t.withinWindow !== false && (t.identity === "signed-owner" || t.gas?.payer === "evm-account"),
  );
  const marks: GasMark[] = [];
  const eligible = selected.filter(
    (t) =>
      t.coverage === "verified" &&
      t.withinWindow &&
      t.block &&
      t.gas?.payer === "evm-account" &&
      t.gas.coverage === "complete" &&
      t.gas.totalWei !== undefined,
  );
  for (let i = 0; i < eligible.length && !signal.aborted; i += 12) {
    const batch = eligible.slice(i, i + 12);
    const requests = batch.flatMap((t) =>
      [
        [PRICE_FEED, "0x313ce567"],
        [PRICE_FEED, "0xfeaf968c"],
        [UPTIME_FEED, "0xfeaf968c"],
      ].map(
        ([to, data]): RpcRead => ({
          method: "eth_call",
          params: [
            { to, data },
            { blockHash: t.block!.hash, requireCanonical: true },
          ],
        }),
      ),
    );
    try {
      const rows = await reads.base(requests, signal);
      for (let j = 0; j < batch.length; j++) {
        try {
          marks.push(parseMark(batch[j]!, ...(rows.slice(3 * j, 3 * j + 3) as [unknown, unknown, unknown])));
        } catch {
          /* Keep this receipt unpriced. */
        }
      }
    } catch {
      /* A failed historical batch leaves explicit missing receipt identities. */
    }
  }
  const measured = new Set(marks.map((m) => m.hash));
  return {
    priceFeed: PRICE_FEED,
    sequencerFeed: UPTIME_FEED,
    selected: selected.length,
    measuredNativeReceipts: eligible.length,
    observedWei: String(eligible.reduce((n, t) => n + BigInt(t.gas!.totalWei!), 0n)),
    marks,
    missing: selected.filter((t) => !measured.has(t.hash)).map((t) => t.hash),
  };
}
