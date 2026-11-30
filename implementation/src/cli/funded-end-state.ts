import { ARRIVAL_CASH_KIND, validArrivalCashRecord } from "../engine/arrival-cash-record.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { erc20Abi, isAddressEqual, type Address, type Hex } from "viem";
import { transferFromJournal } from "../bridge/types.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";
import { MORPHO_BLUE } from "../markets/morpho/adapter.ts";
import { Journal, validateJournalEntry } from "../state/journal.ts";
import type { Context } from "./context.ts";

/** Bind both public reads to a complete, quiescent economic journal after the close process exits. */
function journalState(path: string) {
  if (existsSync(path + ".lock") || statSync(path).size > 64 << 20) throw new Error("settlement journal busy or too large");
  const bytes = readFileSync(path);
  if (!bytes.length || bytes.at(-1) !== 10) throw new Error("incomplete settlement journal");
  const history = new Map<string, { kind: string; done: boolean }>();
  const kinds = new Set(["episode", "bridge", "startup", "bridge-command", "hlIdentity", "hlKeyIdentity", "engineFailure", "threshold-sequence", ARRIVAL_CASH_KIND]);
  let offset = 0, expected = 1;
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    if (end - offset > 1 << 20 || expected > 500_000) throw new Error("settlement journal record limit");
    const row = JSON.parse(bytes.subarray(offset, end).toString("utf8"));
    validateJournalEntry(row, expected++);
    if (row.kind === ARRIVAL_CASH_KIND && !validArrivalCashRecord(row)) throw new Error("invalid arrival cash record");
    const previous = history.get(row.id);
    if (!/^[A-Za-z0-9_.:-]{1,180}$/.test(row.id) || !kinds.has(row.kind) || previous?.done ||
        (previous && row.kind !== previous.kind)) throw new Error("invalid settlement journal history");
    history.set(row.id, { kind: row.kind, done: row.final === true });
    offset = end + 1;
  }
  const journal = new Journal(path, { readOnly: true });
  try {
    const episodes = new EpisodeLog(journal);
    const pending = journal.open().filter(a => ["episode", "bridge", "bridge-command", "startup"].includes(a.kind)).map(a => a.id);
    const unresolved = episodes.ids().filter(id => { const ep = episodes.load(id); return !ep.end || ep.open.length > 0; });
    const stranded = journal.actions("bridge").map(transferFromJournal)
      .filter(t => t.status !== "arrived" && (t.status !== "failed" || t.sourceTx || t.sourceMoved)).map(t => t.id);
    if (!bytes.equals(readFileSync(path)) || existsSync(path + ".lock")) throw new Error("settlement journal changed");
    return { path, sha256: createHash("sha256").update(bytes).digest("hex"), pending, unresolved, stranded };
  } finally { journal.close(); }
}

export async function fundedEndState(ctx: Context, owner: Address, since: number) {
  const { chain, market, perp } = ctx;
  const startedAt = Date.now();
  if (ctx.config.mode !== "live" || perp.network !== "mainnet" || !ctx.env.HL_ACCOUNT_ADDRESS ||
      !isAddressEqual(ctx.env.HL_ACCOUNT_ADDRESS, owner) || !Number.isSafeInteger(since) || since > startedAt)
    throw new Error("invalid funded settlement identity or time");
  const journalPath = ctx.path(ctx.config.paths.journal);
  const initialJournal = journalState(journalPath);
  const block = await chain.client.getBlock({ blockTag: "latest" });
  const pin = { blockNumber: block.number };
  const [position, walletCollateral, walletStable, account] = await Promise.all([
    chain.client.readContract({ address: MORPHO_BLUE, abi: morphoBlueAbi, functionName: "position", args: [market.marketId as Hex, owner], ...pin }),
    chain.client.readContract({ address: market.collateral.address, abi: erc20Abi, functionName: "balanceOf", args: [owner], ...pin }),
    chain.client.readContract({ address: market.depositAsset.address, abi: erc20Abi, functionName: "balanceOf", args: [owner], ...pin }),
    perp.readSettlementAccount(owner),
  ]);
  const confirm = await chain.client.getBlock(pin);
  const journal = journalState(journalPath);
  if (journal.sha256 !== initialJournal.sha256) throw new Error("journal changed during settlement reads");
  const completedAt = Date.now(), blockMs = Number(block.timestamp) * 1000;
  const fresh = block.hash && block.hash === confirm.hash && blockMs >= Math.ceil(since / 1000) * 1000 &&
    [blockMs, account.utcMs].every(t => Number.isSafeInteger(t) && t >= since && t <= completedAt && completedAt - t <= 60_000) &&
    completedAt - startedAt <= 60_000;
  const verified = Boolean(fresh && position.every(x => x === 0n) && walletCollateral === 0n &&
    account.positions === 0 && account.openOrders === 0 && account.otherSpot.length === 0 &&
    journal.pending.length === 0 && journal.unresolved.length === 0 && journal.stranded.length === 0);
  return { kind: "lfa-funded-end-state.v1", account: owner, market: ctx.key, network: perp.network, since, startedAt, completedAt,
    verified, base: { chainId: ctx.chainCfg.chainId, block: String(block.number), hash: block.hash, utcMs: blockMs,
      supplyShares: String(position[0]), borrowShares: String(position[1]), collateral: String(position[2]),
      walletCollateral: String(walletCollateral), walletStable: String(walletStable) }, hyperliquid: account, journal };
}
