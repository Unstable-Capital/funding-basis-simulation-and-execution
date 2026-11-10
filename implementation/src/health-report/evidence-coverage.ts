/** Reconcile report selection with journal identities. Presence is separate from verified public evidence. */
import { decodeFunctionData, erc20Abi, keccak256, parseTransaction, type Hex } from "viem";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import { morphoBlueAbi } from "../markets/morpho/abi.ts";

type Row = Record<string, unknown>;
type Window = { since: number; until: number };
const obj = (x: unknown): Row => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Row : {};
const arr = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
const int = (x: unknown): number | undefined => Number.isSafeInteger(x) && (x as number) >= 0 ? x as number : undefined;
const action = (x: unknown): string | undefined => typeof x === "string" && /^[A-Za-z0-9_.:-]{1,180}$/.test(x) ? x : undefined;
const hash = (x: unknown): string | undefined => typeof x === "string" && /^0x[0-9a-f]{64}$/i.test(x) ? x.toLowerCase() : undefined;
const cloid = (x: unknown): string | undefined => typeof x === "string" && /^0x[0-9a-f]{32}$/i.test(x) ? x.toLowerCase() : undefined;
const time = (x: unknown): number | undefined => typeof x === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(x) && Number.isFinite(Date.parse(x)) ? Date.parse(x) : undefined;
const operations = new Set(["resizeLong", "resizeShort", "borrow", "repay", "addMargin", "removeMargin", "bridge", "quoteBridge"]);
const ends = new Set(["completed", "aborted", "aborted:drill"]);
const chainIds = new Set([1, 8453, 11155111, 84532, 998, 999]);
const MORPHO_BLUE = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const nonResizeMethods = new Set(["approval", "cancellation", "setRouter", "setAuthorization", "supplyCollateral", "withdrawCollateral", "borrow", "repay", "swap"]);
const status = (x: unknown): string | undefined => typeof x === "string" && ["verified", "incomplete", "unavailable", "unverified", "not-applied", "unsettled", "unpaired", "complete", "censored", "ambiguous"].includes(x) ? x : undefined;
type Ref = { action: string; seq: number; step?: number; intent?: number };
export interface ExpectedEvidence extends Ref {
  kind: "evm" | "order" | "long-block" | "short-block"; chainId?: number; hash?: string; cloid?: string;
  operation?: string; journalOutcome: "applied" | "none" | "unsettled"; context: "in-window" | "pre-window-context";
  side?: "buy" | "sell"; coin?: string;
}
export interface UnclassifiedEvidence extends Ref { reason: string; affects: "economics" | "executionGaps" | "attempts" | "bridge" }
export interface EvidenceAudit {
  provided: boolean; prefix: "current" | "older" | "invalid" | "absent";
  declared: { schemaVersion?: number; sha256?: string; throughSeq?: number; episodes: string[]; scope?: string; range?: { fromSeqExclusive: number; toSeqInclusive: number }; window?: { startTime: number; endTime: number }; omittedBridgeRecords?: number };
  expected: number; covered: number; missing: number; unresolved: number;
  inventory: (ExpectedEvidence & { status: "covered" | "missing" | "unresolved"; evidenceStatus?: string; reason?: string })[];
  declaredUnresolved?: number; declaredBudgetExhausted?: boolean;
  unpaired: { episode: string; kind: string; status: string }[];
}
export interface EvidenceCoverage {
  scope: { throughSeq: number; expectedThroughSeq: number; episodes: string[]; bridges: string[] };
  economics: EvidenceAudit; executionGaps: EvidenceAudit;
  attempts: { expected: number; covered: number; missing: number; incomplete: number; inventory: { episode: string; step: number; attempt: number; operation: string; seq: number; status: "covered" | "missing" | "incomplete"; spanCount: number }[] };
  unclassified: UnclassifiedEvidence[]; qualifications: string[];
}

/** Pure inventory: no files, account lookup, signature recovery, signing or public reads. */
export function auditEvidenceCoverage(journalRows: readonly unknown[], window: Window, evidence: { economics?: unknown; executionGaps?: unknown; telemetrySpans?: readonly unknown[] } = {}): EvidenceCoverage {
  if (journalRows.length > 500_000 || !Number.isSafeInteger(window.since) || !Number.isSafeInteger(window.until) || window.since < 0 || window.until < window.since) throw new Error("invalid_evidence_coverage_input");
  const groups = new Map<string, { kind: string; rows: Row[] }>();
  let throughSeq = 0;
  for (const raw of journalRows) {
    const r = obj(raw);
    if (r.seq !== ++throughSeq || time(r.at) === undefined) throw new Error("invalid_evidence_coverage_journal");
    if (r.kind !== "episode" && r.kind !== "bridge" || time(r.at)! > window.until) continue;
    const id = action(r.id); if (!id) throw new Error("invalid_evidence_coverage_action");
    const key = `${r.kind}:${id}`, group = groups.get(key) ?? { kind: String(r.kind), rows: [] };
    group.rows.push(r); groups.set(key, group);
  }
  const economics: ExpectedEvidence[] = [], blocks: ExpectedEvidence[] = [], unclassified: UnclassifiedEvidence[] = [];
  const episodes: string[] = [], bridges: string[] = [], links = new Set<string>();
  const attempts = new Map<string, { episode: string; step: number; attempt: number; operation: string; seq: number }>();
  const selectedGroups: Row[][] = [];
  const inWindow = (r: Row) => time(r.at)! >= window.since;
  const context = (r: Row): ExpectedEvidence["context"] => inWindow(r) ? "in-window" : "pre-window-context";
  const classify = (key: Row, expectedChain: number | undefined): { chainId?: number; method?: string; problem?: string } => {
    if (typeof key.raw !== "string" || key.raw.length > 2_000_000 || !/^0x[0-9a-f]*$/i.test(key.raw)) return { chainId: expectedChain, problem: "signed_transaction_unclassified" };
    try {
      const tx = parseTransaction(key.raw as Hex), chainId = int(tx.chainId);
      if (!chainId || !chainIds.has(chainId) || !hash(key.hash) || keccak256(key.raw as Hex).toLowerCase() !== hash(key.hash) || expectedChain !== undefined && chainId !== expectedChain || int(key.nonce) !== tx.nonce) return { chainId: expectedChain ?? chainId, problem: "signed_transaction_identity_mismatch" };
      if (key.cancelOf !== undefined) return { chainId, method: hash(key.cancelOf) ? "cancellation" : undefined, ...(hash(key.cancelOf) ? {} : { problem: "invalid_cancellation_reference" }) };
      if (!tx.data) return { chainId, problem: "transaction_method_unclassified" };
      try { if (decodeFunctionData({ abi: erc20Abi, data: tx.data }).functionName === "approve") return { chainId, method: "approval" }; } catch {}
      if (tx.to?.toLowerCase() === MORPHO_BLUE) try {
        const method = decodeFunctionData({ abi: morphoBlueAbi, data: tx.data }).functionName;
        if (["setAuthorization", "supplyCollateral", "withdrawCollateral", "borrow", "repay"].includes(method)) return { chainId, method };
      } catch {}
      try { return { chainId, method: decodeFunctionData({ abi: leverageExecutorAbi, data: tx.data }).functionName }; } catch {}
      return { chainId, problem: "transaction_method_unclassified" };
    } catch { return { chainId: expectedChain, problem: "signed_transaction_unclassified" }; }
  };
  for (const group of groups.values()) {
    if (group.kind !== "episode") continue;
    const rows = group.rows, id = String(rows[0]!.id);
    const intents: { r: Row; step: number; intent: number; settled?: Row }[] = [];
    const byStep = new Map<number, number>();
    const settlements = new Map<string, Row>();
    for (const r of rows) { const m = /^step:(\d+):settled$/.exec(String(r.step)); if (m && int(obj(r.data).intent) !== undefined) settlements.set(`${m[1]}:${obj(r.data).intent}`, r); }
    for (const r of rows) {
      const m = /^step:(\d+):intent$/.exec(String(r.step)); if (!m) continue;
      const step = Number(m[1]), intent = byStep.get(step) ?? 0; byStep.set(step, intent + 1);
      const settled = settlements.get(`${step}:${intent}`);
      intents.push({ r, step, intent, settled });
    }
    const unresolved = intents.some(x => !x.settled || !["applied", "none"].includes(String(obj(x.settled.data).status)));
    if (!rows.some(inWindow) && !unresolved && ends.has(String(rows.at(-1)!.step))) continue;
    episodes.push(id); selectedGroups.push(rows);
    const cfg = obj(obj(rows.find(r => r.step === "planned")?.data).config), market = obj(obj(cfg.markets)[String(obj(cfg.strategy).market)]), chain = int(obj(obj(cfg.chains)[String(market.chain)]).chainId);
    const coin = ["BTC", "ETH"].includes(String(obj(market.hedge).coin)) ? String(obj(market.hedge).coin) : undefined;
    for (const r of rows) {
      const d = obj(r.data), link = action(d.transferId);
      if (link) links.add(link);
    }
    for (const { r, step, intent, settled } of intents) {
      const d = obj(r.data), key = obj(d.key), op = operations.has(String(obj(d.target).kind)) ? String(obj(d.target).kind) : undefined;
      const ref: Ref = { action: id, seq: Number(r.seq), step, intent };
      const attempt = int(d.attempt);
      if (attempt !== undefined && op) attempts.set(`${id}:${step}:${attempt}:${op}`, { episode: id, step, attempt, operation: op, seq: Number(r.seq) });
      else unclassified.push({ ...ref, affects: "attempts", reason: "attempt_identity_unclassified" });
      const observedStatus = obj(settled?.data).status;
      const journalOutcome = observedStatus === "applied" || observedStatus === "none" ? observedStatus : "unsettled";
      const common = { ...ref, journalOutcome, context: context(r), ...(op && { operation: op }) } as const;
      if (key.kind === "baseTx") {
        const c = classify(key, chain), h = hash(key.hash);
        if (h && c.chainId) economics.push({ ...common, kind: "evm", hash: h, chainId: c.chainId });
        else unclassified.push({ ...ref, affects: "economics", reason: "evm_identity_unclassified" });
        if (c.problem?.startsWith("signed_") || c.problem === "invalid_cancellation_reference") unclassified.push({ ...ref, affects: "economics", reason: c.problem });
        if (op === "resizeLong") {
          if (c.problem) unclassified.push({ ...ref, affects: "executionGaps", reason: c.problem });
          else if ((c.method === "open" || c.method === "close") && h && c.chainId) blocks.push({ ...common, kind: "long-block", hash: h, chainId: c.chainId });
          else if (!nonResizeMethods.has(c.method ?? "")) unclassified.push({ ...ref, affects: "executionGaps", reason: "long_action_method_unclassified" });
        }
      } else if (key.kind === "hlOrder") {
        const c = cloid(key.cloid), side = key.side === "buy" || key.side === "sell" ? key.side : undefined;
        if (c && side && coin) {
          const item: ExpectedEvidence = { ...common, kind: "order", cloid: c, side, coin };
          economics.push(item);
          if (op === "resizeShort") blocks.push({ ...item, kind: "short-block" });
        } else {
          unclassified.push({ ...ref, affects: "economics", reason: "order_identity_unclassified" });
          if (op === "resizeShort") unclassified.push({ ...ref, affects: "executionGaps", reason: "order_identity_unclassified" });
        }
      } else if (!["hlMargin", "hlLeverage", "bridge"].includes(String(key.kind))) unclassified.push({ ...ref, affects: "economics", reason: "action_key_unclassified" });
    }
  }
  for (const group of groups.values()) {
    if (group.kind !== "bridge") continue;
    const rows = group.rows, id = String(rows[0]!.id), merged = Object.assign({}, ...rows.map(r => obj(r.data))) as Row;
    const last = rows.at(-1)!;
    const unresolved = last.step !== "arrived" && (last.step !== "failed" || merged.sourceMoved === true);
    if (!rows.some(inWindow) && !unresolved && !links.has(id)) continue;
    bridges.push(id); selectedGroups.push(rows);
    const network = merged.network, sourceChain = merged.chain;
    const evmChain = (network === "mainnet" || network === "testnet") && (sourceChain === "base" || sourceChain === "ethereum") ? network === "mainnet" ? sourceChain === "base" ? 8453 : 1 : sourceChain === "base" ? 84532 : 11155111 : undefined;
    const hyperChain = network === "mainnet" ? 999 : network === "testnet" ? 998 : undefined;
    let known = 0;
    const unique = new Set<string>();
    const add = (r: Row, h: string | undefined, chainId: number | undefined) => {
      const ref = { action: id, seq: Number(r.seq) };
      if (!h || !chainId) { unclassified.push({ ...ref, affects: "bridge", reason: "bridge_receipt_identity_unclassified" }); return; }
      const key = `${r.seq}:${chainId}:${h}`; if (unique.has(key)) return; unique.add(key); known++;
      economics.push({ ...ref, kind: "evm", hash: h, chainId, journalOutcome: "unsettled", context: context(r), operation: "bridge" });
    };
    for (const r of rows) {
      const d = obj(r.data);
      for (const field of ["approvalTx", "tx", "mintTx", "txLaneKey"]) if (d[field] !== undefined) {
        const key = obj(d[field]), c = classify(key, evmChain); add(r, hash(key.hash), c.chainId);
      }
      for (const field of ["sourceTx", "destinationTx"]) if (d[field] !== undefined) {
        const direction = merged.direction;
        const onHyper = (field === "sourceTx") === (direction === "fromHyperCore");
        add(r, hash(d[field]), direction === "toHyperCore" || direction === "fromHyperCore" ? onHyper ? hyperChain : evmChain : undefined);
      }
    }
    if (!known && unresolved) unclassified.push({ action: id, seq: Number(last.seq), affects: "bridge", reason: "pending_bridge_without_receipt_identity" });
  }
  for (const id of links) if (!bridges.includes(id)) unclassified.push({ action: id, seq: 0, affects: "bridge", reason: "linked_bridge_history_missing" });
  const scope = { throughSeq, expectedThroughSeq: selectedGroups.reduce((n, rows) => rows.reduce((m, r) => Math.max(m, Number(r.seq)), n), 0), episodes, bridges };
  const econ = auditSidecar(evidence.economics, economics, throughSeq, false), gap = auditSidecar(evidence.executionGaps, blocks, throughSeq, true);
  const spans = new Map<string, Row[]>();
  for (const raw of evidence.telemetrySpans ?? []) { const s = obj(raw); if (s.kind !== "attempt") continue; const key = JSON.stringify([s.episode, s.step, s.attempt, s.operation]); const group = spans.get(key) ?? []; group.push(s); spans.set(key, group); }
  const attemptInventory = [...attempts.values()].map(a => {
    const matched = spans.get(JSON.stringify([a.episode, a.step, a.attempt, a.operation])) ?? [];
    return { ...a, status: matched.length === 0 ? "missing" as const : matched.length === 1 && matched[0]!.status === "complete" ? "covered" as const : "incomplete" as const, spanCount: matched.length };
  });
  return { scope, economics: econ, executionGaps: gap, attempts: { expected: attemptInventory.length, covered: attemptInventory.filter(x => x.status === "covered").length, missing: attemptInventory.filter(x => x.status === "missing").length, incomplete: attemptInventory.filter(x => x.status === "incomplete").length, inventory: attemptInventory }, unclassified,
    qualifications: ["Expected and covered counts are journal reference identities, not unique transactions or monetary totals.", "A matching source hash/prefix proves origin, not selection completeness. This inventory checks selected identity presence; the parent separately authenticates the journal hash.", "Covered evidence can still be unresolved. Unpaired block actions remain present without implying an atomic hedge or a total exposure duration.", "Current-window touched actions retain full earlier context. Old unresolved keys and transfers are included even if their last event precedes the requested window.", "Attempt completeness compares journaled identities; actions that failed before journaling any intent and silent missing process prefixes/suffixes cannot be enumerated from the journal alone."] };
}

function auditSidecar(raw: unknown, expected: readonly ExpectedEvidence[], throughSeq: number, block: boolean): EvidenceAudit {
  const root = obj(raw), j = obj(root.journal), prefix = int(j.throughSeq), range = obj(j.range), window = obj(j.window);
  const provided = raw !== undefined;
  const supported = root.schemaVersion === 1 && prefix !== undefined && prefix <= throughSeq;
  const declared: EvidenceAudit["declared"] = { ...(int(root.schemaVersion) !== undefined && { schemaVersion: int(root.schemaVersion) }), ...(typeof j.sha256 === "string" && /^[a-f0-9]{64}$/.test(j.sha256) && { sha256: j.sha256 }), ...(prefix !== undefined && { throughSeq: prefix }), episodes: arr(j.episodes).map(action).filter((x): x is string => x !== undefined),
    ...(["selected-actions-with-full-episode-context", "selected-episodes", "full-history-of-episodes-touched-in-range"].includes(String(j.scope)) && { scope: String(j.scope) }),
    ...(int(range.fromSeqExclusive) !== undefined && int(range.toSeqInclusive) !== undefined && { range: { fromSeqExclusive: Number(range.fromSeqExclusive), toSeqInclusive: Number(range.toSeqInclusive) } }),
    ...(int(window.startTime) !== undefined && int(window.endTime) !== undefined && { window: { startTime: Number(window.startTime), endTime: Number(window.endTime) } }),
    ...(int(j.omittedBridgeRecords) !== undefined && { omittedBridgeRecords: int(j.omittedBridgeRecords) }) };
  const sources = block ? arr(root.actions).map(obj) : [...arr(root.evmTransactions).map(obj), ...arr(obj(root.hyperliquid).orders).map(obj)];
  const inventory = expected.map(e => {
    const matches = !supported ? [] : sources.filter(s => {
      if (e.seq > prefix!) return false;
      if (block) return s.id === `${e.action}:${e.step}:${e.intent}` && s.episode === e.action && s.seq === e.seq && s.step === e.step && s.intent === e.intent && (e.kind === "long-block" ? s.leg === "long" && s.chainId === e.chainId && hash(s.hash) === e.hash : s.leg === "short" && cloid(s.cloid) === e.cloid && s.coin === e.coin);
      if (e.kind === "evm") return hash(s.hash) === e.hash && s.chainId === e.chainId && arr(s.refs).some(rawRef => { const r = obj(rawRef); return r.action === e.action && r.seq === e.seq && r.step === e.step && r.intent === e.intent; });
      return s.id === `${e.action}:${e.step}:${e.intent}` && s.episode === e.action && s.seq === e.seq && cloid(s.cloid) === e.cloid && s.coin === e.coin && s.side === e.side;
    });
    if (!matches.length) return { ...e, status: "missing" as const };
    const s = matches[0]!, state = status(block ? s.status : s.coverage);
    const journalMismatch = (block || e.kind === "order") && s.journalOutcome !== e.journalOutcome;
    const resolved = matches.length === 1 && !journalMismatch && (state === "verified" || state === "not-applied" && e.journalOutcome === "none");
    return { ...e, status: resolved ? "covered" as const : "unresolved" as const, ...(state && { evidenceStatus: state }), ...(!resolved && { reason: matches.length > 1 ? "duplicate_evidence_identity" : journalMismatch ? "journal_outcome_mismatch" : "evidence_unresolved" }) };
  });
  const summary = obj(root.summary);
  return { provided, prefix: !provided ? "absent" : !supported ? "invalid" : prefix === throughSeq ? "current" : "older", declared, expected: expected.length,
    covered: inventory.filter(x => x.status !== "missing").length, missing: inventory.filter(x => x.status === "missing").length, unresolved: inventory.filter(x => x.status === "unresolved").length, inventory,
    ...(int(summary.unresolved ?? summary.unresolvedActions) !== undefined && { declaredUnresolved: int(summary.unresolved ?? summary.unresolvedActions) }), ...(typeof summary.budgetExhausted === "boolean" && { declaredBudgetExhausted: summary.budgetExhausted }),
    unpaired: block ? arr(root.intervals).flatMap(x => { const r = obj(x), ep = action(r.episode), kind = ["long-to-short", "short-to-long", "long-unwind", "unpaired-long", "unpaired-short"].includes(String(r.kind)) ? String(r.kind) : undefined, state = status(r.status); return ep && kind && state && (state !== "verified" || kind.startsWith("unpaired")) ? [{ episode: ep, kind, status: state }] : []; }) : [] };
}
