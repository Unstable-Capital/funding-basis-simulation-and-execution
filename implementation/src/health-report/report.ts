import { consistentWallet, walletSchema } from "../wallet-accounting/collect.ts";
import { array, bridgesOf, decimal, episodesOf, exposureOf, journalAsOf, label, number, object, sampleOf, statistics, timestamp, type InputFile, type Row, type Window } from "./model.ts";
import { decodeTelemetry, intervalHasTelemetryBreak } from "./telemetry.ts";
import { createHash } from "node:crypto";
import { auditEvidenceCoverage } from "./evidence-coverage.ts";
import { observationDiagnostics } from "./observation-diagnostics.ts";
import { navOf } from "./nav.ts";
import { recoverDeferredNav, type NavRecoveryProof } from "./nav-recovery.ts";
import { activityMarkdown } from "./activity.ts";
import { inclusionOrder, inclusionMarkdown, hasSystemMembership } from "./inclusion-order.ts";

const FIELDS = new Set(("schemaVersion observedAtMs eventSeq processRunId episode step attempt event status phase operation outcome durationMs requestedMs actualMs stage txHash submissionId oracle quotes aggregator via tokenIn tokenOut tokenInDecimals tokenOutDecimals amountIn amountOut minAmountOut slippageBps gasEstimate cloid side size limitPrice refMid refMark reduceOnly oid filledSize avgPrice feeBasis chainId blockNumber blockHash gasUsed effectiveGasPrice l1FeeWei nativeCostWei nativeSymbol source nativeWei usd ethUsd priceAtMs priceSource nativeCostIsComplete").split(" "));
/** Retain structured execution diagnostics only, never arbitrary log messages or nested signed envelopes. */
function diagnostic(row: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (!FIELDS.has(key)) continue;
    if (key === "quotes") { out[key] = array(value).slice(0, 8).map(x => diagnostic(object(x))); continue; }
    if (number(value) !== undefined || typeof value === "boolean" || value === null) out[key] = value;
    else if (label(value) !== undefined) out[key] = value;
  }
  return out;
}

export interface ReportInputs {
  journal: InputFile; logs: InputFile[]; window: Window; maxSampleGapMs?: number;
  executionGaps?: unknown; economics?: unknown; generatedAt?: number; navRecovery?: NavRecoveryProof;
  evidenceProvenance?: { executionGaps?: EvidenceProvenance; economics?: EvidenceProvenance };
}
interface EvidenceProvenance { sha256: string; bytes: number; basis: "file-bytes" | "canonical-object-json" }
function evidenceProvenance(value: unknown, source?: EvidenceProvenance): EvidenceProvenance | undefined {
  if (value === undefined) return undefined;
  if (source) {
    if (!/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.bytes) || source.bytes < 0 || !["file-bytes", "canonical-object-json"].includes(source.basis)) throw new Error("invalid_evidence_provenance");
    return { sha256: source.sha256, bytes: source.bytes, basis: source.basis };
  }
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(object(v)[k])])) : v;
  const bytes = JSON.stringify(canonical(value));
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: Buffer.byteLength(bytes), basis: "canonical-object-json" };
}

/** Public evidence is selected field by field too: a report must never become a generic JSON-file copier. */
function economicProjection(raw: unknown) {
  const r = object(raw), hl = object(r.hyperliquid);
  const transactions = array(r.evmTransactions).map(x => {
    const t = object(x), gas = object(t.gas), flow = object(t.swapFlow);
    const system = object(t.systemExecution), scan = object(system.scan), systemBlock = object(system.block), systemGas = object(system.gas), cctp = object(system.cctp);
    return {
      hash: label(t.hash), chainId: number(t.chainId), nativeAsset: label(t.nativeAsset) ?? label(gas.nativeAsset), receiptStatus: label(t.receiptStatus), coverage: label(t.coverage),
      receiptAvailability: label(t.receiptAvailability),
      inclusionPosition: { transactionIndex: number(object(t.inclusionPosition).transactionIndex), source: label(object(t.inclusionPosition).source) },
      systemExecution: t.systemExecution === undefined ? undefined : {
        membership: label(system.membership), outcome: label(system.outcome), issue: label(system.issue), outcomeIssue: label(system.outcomeIssue),
        scan: { fromBlock: number(scan.fromBlock), maxBlocks: number(scan.maxBlocks), scanned: number(scan.scanned) },
        canonicalSourceHash: label(system.canonicalSourceHash), systemRpcHash: label(system.systemRpcHash),
        block: { number: number(systemBlock.number), hash: label(systemBlock.hash), timeMs: number(systemBlock.timeMs), resolutionMs: number(systemBlock.resolutionMs) },
        gas: { coverage: label(systemGas.coverage), nativeAsset: label(systemGas.nativeAsset), declaredGasLimit: label(systemGas.declaredGasLimit), declaredGasPriceWei: label(systemGas.declaredGasPriceWei) },
        cctp: { nonce: label(cctp.nonce), feeExecutedBaseUnits: label(cctp.feeExecutedBaseUnits), maxFeeBaseUnits: label(cctp.maxFeeBaseUnits), source: label(cctp.source), destinationMint: label(cctp.destinationMint) },
      },
      blockTime: number(object(t.block).timeMs), blockNumber: number(object(t.block).number), blockHash: label(object(t.block).hash), blockResolutionMs: number(object(t.block).resolutionMs), role: label(t.role), issue: label(t.issue),
      refs: array(t.refs).map(x => { const ref = object(x); return { action: label(ref.action), step: number(ref.step), intent: number(ref.intent), seq: number(ref.seq) }; }),
      gas: { executionWei: label(gas.executionWei), l1DataWei: label(object(gas.l1DataFee).wei), l1Status: label(object(gas.l1DataFee).status), totalWei: label(gas.totalWei), coverage: label(gas.coverage), payer: label(gas.payer) },
      swap: { coverage: label(flow.coverage), issue: label(flow.issue), direction: label(flow.direction), stablePerCollateral: decimal(flow.stablePerCollateral), collateralQuantity: decimal(object(flow.collateral).quantity), stableQuantity: decimal(object(flow.stable).quantity), collateralToken: label(object(flow.collateral).address), stableToken: label(object(flow.stable).address), collateralBaseUnits: label(object(flow.collateral).amountBaseUnits), stableBaseUnits: label(object(flow.stable).amountBaseUnits), collateralDecimals: number(object(flow.collateral).decimals), stableDecimals: number(object(flow.stable).decimals) },
    };
  });
  const orders = array(hl.orders).map(x => {
    const o = object(x);
    return { cloid: label(o.cloid), oid: number(o.oid), episode: label(o.episode), side: label(o.side), coverage: label(o.coverage), issue: label(o.issue), quantityComplete: o.quantityComplete === true,
      fills: array(o.fills).map(x => { const f = object(x); return { tid: number(f.tid), transactionHash: label(f.transactionHash), time: number(f.timeMs), px: decimal(f.price), sz: decimal(f.size), fee: decimal(f.fee), feeExact: label(f.fee), sizeExact: label(f.size), priceExact: label(f.price), feeToken: label(f.feeToken), closedPnl: decimal(f.closedPnl), issues: array(f.issues).map(label).filter(Boolean) }; }) };
  });
  const funding = object(hl.funding);
  const fundingRows = array(funding.entries).map(x => { const f = object(x); return { transactionHash: label(f.transactionHash), coinId: label(f.coinId), time: number(f.timeMs), coin: label(f.coin), usdc: decimal(f.usdc), usdcExact: label(f.usdc), szi: decimal(f.positionSize), fundingRate: decimal(f.rate) }; });
  const coverage = object(r.coverage), summary = object(r.summary);
  return { available: r.schemaVersion === 1, network: label(r.network), account: label(r.account), evmAccount: label(r.evmAccount), generatedAt: label(r.generatedAt), journalSha256: label(object(r.journal).sha256), throughSeq: number(object(r.journal).throughSeq), unresolved: number(summary.unresolved), budgetExhausted: summary.budgetExhausted === true, omittedBridgeRecords: number(object(r.journal).omittedBridgeRecords),
    coverage: Object.fromEntries(["evm", "swaps", "orders"].map(k => { const c = object(coverage[k]); return [k, { selected: number(c.selected), verified: number(c.verified), missing: number(c.missing) }]; })),
    ordinaryReceiptCoverage: Object.fromEntries(["selected", "verified", "missing", "systemUnavailableByDesign"].map(k => [k, number(object(coverage.ordinaryReceipts)[k])])),
    systemCoverage: Object.fromEntries(["selected", "membershipVerified", "attested", "mintVerified", "gasUnknown"].map(k => [k, number(object(coverage.systemExecutions)[k])])),
    transactions, orders, funding: { coverage: label(funding.coverage), start: number(funding.startTime), end: number(funding.endTime), apiWindowComplete: funding.apiWindowComplete === true, historicalRetention: label(funding.historicalRetention), attribution: label(funding.attribution), issue: label(funding.issue), entries: fundingRows } };
}

function economicsSummary(e: ReturnType<typeof economicProjection>) {
  const gasByAsset: Record<string, { knownWei: string; receiptsWithTotal: number; incompleteReceipts: number }> = {};
  let thirdPartyGasReceipts = 0, unscopedGasReceipts = 0, systemExecutionsWithUnknownGas = 0;
  for (const t of e.transactions) {
    if (hasSystemMembership(t)) { systemExecutionsWithUnknownGas++; continue; }
    if (t.gas.payer === "other") { thirdPartyGasReceipts++; continue; }
    const asset = t.nativeAsset ?? (t.chainId === 999 || t.chainId === 998 ? "HYPE" : t.chainId === 1 || t.chainId === 8453 ? "ETH" : "unknown");
    const total = t.gas.totalWei;
    const row = gasByAsset[asset] ??= { knownWei: "0", receiptsWithTotal: 0, incompleteReceipts: 0 };
    if (t.blockTime === undefined) unscopedGasReceipts++;
    if (t.blockTime !== undefined && t.coverage === "verified" && t.gas.coverage === "complete" && t.gas.payer === "evm-account" && total && /^\d+$/.test(total)) { row.knownWei = (BigInt(row.knownWei) + BigInt(total)).toString(); row.receiptsWithTotal++; }
    else row.incompleteReceipts++;
  }
  const feesByToken: Record<string, number> = {};
  const fillIds = new Set<string>(); let duplicates = 0, missingFeeFills = 0;
  for (const o of e.orders) for (const f of o.fills) {
    const key = `${o.oid}:${f.tid}`;
    if (o.oid === undefined || f.tid === undefined || f.time === undefined) { missingFeeFills++; continue; }
    if (fillIds.has(key)) { duplicates++; continue; }
    fillIds.add(key);
    if (f.fee !== undefined && f.feeToken) feesByToken[f.feeToken] = (feesByToken[f.feeToken] ?? 0) + f.fee;
    else missingFeeFills++;
  }
  return { gasByAsset, thirdPartyGasReceipts, unscopedGasReceipts, systemExecutionsWithUnknownGas, knownFillFeesByToken: feesByToken, missingFeeFills, duplicateFillsExcluded: duplicates,
    observedFundingCashUsd: e.funding.entries.length && e.funding.entries.every(f => f.usdc !== undefined) ? e.funding.entries.reduce((n, f) => n + f.usdc!, 0) : !e.funding.entries.length && e.funding.apiWindowComplete && e.funding.coverage === "reported-window" ? 0 : undefined,
    fundingCoverage: e.funding.coverage ?? "unavailable",
    totalNetPnlUsd: null, totalNetPnlUnavailableReason: "External cash flows, accrued borrow interest, complete gas valuation and inventory marks are not all reconciled. Fill closedPnl alone is not strategy P&L." };
}

/** Permit evidence of an older exact journal prefix during a live run, never evidence from an unrelated journal. */
function matchingEvidence(value: unknown, journal: InputFile): boolean {
  const e = object(value), source = object(e.journal), through = number(source.throughSeq);
  if (e.schemaVersion !== 1 || typeof source.sha256 !== "string") return false;
  if (source.sha256 === journal.sha256) return true;
  return through !== undefined && journal.prefixHash?.(through) === source.sha256;
}

export function buildHealthReport(input: ReportInputs) {
  const { window } = input;
  if (!Number.isFinite(window.since) || !Number.isFinite(window.until) || window.since > window.until) throw new Error("invalid_window");
  const maxSampleGapMs = input.maxSampleGapMs ?? 60_000;
  if (!(maxSampleGapMs > 0 && Number.isFinite(maxSampleGapMs))) throw new Error("invalid_sample_gap");
  const decoded = decodeTelemetry(input.logs.flatMap(l => l.rows));
  const rows = decoded.rows.filter(r => {
    const at = number(r.observedAtMs) ?? timestamp(r.ts);
    return at !== undefined && at >= window.since - maxSampleGapMs && at <= window.until;
  });
  const samples = rows.flatMap(r => { const s = sampleOf(r); return s ? [s] : []; });
  const episodes = episodesOf(input.journal.rows, window, samples), bridges = bridgesOf(input.journal.rows, window);
  const { rows: prefixRows, ...journalCutoff } = journalAsOf(input.journal.rows, window.until);
  const events = rows.filter(r => r.schemaVersion === 1 && r.event !== "telemetry.snapshot" && String(r.event).startsWith("telemetry.") && (number(r.observedAtMs) ?? timestamp(r.ts)!) >= window.since).map(diagnostic);
  const runCoverage = new Map(decoded.coverage.runs.map(r => [r.processRunId, r]));
  const diagnostics = observationDiagnostics(rows, samples, prefixRows, !journalCutoff.ambiguousCutoff && journalCutoff.clockRegressions === 0, runCoverage, window, maxSampleGapMs);
  const exposure = exposureOf(samples, window, maxSampleGapMs, (a, b) => a.eventSeq !== undefined && b.eventSeq !== undefined && !intervalHasTelemetryBreak(runCoverage.get(a.processRunId!), a.eventSeq, b.eventSeq));
  const strategyNav = { ...navOf(samples, window, maxSampleGapMs, (a, b) => a.eventSeq !== undefined && b.eventSeq !== undefined && !intervalHasTelemetryBreak(runCoverage.get(a.processRunId!), a.eventSeq, b.eventSeq)),
    supplemental: recoverDeferredNav(samples, window, input.navRecovery) };
  const spans = decoded.spans.filter(s => (s.startAtMs ?? s.endAtMs!) <= window.until && (s.endAtMs ?? s.startAtMs!) >= window.since).map(s => ({ ...s, entirelyWithinWindow: s.startAtMs !== undefined && s.endAtMs !== undefined && s.startAtMs >= window.since && s.endAtMs <= window.until }));
  const timings: Record<string, ReturnType<typeof statistics>> = {};
  const durationValues = new Map<string, number[]>();
  for (const r of spans) {
    if (r.kind !== "attempt" || r.status !== "complete" || !r.entirelyWithinWindow) continue;
    const op = label(r.operation), ms = number(r.durationMs); if (!op || ms === undefined || ms < 0) continue;
    const xs = durationValues.get(op) ?? []; xs.push(ms); durationValues.set(op, xs);
  }
  for (const [op, xs] of durationValues) timings[op] = statistics(xs);
  const waits = events.filter(r => r.event === "telemetry.wait" && r.phase === "end").map((r): Row => ({ ...r, spanStatus: spans.find(s => s.kind === "wait" && s.processRunId === r.processRunId && s.endEventSeq === r.eventSeq)?.status ?? "censored" }));
  const requestGroups = new Map<string, { durations: number[]; errors: number }>();
  for (const row of rows) {
    if (row.event !== "profile.request" || timestamp(row.ts) === undefined || timestamp(row.ts)! < window.since) continue;
    const venue = label(row.venue), endpoint = label(row.endpoint), method = label(row.method), duration = number(row.durationMs);
    if (!venue || !endpoint || !method || duration === undefined) continue;
    const key = `${venue}:${endpoint}:${method}`, group = requestGroups.get(key) ?? { durations: [], errors: 0 };
    group.durations.push(duration); if (row.outcome === "error") group.errors++; requestGroups.set(key, group);
  }
  const requestTimings = [...requestGroups].map(([operation, group]) => ({ operation, errors: group.errors, ...statistics(group.durations) }));
  const gapsMatch = matchingEvidence(input.executionGaps, input.journal), economicsMatch = matchingEvidence(input.economics, input.journal);
  const evidenceCoverage = auditEvidenceCoverage(input.journal.rows, window, { executionGaps: gapsMatch ? input.executionGaps : undefined, economics: economicsMatch ? input.economics : undefined, telemetrySpans: decoded.spans });
  const gap = gapsMatch ? object(input.executionGaps) : {};
  const intervals = array(gap.intervals).map(x => { const i = object(x); return { episode: label(i.episode), kind: label(i.kind), status: label(i.status), fromTimestampMs: number(i.fromTimestampMs), firstCounterpartTimestampMs: number(i.firstCounterpartTimestampMs), lastCounterpartTimestampMs: number(i.lastCounterpartTimestampMs), firstGapMs: number(i.firstGapMs), lastGapMs: number(i.lastGapMs), negativeClockOrder: i.negativeClockOrder === true }; })
    .filter(i => i.fromTimestampMs !== undefined ? i.fromTimestampMs <= window.until && (i.lastCounterpartTimestampMs ?? i.fromTimestampMs) >= window.since : episodes.some(e => e.id === i.episode));
  const economics = economicProjection(economicsMatch ? input.economics : undefined);
  // Cash accounting is time-window scoped. Missing timestamps remain explicit, never included in measured totals.
  economics.transactions = economics.transactions.filter(t => { const at = t.blockTime ?? (hasSystemMembership(t) ? t.systemExecution?.block.timeMs : undefined); return at === undefined || (at >= window.since && at <= window.until); });
  economics.orders = economics.orders.map(o => ({ ...o, quantityComplete: o.quantityComplete && o.fills.every(f => f.time !== undefined && f.time >= window.since && f.time <= window.until && !f.issues.length), fills: o.fills.filter(f => f.time === undefined || (f.time >= window.since && f.time <= window.until)) }));
  economics.funding.entries = economics.funding.entries.filter(f => f.time !== undefined && f.time >= window.since && f.time <= window.until);
  const accounting = economicsSummary(economics);
  const walletRaw = economicsMatch ? object(input.economics).walletAccounting : undefined;
  const walletParsed = walletSchema.safeParse(walletRaw);
  const wallet = walletParsed.success && walletParsed.data.account === economics.account && walletParsed.data.network === economics.network &&
    walletParsed.data.journalSha256 === economics.journalSha256 && consistentWallet(walletParsed.data, economics.transactions, { samples, bridges, ...window }) &&
    object(object(input.economics).journal).window !== undefined &&
    object(object(object(input.economics).journal).window).startTime === window.since &&
    object(object(object(input.economics).journal).window).endTime === window.until ? walletParsed.data : undefined;
  const marks = new Map(wallet?.gas.marks.map(m => [m.hash,m]));
  const evmInclusionOrder = inclusionOrder(economics.transactions);
  const receiptCosts = economics.transactions.filter(tx => !hasSystemMembership(tx)).map(tx => {
    const receipt = events.find(e => e.event === "telemetry.evm_receipt" && e.txHash === tx.hash && e.chainId === tx.chainId);
    const valuations = receipt?.episode ? events.filter(e => e.event === "telemetry.gas_valuation" && e.status === "priced" && e.episode === receipt.episode && e.step === receipt.step && e.attempt === receipt.attempt && number(e.ethUsd) !== undefined && Number(e.ethUsd) > 0) : [];
    const prices = new Set(valuations.map(e => e.ethUsd));
    const valuation = prices.size === 1 ? valuations.at(-1) : undefined;
    const native = tx.gas.totalWei && /^\d+$/.test(tx.gas.totalWei) ? Number(tx.gas.totalWei) / 1e18 : undefined;
    const own = tx.gas.payer === "evm-account", complete = tx.coverage === "verified" && tx.gas.coverage === "complete";
    const oracle = tx.chainId === 8453 && tx.hash && own && complete ? marks.get(tx.hash) : undefined;
    const mark = oracle && oracle.nativeWei === tx.gas.totalWei && oracle.blockTimeMs === tx.blockTime && oracle.blockHash === tx.blockHash && oracle.blockNumber === tx.blockNumber ? oracle : undefined;
    const submissions = events.filter(e => e.event === "telemetry.evm_submission" && e.phase === "start" && e.txHash === tx.hash && e.chainId === tx.chainId);
    const submittedAt = submissions.map(e => number(e.observedAtMs)).find((x): x is number => x !== undefined);
    return { hash: tx.hash, chainId: tx.chainId, nativeAsset: tx.nativeAsset, payer: tx.gas.payer, receiptStatus: tx.receiptStatus,
      nativeCost: native, nativeCostWei: tx.gas.totalWei, complete,
      valuationSource: mark ? "base-chainlink-canonical-block" : valuation ? "runtime-telemetry" : undefined,
      usd: mark ? Number(mark.usd) : own && complete && tx.blockTime !== undefined && tx.nativeAsset === "ETH" && native !== undefined && valuation ? native * Number(valuation.ethUsd) : undefined,
      ethUsd: mark ? Number(mark.ethUsd) : valuation ? number(valuation.ethUsd) : undefined, valuationAtMs: mark ? mark.updatedAt * 1000 : valuation ? number(valuation.priceAtMs) : undefined,
      submittedAtMs: submittedAt, blockTimeMs: tx.blockTime,
      submissionToBlockMs: submittedAt !== undefined && tx.blockTime !== undefined ? tx.blockTime - submittedAt : undefined,
      timeQualification: "Local submission clock versus chain block time (one-second resolution); negative values are retained, not clamped." };
  });
  const walletGas = receiptCosts.filter(r => r.complete && r.payer === "evm-account" && r.blockTimeMs !== undefined && r.nativeCost !== undefined);
  const attributionGaps = {
    systemGasUnknown: { recordedExecutions: economics.available ? accounting.systemExecutionsWithUnknownGas : null },
    walletGasUsdMarks: { completeNativeReceipts: economics.available ? walletGas.length : null,
      withoutUsdMark: economics.available ? walletGas.filter(r => r.usd === undefined).length : null },
    externalFlows: wallet?.cash ? { status: "matched-between-flat-samples", unmatchedCount: 0, unmatchedUsd: 0 } : { status: "unreconciled", unmatchedCount: null, unmatchedUsd: null },
  };
  const signedQuotes = events.filter(e => e.event === "telemetry.swap_quote" && e.stage === "signed");
  const quotes = signedQuotes.map(e => {
    const tx = economics.transactions.find(t => t.hash?.toLowerCase() === String(e.txHash).toLowerCase());
    const relatedOrders = events.filter(h => h.event === "telemetry.hl_order" && e.episode !== undefined && h.episode === e.episode);
    // More than one order/quote is ambiguous; JSON retains each so a report author can reconcile actual quantities.
    const relatedQuotes = signedQuotes.filter(q => q.episode === e.episode);
    const order = relatedOrders.length === 1 && relatedQuotes.length === 1 ? economics.orders.find(o => o.cloid === relatedOrders[0]!.cloid) : undefined;
    const valid = order?.quantityComplete ? order.fills.filter(f => f.sz !== undefined && f.px !== undefined && f.sz > 0) : [];
    const filled = valid.reduce((n, f) => n + f.sz!, 0), vwap = filled > 0 ? valid.reduce((n, f) => n + f.sz! * f.px!, 0) / filled : undefined;
    // An open can sign one USDC swap for the flash loan and another for the wallet equity.
    // A volume-weighted quote is comparable only when every leg describes the same verified token flow.
    const qr = array(e.quotes).map(object);
    const swap = tx?.swap, direction = swap?.direction;
    const buy = direction === "buy";
    const inToken = buy ? swap?.stableToken : swap?.collateralToken, outToken = buy ? swap?.collateralToken : swap?.stableToken;
    const inDecimals = buy ? swap?.stableDecimals : swap?.collateralDecimals, outDecimals = buy ? swap?.collateralDecimals : swap?.stableDecimals;
    const aligned = swap?.coverage === "verified-net-swap-flow" && (buy || direction === "sell") && inToken && outToken &&
      inDecimals !== undefined && outDecimals !== undefined && qr.length > 0 && qr.every(q =>
        String(q.tokenIn).toLowerCase() === inToken.toLowerCase() && String(q.tokenOut).toLowerCase() === outToken.toLowerCase() &&
        q.tokenInDecimals === inDecimals && q.tokenOutDecimals === outDecimals &&
        typeof q.amountIn === "string" && /^\d{1,78}$/.test(q.amountIn) && BigInt(q.amountIn) > 0n &&
        typeof q.amountOut === "string" && /^\d{1,78}$/.test(q.amountOut) && BigInt(q.amountOut) > 0n);
    const combined = aligned ? {
      amountIn: qr.reduce((n, q) => n + BigInt(String(q.amountIn)), 0n),
      amountOut: qr.reduce((n, q) => n + BigInt(String(q.amountOut)), 0n),
    } : undefined;
    const inAmount = combined && Number(combined.amountIn) / 10 ** inDecimals!;
    const outAmount = combined && Number(combined.amountOut) / 10 ** outDecimals!;
    const quotedPrice = inAmount && outAmount ? buy ? inAmount / outAmount : outAmount / inAmount : undefined;
    const actualOut = buy ? swap?.collateralQuantity : swap?.stableQuantity;
    const actualInRaw = buy ? swap?.stableBaseUnits : swap?.collateralBaseUnits;
    const sameInput = combined && typeof actualInRaw === "string" && /^\d{1,78}$/.test(actualInRaw) && combined.amountIn === BigInt(actualInRaw);
    const at = number(e.observedAtMs)!;
    const state = samples.filter(s => s.readable && s.atMs <= at && s.atMs >= at - 30_000).toSorted((a, b) => a.atMs - b.atMs).at(-1);
    const paired = !!order && order.coverage === "verified" && order.quantityComplete && state?.ratio !== undefined && state.lotCoins !== undefined && tx?.swap.collateralQuantity !== undefined && filled > 0 && Math.abs(tx.swap.collateralQuantity * state.ratio - filled) <= state.lotCoins + 1e-12 && ((direction === "buy" && order.side === "sell") || (direction === "sell" && order.side === "buy"));
    return { episode: label(e.episode), step: number(e.step), txHash: label(e.txHash), quote: array(e.quotes).map(x => diagnostic(object(x))),
      ...(combined && { signedSwapTotal: { amountIn: combined.amountIn.toString(), amountOut: combined.amountOut.toString(), legs: qr.length } }),
      executionRoutes: [...new Set(qr.map(q => `${q.aggregator}/${q.via}`))],
      actualSwapPrice: tx?.swap.stablePerCollateral, actualCollateralQuantity: tx?.swap.collateralQuantity, quotedPrice,
      quotedOutputShortfallBps: sameInput && outAmount && actualOut !== undefined ? (outAmount - actualOut) / outAmount * 10000 : undefined,
      quoteInputMatchesExecution: !!sameInput,
      pairing: paired ? "quantity-and-direction-matched-within-one-lot" : "ambiguous-or-unavailable",
      shortFillVwap: paired ? vwap : undefined, shortFilledQuantity: paired ? filled : undefined,
      comparison: "Raw venue prices only. Different quantities, asset ratio, timing, direction and fees must be reconciled before calling the spread profit." };
  });
  const findings: { severity: "attention" | "information"; code: string; message: string }[] = [];
  const attention = (code: string, message: string) => findings.push({ severity: "attention", code, message });
  if (decoded.coverage.reasons.some(r => r.code !== "legacy_uncorrelated" && r.count > 0)) attention("telemetry_coverage_incomplete", "Supplied log files contain unsupported, malformed, missing, conflicting or censored telemetry. Coverage counters describe all supplied files; inspect the selected-window spans and source identities before a stage gate.");
  if (spans.some(s => s.status !== "complete" || !s.entirelyWithinWindow)) attention("censored_action_spans", "Some action/wait/submission spans lack trustworthy endpoints or cross the selected time boundary. They are retained and excluded from complete action-duration statistics.");
  if (evidenceCoverage.economics.missing || evidenceCoverage.economics.unresolved) attention("economic_action_coverage_gap", "Some expected journal transaction/order identities lack complete economic evidence: an identity may be absent, its outcome unproven, or its cost qualified. Inspect the inventory; a matching journal hash alone does not establish complete coverage.");
  if (accounting.systemExecutionsWithUnknownGas) attention("system_transaction_gas_unknown", "Verified HyperCore system calls have no ordinary RPC receipt. Their inclusion, CCTP outcome and gas-cost coverage are separate; declared zero gas price is not a measured zero cost.");
  if (evidenceCoverage.executionGaps.missing || evidenceCoverage.executionGaps.unresolved || evidenceCoverage.executionGaps.declaredUnresolved || evidenceCoverage.executionGaps.declaredBudgetExhausted) attention("block_action_coverage_gap", "Expected resize identities are absent or unresolved in block evidence, or collection was incomplete. A verified interval cannot establish coverage for omitted actions.");
  if (evidenceCoverage.attempts.missing || evidenceCoverage.attempts.incomplete) attention("attempt_coverage_gap", "Journaled action attempts have missing or incomplete matching telemetry spans, including attempts with both endpoints absent.");
  if (evidenceCoverage.unclassified.length) attention("unclassified_journal_evidence", "Some journal identities or transaction methods could not be classified safely. Their evidence coverage remains unknown.");
  if (input.executionGaps !== undefined && !gapsMatch) attention("block_evidence_source_mismatch", "Block evidence is not bound to this journal or an exact earlier prefix; it was excluded.");
  if (input.economics !== undefined && !economicsMatch) attention("economic_evidence_source_mismatch", "Economics evidence is not bound to this journal or an exact earlier prefix; it was excluded.");
  if (!samples.length) attention("missing_state_telemetry", "No versioned position samples: liquidation-distance history, equity path and sampled delta exposure are unavailable.");
  if (strategyNav.supplemental.candidates > strategyNav.supplemental.recovered.length) attention("nav_credit_recovery_incomplete", "Some measured NAV snapshots still lack a qualifying destination credit or venue timestamp. Their balances remain unvalued.");
  if (samples.some(s => !s.readable)) attention("unavailable_venue_reads", "Some position reads were unavailable. Treat their risk and exposure as unknown; inspect availability and recovery before a longer run.");
  if (exposure.unobservedMs > maxSampleGapMs) attention("observation_gaps", "The requested window contains uncovered time. Sampling cannot establish continuous hedging or health during these gaps.");
  if (exposure.clockDiscontinuousRuns.length) attention("clock_discontinuity", "Wall-clock time moved backwards; exposure integration excludes affected process runs.");
  if (exposure.overlappingSegments) attention("overlapping_observations", "Process observation intervals overlap; overlapping time was counted only once.");
  if (samples.some(s => s.readable && ((s.lendingDistance !== undefined && s.lendingEmergency !== undefined && s.lendingDistance < s.lendingEmergency) || (s.perpDistance !== undefined && s.perpEmergency !== undefined && s.perpDistance < s.perpEmergency)))) attention("emergency_risk_observed", "A sampled leg crossed its emergency distance. Inspect the emergency episode, minimum achieved distance, and remaining position.");
  if (episodes.some(e => e.unresolvedKeys > 0 || e.outcome === "halted")) attention("unresolved_actions", "An action outcome or halted episode remains unresolved. Reconcile the existing identities before further ordinary trading.");
  if (evmInclusionOrder.unavailable) attention("evm_inclusion_position_missing", "Some ordinary EVM records lack usable within-block positions; legacy receipts/timestamps alone do not establish transaction order.");
  if (evmInclusionOrder.ambiguous) attention("evm_inclusion_position_conflict", "Collected EVM positions conflict. Conflicting observations remain visible; no ordered view is emitted for an affected chain.");
  if (journalCutoff.clockRegressions || journalCutoff.ambiguousCutoff) attention("journal_clock_inversion", "Journal timestamps regress. Episode/action/bridge history uses a contiguous sequence prefix ending before the first timestamp beyond the cutoff; later earlier-dated records are censored. Local times do not establish unambiguous as-of execution order.");
  if (episodes.some(e => e.failureEvents > 0)) attention("execution_failures", "Failures/partial fills occurred; inspect attempt outcomes and scheduled versus observed retry delays.");
  if (bridges.some(b => b.status !== "arrived" && b.status !== "failed")) attention("pending_bridges", "At least one bridge had no final journal outcome at the report boundary; arrival is not established.");
  if (bridges.some(b => b.status === "failed")) attention("failed_bridges", "A bridge ended failed; source and destination cash require reconciliation.");
  if (!intervals.length) attention("missing_block_timings", "No execution-gaps evidence supplied; local action durations are not on-chain execution intervals.");
  if (intervals.some(i => i.status !== "verified" || i.negativeClockOrder)) attention("incomplete_block_timings", "Some paired intervals lack verified block evidence or show inconsistent cross-chain clock ordering.");
  if (!economics.available) attention("missing_economics", "No public receipt/fill/funding evidence supplied. Journal costs are estimates, not measured total costs.");
  else if (economics.budgetExhausted || (economics.unresolved ?? 0) > 0 || (economics.omittedBridgeRecords ?? 0) > 0 || Object.values(economics.coverage).some(c => (c.missing ?? 0) > 0) || accounting.unscopedGasReceipts || accounting.missingFeeFills) attention("incomplete_economic_evidence", "Some receipts, fills or bridge records are missing, partial, unscoped or collection-budget limited. Known costs are not a complete total.");
  if (economics.available && (!economics.funding.apiWindowComplete || economics.funding.start === undefined || economics.funding.end === undefined || economics.funding.start > window.since || economics.funding.end < window.until)) attention("incomplete_funding_window", "Funding evidence does not establish coverage of the entire requested window. Historical API retention remains unproven even after pagination completes.");
  if (!signedQuotes.length && episodes.some(e => e.attempts.some(a => a.operation === "resizeLong"))) attention("missing_signed_quotes", "No final signed swap quotes recorded; historical quote slippage cannot be reconstructed from receipts alone.");
  if (walletRaw && (!wallet?.cash || wallet.sendFees.coverage !== "reported-window" || wallet.gas.coverage === "partial" || wallet.gasAdjustedWalletChangeUsd === undefined))
    findings.push({ severity: "attention", code: "wallet_accounting_partial", message: "Some wallet flows, native balance changes or canonical USD marks remain unqualified. Inspect walletAccounting in the report." });
  findings.push({ severity: "information", code: "pnl_not_reconciled", message: accounting.totalNetPnlUnavailableReason });
  const configHashes = [...new Set(samples.map(s => s.configHash).concat(episodes.map(e => e.configHash)).filter((x): x is string => !!x))];
  const coverage = { inputTornTailBytes: input.journal.tornTailBytes + input.logs.reduce((n, l) => n + l.tornTailBytes, 0), snapshotCount: samples.filter(s => s.atMs >= window.since).length, unavailableSnapshots: samples.filter(s => !s.readable && s.atMs >= window.since).length,
    processRuns: [...new Set(samples.map(s => s.processRunId).filter(Boolean))], configHashes, blockEvidenceProvided: gap.schemaVersion === 1, economicEvidenceProvided: economics.available,
    telemetry: decoded.coverage, evidence: evidenceCoverage, telemetryScope: "all supplied log files, before time filtering", requestedWindowMs: window.until - window.since,
    journalAttemptCount: episodes.reduce((n, e) => n + e.attempts.filter(a => a.firstIntentAtMs !== undefined && a.firstIntentAtMs >= window.since && a.firstIntentAtMs <= window.until).length, 0),
    completeTelemetryAttemptCount: spans.filter(s => s.kind === "attempt" && s.status === "complete" && s.entirelyWithinWindow).length };
  if (coverage.inputTornTailBytes) attention("incomplete_input_tail", "A concurrent/torn final NDJSON line was excluded. Preserve the source and regenerate after it is complete.");
  return {
    schemaVersion: 1 as const, generatedAt: new Date(input.generatedAt ?? Date.now()).toISOString(), window: { since: new Date(window.since).toISOString(), until: new Date(window.until).toISOString() },
    provenance: { journal: { sha256: input.journal.sha256, completeBytes: input.journal.completeBytes }, logs: input.logs.map(l => ({ sha256: l.sha256, completeBytes: l.completeBytes })), executionGaps: evidenceProvenance(input.executionGaps, input.evidenceProvenance?.executionGaps), economics: evidenceProvenance(input.economics, input.evidenceProvenance?.economics), sourceMode: "offline projection; no wallet or network access" },
    summary: { verdict: findings.some(f => f.severity === "attention") ? "attention" : "observed; accounting remains qualified", episodes: episodes.length, completedEpisodes: episodes.filter(e => e.outcome === "completed").length,
      failureEvents: episodes.reduce((n, e) => n + e.failureEvents, 0), unresolvedKeys: episodes.reduce((n, e) => n + e.unresolvedKeys, 0), bridges: bridges.length, arrivedBridges: bridges.filter(b => b.status === "arrived").length,
      journalCostEstimateUsd: episodes.reduce((n, e) => n + e.journalCostEstimateUsd, 0) },
    ...(wallet && { walletAccounting:wallet }), coverage, journalCutoff, findings, exposure, strategyNav, observationDiagnostics: { ...diagnostics, attributionGaps }, timings, requestTimings, waits, spans, accounting, receiptCosts, quotes, blockIntervals: intervals, episodes, evmInclusionOrder,
    bridges: bridges.map(b => ({ ...b, precedingSnapshot: samples.findLast(s => s.readable && s.atMs <= b.startMs && s.atMs >= b.startMs - 30_000) })),
    samples: samples.filter(s => s.atMs >= window.since), executionEvents: events, economics,
    qualifications: [
      "Episode outcomes describe engine/journal state, not a guarantee every configured risk target was achieved.",
      "Episode history overlapping the selected window includes earlier context and costs; time-scoped cash accounting requires the public evidence window.",
      "Paired block intervals, local action durations, and sampled delta exposure are different measurements; never add inclusive profile spans.",
      "Estimated journal fees, quote fee caps and observed actual costs are separate. Missing measurements are not zero.",
      "A high-frequency low-gap run is a mechanism stress test; fee churn can dominate carry and does not establish profitability.",
    ],
  };
}
export type HealthReport = ReturnType<typeof buildHealthReport>;

const cell = (x: unknown) => String(x ?? "unavailable").replace(/[|\r\n<>]/g, " ");
const fixed = (x: number | undefined, places = 2) => x === undefined ? "unavailable" : x.toFixed(places);
const pct = (x: number | undefined) => x === undefined ? "unavailable" : `${(x * 100).toFixed(2)}%`;
export function healthMarkdown(r: HealthReport): string {
  const modes = [...new Set(r.episodes.map(e => e.configuredMode ?? "unknown"))];
  const lines = ["# Strategy health report", "", `**${r.summary.verdict.toUpperCase()}** — ${r.window.since} to ${r.window.until}.`, "",
    `Configured modes: ${modes.join(", ") || "unknown"}. Configuration alone does not establish live execution; fork/paper/simulated venue evidence must be identified separately.`, "",
    `${r.summary.completedEpisodes}/${r.summary.episodes} episodes completed; ${r.summary.failureEvents} failure events; ${r.summary.unresolvedKeys} unresolved action keys. ${r.summary.arrivedBridges}/${r.summary.bridges} bridges recorded arrived.`, "",
    "## What needs attention", "", ...r.findings.map(f => `- **${f.code}**: ${f.message}`), "", "## Exposure and risk", "",
    `Observed position samples: ${r.coverage.snapshotCount}; unavailable: ${r.coverage.unavailableSnapshots}; process runs: ${r.coverage.processRuns.length}.`, "",
    `Sample-covered time: ${fixed(r.exposure.coveredMs / 1000)} seconds; unobserved time: ${fixed(r.exposure.unobservedMs / 1000)} seconds.`, "",
    `Sample-estimated time beyond hedge tolerance: ${fixed(r.exposure.outsideToleranceMs / 1000)} seconds; absolute exposure integral: ${fixed(r.exposure.absoluteUsdSeconds)} USD-seconds; largest sampled absolute delta: $${fixed(r.exposure.maxAbsoluteDeltaUsd)}. These are sampling estimates, not continuous on-chain exposure.`, "",
    `Observed counted-equity change: $${fixed(r.exposure.equityChangeUsd)}; maximum sampled drawdown: $${fixed(r.exposure.maxObservedDrawdownUsd)}. Neither is cash-flow-adjusted profit or loss.`, "",
    `Uncapped account NAV: ${r.strategyNav.observedSamples}/${r.strategyNav.totalSamples} qualifying observations on a restricted asset basis. Includes wallet stables, marked lending collateral less debt, entire perp-account equity and free spot USDC; excludes native gas assets and held standard-account spot USDC.`, "",
    ...r.strategyNav.scopes.map(s => `- Scope ${s.observationScopeId}: $${fixed(s.firstUsd)} at ${new Date(s.firstAtMs).toISOString()} → $${fixed(s.lastUsd)} at ${new Date(s.lastAtMs).toISOString()}; endpoint change $${fixed(s.endpointChangeUsd)}; missing intervals ${s.missingIntervals.length}${s.endpointChangeCensored ? " (censored path)" : ""}; contiguous sampled drawdown $${fixed(s.sampledDrawdownUsd)}.`),
    ...(r.strategyNav.scopes.length ? [] : ["Uncapped NAV change: unavailable (no qualifying metric observations)."]), "",
    ...(r.strategyNav.unavailableSamples ? [`Withheld live NAV samples by reason: ${Object.entries(r.strategyNav.reasons).map(([reason, count]) => `${reason} (${count})`).join(", ")}.`, ""] : []),
    ...(r.strategyNav.supplemental.candidates ? [`Post-run credit verification recovered ${r.strategyNav.supplemental.recovered.length}/${r.strategyNav.supplemental.candidates} eligible observations. Original live coverage is retained above.`,
      ...r.strategyNav.supplemental.recovered.slice(-10).map(s => `- ${new Date(s.atMs).toISOString()} · $${fixed(s.usd, 6)} · scope ${s.observationScopeId} · Base block ${s.baseBlock}`), ""] : []),
    r.strategyNav.qualification, "",
    ...(r.observationDiagnostics.bridgeCreditFollowUps.length ? [
      "### Bridge-credit observation gaps", "",
      "The original NAV was withheld on each row. The last column measures the delay to a later live observation. A bracketed journal arrival gives timing context only.", "",
      "| Journal arrival (UTC) | Withheld sample (UTC) | Next observed NAV (UTC) | Later NAV (USD) | Delay from withheld (ms) |",
      "|---|---|---|---:|---:|",
      ...r.observationDiagnostics.bridgeCreditFollowUps.slice(-50).map(f => `| ${f.bracketedArrival ? cell(f.bracketedArrival.bridge) + " " + new Date(f.bracketedArrival.atMs).toISOString() : "unavailable"} | ${new Date(f.withheld.atMs).toISOString()} | ${f.nextObserved ? new Date(f.nextObserved.atMs).toISOString() : "unavailable"} | ${fixed(f.nextObserved?.usd, 6)} | ${cell(f.nextObserved?.delayMs)} |`), ""] : []),
    ...(r.observationDiagnostics.readFailures.length ? ["### Failed reads", "",
      "Subsequent success refers to a captured request with the same process, endpoint, method and recorded attempt context. The request arguments and retry cause are unknown.", "",
      "| Failed read (UTC) | Method / endpoint | Next success (UTC) | Elapsed (ms) |", "|---|---|---|---:|",
      ...r.observationDiagnostics.readFailures.slice(-50).map(f => `| ${new Date(f.atMs).toISOString()} | ${cell(f.method)} / ${cell(f.endpoint)} | ${f.nextSuccess ? new Date(f.nextSuccess.atMs).toISOString() : "unavailable"} | ${cell(f.nextSuccess?.delayMs)} |`), ""] : []),
    ...(r.observationDiagnostics.venueNavGaps.length ? ["### Valuations withheld for unavailable venues", "",
      "The table shows failed request candidates in the same episode and local read window. A Hyperliquid endpoint identifies its network. A generic RPC endpoint label omits the chain, so its failure cannot establish a Base fault. The original valuation remains missing.", "",
      "| Withheld UTC | Failed requests in read window | Next qualified NAV UTC | NAV USD | Delay ms |",
      "|---|---|---|---:|---:|",
      ...r.observationDiagnostics.venueNavGaps.slice(-50).map(g => `| ${new Date(g.withheld.atMs).toISOString()} | ${cell(g.failedRequestsInReadWindow.map(f => f.method + " #" + f.eventSeq + " (" + f.endpoint + ", " + f.attribution + ")").join(", ") || undefined)} | ${g.nextObserved ? new Date(g.nextObserved.atMs).toISOString() : "unavailable"} | ${fixed(g.nextObserved?.usd, 6)} | ${cell(g.nextObserved?.delayMs)} |`), ""] : []),
    "## Execution time", "", "Local inclusive action durations; receipts, API polling and readback can be included. Block intervals are separate.", "",
    "| Action | Samples | Median ms | p95 ms | Maximum ms |", "|---|---:|---:|---:|---:|"];
  for (const [name, s] of Object.entries(r.timings)) lines.push(`| ${cell(name)} | ${s.count} | ${fixed(s.p50)} | ${fixed(s.p95)} | ${fixed(s.max)} |`);
  if (!Object.keys(r.timings).length) lines.push("| unavailable | 0 | unavailable | unavailable | unavailable |");
  lines.push("", "| Paired block interval | Status | Time to first execution on the second step (ms) | Time to last execution on the second step (ms) |", "|---|---|---:|---:|");
  for (const i of r.blockIntervals.slice(-50)) lines.push(`| ${cell(i.episode)} / ${cell(i.kind)} | ${cell(i.status)}${i.negativeClockOrder ? " / clock order inconsistent" : ""} | ${fixed(i.firstGapMs)} | ${fixed(i.lastGapMs)} |`);
  lines.push("", "## Retries", "", "Requested/actual waits are measured sleeps. Failure-to-next-intent gaps also include reads, quotes and other work; they are not just backoff.", "", "| Episode / step / attempt | Operation | Outcome | Requested ms | Actual wait ms |", "|---|---|---|---:|---:|");
  for (const w of r.waits.slice(-50)) lines.push(`| ${cell(w.episode)} / ${cell(w.step)} / ${cell(w.attempt)} | ${cell(w.operation)} | ${cell(w.outcome)} / ${cell(w.spanStatus)} | ${fixed(number(w.requestedMs))} | ${fixed(number(w.actualMs))} |`);
  lines.push("", "| Episode / step / attempt | Action outcome | Failure class | Failure-to-next-intent ms |", "|---|---|---|---:|");
  for (const e of r.episodes.slice(-50)) for (const a of e.attempts) if (a.failureClass || a.retryGapObservedMs !== undefined) lines.push(`| ${cell(e.id)} / ${a.step} / ${a.attempt} | ${cell(a.outcome)} | ${cell(a.failureClass)} | ${fixed(a.retryGapObservedMs)} |`);
  const growthOrders = r.episodes.flatMap(e => (e.growthOrders ?? []).map(g => ({ episode: e.id, ...g })));
  if (growthOrders.length) {
    lines.push("", "## Bridge-free growth order at planning time", "", "| Episode / plan / UTC | Decision | Release USDC | Projected isolated USDC | Required at adverse trigger USDC |",
      "|---|---|---:|---:|---:|");
    for (const item of growthOrders) {
      const g = item.decision;
      lines.push(`| ${cell(item.episode)} / ${item.planIndex} / ${new Date(item.atMs).toISOString()} | ${cell(g.reason)} | ${fixed(g.releaseUsdc, 6)} | ${fixed(g.projectedMarginUsdc, 6)} | ${fixed(g.adverseTriggerFloorUsdc, 6)} |`);
    }
  }
  const refusedSells = r.episodes.flatMap(e => e.attempts.flatMap(a => a.prefundedSellRefusal ? [{ id: e.id, step: a.step, attempt: a.attempt, v: a.prefundedSellRefusal }] : []));
  if (refusedSells.length) {
    lines.push("", "## Locally refused prefunded sells", "", "| Episode / step / attempt | Order size | Lots | Mark / mid | Leverage | Free USDC | Required USDC | Shortfall USDC |",
      "|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const { id, step, attempt, v } of refusedSells) {
      const need = Math.max(v.initialMarkRequiredUsdc, v.currentMarkRequiredUsdc);
      lines.push(`| ${cell(id)} / ${step} / ${attempt} | ${fixed(v.orderSize, 8)} | ${v.lots} | ${fixed(v.mark, 6)} / ${fixed(v.mid, 6)} | ${v.leverage} | ${fixed(v.freeUsdc, 6)} | ${fixed(need, 6)} | ${fixed(need - v.freeUsdc, 6)} |`);
    }
  }
  lines.push("", "## Rebalances and recovery", "", "Trigger values are the nearest preceding readable sample within 30 seconds, not reconstructed from plan prose. Startup, rebalance, arrival and cleanup episodes are separate; a completed episode is not proof of every risk target. Full history is in JSON.", "", "| Reference / episode | Plan / cause / outcome | Long room | Short room | Leverage gap | Allocation gap USD | Failures / replans |", "|---|---|---:|---:|---:|---:|---:|");
  for (const [index, e] of r.episodes.entries()) {
    const source = e.cashSources?.find(c => c.planIndex === 0)?.source;
    lines.push(`| E${index + 1} / ${cell(e.id)} | ${cell(source === "counted-wallet" ? "deploy wallet cash" : source === "bridge-arrival" ? "bridge arrival" : e.planKind === "arrival" ? "arrival policy (source unrecorded)" : e.planKind)} / ${cell(e.cause)} / ${cell(e.outcome)} | ${pct(e.triggerSnapshot?.lendingDistance)} | ${pct(e.triggerSnapshot?.perpDistance)} | ${pct(e.triggerSnapshot?.leverageGapRatio)} | ${fixed(e.triggerSnapshot?.allocationGapUsd)} | ${e.failureEvents} / ${e.replans} |`);
  }
  const cashSources = r.episodes.flatMap(e => (e.cashSources ?? []).map(c => ({ episode: e.id, ...c })));
  if (cashSources.length) {
    lines.push("", "### Cash deployment by plan", "", "| Episode / plan | Planned UTC | Cash source | Evidence |", "|---|---|---|---|");
    for (const c of cashSources) lines.push(`| ${cell(c.episode)} / ${c.planIndex} | ${new Date(c.atMs).toISOString()} | ${c.source === "counted-wallet" ? "deploy wallet cash" : "bridge arrival"} | ${cell(c.evidence)} |`);
  }
  lines.push("", ...activityMarkdown(r.episodes, r.bridges));
  lines.push("", ...inclusionMarkdown(r.evmInclusionOrder));
  lines.push("", "## Bridges", "", "Durations below use local journal observations, including polling delay. A reported arrival and spendable destination balance are distinct observations.", "", "| Transfer | Direction | Amount USD | Outcome | Observed seconds |", "|---|---|---:|---|---:|");
  for (const b of r.bridges.slice(-50)) lines.push(`| ${cell(b.id)} | ${cell(b.direction)} | ${fixed(b.amountUsd)} | ${cell(b.status)} | ${fixed(b.observedDurationMs === undefined ? undefined : b.observedDurationMs / 1000)} |`);
  lines.push("", "| Transfer | Route fee allowance USD | Attested protocol fee USD |", "|---|---:|---:|");
  for (const b of r.bridges.slice(-50)) lines.push(`| ${cell(b.id)} | ${fixed(b.routeFeeAllowanceUsd, 6)} | ${fixed(b.attestedProtocolFeeUsd, 6)} |`);
  lines.push("", "Attested protocol fees come from retained CCTP evidence; they are not the full bridge cost. Confirm mint/credit and reconcile withdrawal, forwarding and gas charges separately. Do not add an allowance to actual fees.");
  lines.push("", "## Costs and carry", "", `Journal cost estimate: $${fixed(r.summary.journalCostEstimateUsd)}. This excludes costs and may use modeled fees; it is not the measured total.`, "",
    `Observed funding cash: $${fixed(r.accounting.observedFundingCashUsd)} (coverage: ${cell(r.accounting.fundingCoverage)}).`, "",
    "| Native asset | Known receipt cost (wei/base units) | Receipts with total | Incomplete receipts |", "|---|---:|---:|---:|");
  for (const [asset, g] of Object.entries(r.accounting.gasByAsset)) lines.push(`| ${cell(asset)} | ${g.knownWei} | ${g.receiptsWithTotal} | ${g.incompleteReceipts} |`);
  const gaps = r.observationDiagnostics.attributionGaps;
  lines.push("", `Recorded system executions with unknown gas cost: ${cell(gaps.systemGasUnknown.recordedExecutions)}. Complete wallet-paid native gas receipts without a USD mark: ${cell(gaps.walletGasUsdMarks.withoutUsdMark)} of ${cell(gaps.walletGasUsdMarks.completeNativeReceipts)}. ${r.walletAccounting?.cash ? "The measured Base and HyperCore cash flows between the two flat observations reconcile." : "External deposits and withdrawals lack a reconciled ledger, so the unmatched count and amount are unknown."}`);
  lines.push("", `Third-party/relayer gas receipts excluded from strategy gas totals: ${r.accounting.thirdPartyGasReceipts}.`, "", "| Receipt | Native asset / payer | Native cost | USD valuation | Complete |", "|---|---|---:|---:|---|");
  for (const c of r.receiptCosts.slice(-50)) lines.push(`| ${cell(c.hash)} | ${cell(c.nativeAsset)} / ${cell(c.payer)} | ${fixed(c.nativeCost, 10)} | ${fixed(c.usd, 6)} | ${c.complete} |`);
  if (r.economics.transactions.some(t => t.systemExecution)) {
    lines.push("", "| HyperCore system transaction | Membership / outcome | Source block | Ordinary receipt | Actual HYPE gas cost |", "|---|---|---:|---|---|");
    for (const t of r.economics.transactions.filter(t => t.systemExecution).slice(-50)) lines.push(`| ${cell(t.hash)} | ${cell(t.systemExecution?.membership)} / ${cell(t.systemExecution?.outcome)} | ${cell(t.systemExecution?.block.number)} | ${cell(t.receiptAvailability)} | unknown |`);
    lines.push("", "System membership is not an execution receipt. A verified destination mint is separate outcome evidence; protocol/withdrawal fees must still be reconciled. Declared gas limit and gas price remain in JSON and are not multiplied into an invented actual gas charge.");
  }
  if (r.walletAccounting) {
    const w = r.walletAccounting, c = w.cash;
    lines.push("", "### Wallet cash flows and historical gas marks", "",
      `Verified Base receipts with a canonical-block ETH/USD mark: ${w.gas.marks.length}/${w.gas.selected}. Marked wallet gas subtotal: $${w.gas.markedUsd}.`);
    lines.push("", `Whole report window, HyperCore outgoing send fees: ${w.sendFees.reportedUsdc ?? "unknown"} USDC (${w.sendFees.coverage}, ${w.sendFees.fees.length} measured sends).`);
    if (c) lines.push("", `Flat observed stable balances: ${c.openingStableUsdc} → ${c.closingStableUsdc} USDC. Measured change: ${c.measuredChangeUsdc} USDC. Measured minus reconstructed residual: ${c.differenceUsdc} USDC.`,
      "", "| Cash-flow component | USDC |", "|---|---:|",
      `| Base lending and swap wallet flows | ${c.baseTradingAndLendingUsdc} |`, `| Perpetual sale less purchase notional | ${c.hyperCoreRoundTripUsdc} |`,
      `| Funding | ${c.fundingUsdc} |`, `| Order fees paid | ${c.fillFeesUsdc} |`, `| CCTP fees paid | ${c.cctpFeesUsdc} |`, `| HyperCore outbound send fees paid | ${c.sendFeesUsdc} |`,
      "", `Stable change less wallet-paid Base gas at historical USD prices: ${w.gasAdjustedWalletChangeUsd ?? "unavailable"}. The stablecoin quantities use USDC units. Native system gas and other assets are outside this measure.`);
    else lines.push("", `Stable endpoint reconstruction unavailable (${w.cashIssue ?? "insufficient evidence"}).`);
  }
  lines.push("", `Known actual fill fees by token: ${cell(JSON.stringify(r.accounting.knownFillFeesByToken))}. Missing-fee fills: ${r.accounting.missingFeeFills}.`, "",
    "**Net strategy P&L: unavailable until reconciled.** Funding receipts, borrowing interest, actual trading/bridge/gas costs, external cash flows and marked inventory must be accounted for without double counting.", "",
    "## Quotes and fills", "", "| Episode | Signed routes | Quoted price | Swap executed price | Output shortfall bps | HL fill VWAP | Collateral / hedge quantity |", "|---|---|---:|---:|---:|---:|---|");
  for (const q of r.quotes.slice(-50)) lines.push(`| ${cell(q.episode)} | ${cell(q.executionRoutes.join(", ") || undefined)} | ${fixed(q.quotedPrice, 6)} | ${fixed(q.actualSwapPrice, 6)} | ${fixed(q.quotedOutputShortfallBps)} | ${fixed(q.shortFillVwap, 6)} | ${fixed(q.actualCollateralQuantity, 8)} / ${fixed(q.shortFilledQuantity, 8)} |`);
  lines.push("", "A library route identifies an in-process fallback after the quote service failed. Quotes for multiple swaps in a transaction are volume-weighted when all legs match the verified input and output tokens and decimals. JSON retains each final signed quote's exact base-unit amounts, minimum output and slippage limit, plus available fill evidence. Raw venue-price differences are not automatically profit: reconcile direction, hedge ratio, quantities, fees and inventory changes.", "", "## Evidence limits", "", ...r.qualifications.map(q => `- ${q}`), "", "Read the JSON sidecar for samples, retries, every action, provenance hashes and missing evidence. This report does not change strategy state or authorize trading.", "");
  return lines.join("\n");
}
