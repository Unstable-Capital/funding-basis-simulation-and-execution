import { ARRIVAL_CASH_KIND, validArrivalCashRecord } from "../engine/arrival-cash-record.ts";
/** Strict, read-only legacy inventory. These historical facts grant NO current flatness, lease, suffix or send authority. */
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isAddress, keccak256, parseTransaction, recoverTransactionAddress, type Address, type Hex, type TransactionSerialized } from "viem";
import { fold, keyId } from "../engine/episode.ts";
import { actionKeySchema, episodeEntrySchema, type ActionKey } from "../engine/types.ts";
import type { JournalEntry } from "../state/journal.ts";
import { isHlJournalKey, ownerSigned, type HlJournalKey } from "../state/hl-identity.ts";
import { readExactFileWithIdentity, canonicalDirectory } from "./finite-storage-io.ts";
import { fileDigest, parseUtc, signedUsd, usd, usdString } from "./primitives.ts";
import type { Anchor, ImportedSpend } from "./types.ts";

export interface LegacyHistoryInput {
  canonicalJournalPath: string; auxiliaryJournalPaths: readonly string[];
  identity: { network: "mainnet"; evmChainId: 8453; evmAccount: Address; hlAccount: Address; hlSigner: Address };
  importedRuns: readonly ImportedSpend[]; historicalFloorUsd: string;
}
export interface LegacyFile {
  path: string; dev: string; ino: string; mode: number; uid: number; bytes: number; sha256: string; text: string;
}
export interface LegacyProvenance { file: string; seq: number; actionId: string; step: string; field: string }
export interface LegacyEvmKey { hash: Hex; nonce: number; chainId: 8453; owner: Address; target: Address | null; transactionType: string; refs: LegacyProvenance[] }
export interface LegacyHlKey { id: string; signedSha256: string; keySha256: string; kind: HlJournalKey["kind"]; nonce: number; expiresAfter: number; refs: LegacyProvenance[] }
export interface LegacyHistorySnapshot {
  kind: "finite-legacy-history.v1"; identity: LegacyHistoryInput["identity"]; inspectedAt: string;
  stateDirectory: { path: string; dev: string; ino: string; entries: string[] }; files: LegacyFile[]; canonicalAnchor: Anchor;
  actions: { file: string; id: string; kind: string; firstSeq: number; finalSeq: number; finalStep: string }[];
  episodes: { file: string; id: string; firstSeq: number; finalSeq: number; intents: number; finalStep: string }[];
  evmKeys: LegacyEvmKey[]; hlKeys: LegacyHlKey[];
  bridges: { file: string; id: string; rows: JournalEntry[]; hasActionableMaterial: boolean }[];
  imports: { imported: ImportedSpend; startSeq: number; endSeq: number; startedAt: string; completedAt: string }[];
  historicalFloorUsd: string; importedTotalUsd: string; preexistingUnattributedPrefixSeq: number;
  authority: false;
}
const check = (ok: unknown): void => { if (!ok) throw Error("finite-legacy-history: verification-refused"); };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const bytesOf = (value: unknown) => JSON.stringify(value);
const own = (o: object, k: string) => Object.hasOwn(o, k);
function freeze<T>(value: T): T { if (value && typeof value === "object") { for (const x of Object.values(value)) freeze(x); Object.freeze(value); } return value; }
function bounded(value: unknown, visit?: (object: Record<string, unknown>, field: string) => void): void {
  let count = 0;
  const walk = (v: unknown, field: string, depth: number) => {
    check(++count <= 100_000 && depth <= 40);
    if (typeof v === "string") { check(v.length <= 1 << 20); return; }
    if (v === null || typeof v !== "object") return;
    if (!Array.isArray(v)) visit?.(v as Record<string, unknown>, field);
    for (const [key, child] of Object.entries(v)) walk(child, field ? `${field}.${key}` : key, depth + 1);
  }; walk(value, "", 0);
}
function capture(path: string, limit = 64 << 20): LegacyFile {
  const { bytes, identity } = readExactFileWithIdentity(path, limit, false), s = lstatSync(path, { bigint: true });
  check(String(s.dev) === identity.dev && String(s.ino) === identity.ino && Number(s.size) === bytes.length);
  return { path, ...identity, mode: Number(s.mode & 0o7777n), uid: Number(s.uid), bytes: bytes.length, sha256: fileDigest(bytes), text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
}
function rowsOf(file: LegacyFile): { rows: JournalEntry[]; offsets: number[]; actions: Map<string, JournalEntry[]> } {
  check(file.bytes === 0 || file.text.endsWith("\n")); const rows: JournalEntry[] = [], offsets = [0], actions = new Map<string, JournalEntry[]>();
  for (const text of file.text.split("\n").slice(0, -1)) {
    check(Buffer.byteLength(text) < 1 << 20 && rows.length < 100_000); const row = JSON.parse(text) as JournalEntry; check(JSON.stringify(row) === text); bounded(row);
    check(row && row.seq === rows.length + 1 && typeof row.id === "string" && row.id.length > 0 && row.id.length <= 256 &&
      ["episode", "bridge", "startup", "bridge-command", ARRIVAL_CASH_KIND].includes(row.kind) && typeof row.step === "string" && row.step.length > 0 && row.step.length <= 256 &&
      row.data && typeof row.data === "object" && !Array.isArray(row.data) && (!own(row, "final") || row.final === true) &&
      Object.keys(row).every(k => ["seq", "at", "id", "kind", "step", "final", "data"].includes(k)));
    parseUtc(row.at); if (rows.length) check(parseUtc(row.at) >= parseUtc(rows.at(-1)!.at));
    const prior = actions.get(row.id) ?? []; check(!prior.at(-1)?.final && (!prior.length || prior[0]!.kind === row.kind)); prior.push(row); actions.set(row.id, prior);
    rows.push(row); offsets.push(offsets.at(-1)! + Buffer.byteLength(text) + 1);
  }
  check([...actions.values()].every(a => a.at(-1)!.final)); return { rows, offsets, actions };
}
const bridgeFields: Record<string, string[]> = {
  intent: ["amount", "chain", "direction", "fee", "network", "note", "recipient", "route", "withdrawMint"],
  approving: ["approvalConfirmed", "approvalTx", "note"], sending: ["hlNonce", "hyperEvmFromBlock", "note", "tx", "txLaneKey"],
  sent: ["note", "sourceTx"], burned: ["burnAmount", "note", "sourceTx"],
  attested: ["attestation", "feeExecuted", "message", "messageNonce", "note"], minted: ["note", "mintTx", "destinationTx"],
  arrived: ["destinationTx", "note"], failed: ["note"],
};
const otherFields: Record<string, Record<string, string[]>> = {
  startup: { planned: ["lendingEquity", "notional", "perpMargin", "target", "totalUsd", "transfer", "usdc"], bridging: ["transfer"], bridged: ["status", "transfer"],
    opening: ["lendingEquity", "notional", "perpMargin"], hedged: ["exposure", "short"], failed: ["note"] },
  "bridge-command": { planned: ["amountUsd", "direction", "spotToPerps"], sent: ["transfer"], arrived: ["transfer"], failed: ["note"] },
};
function bridgeRows(rows: JournalEntry[], account: Address): boolean {
  const fixed = new Map<string, unknown>(); let material = false;
  for (const row of rows) {
    const allowed = bridgeFields[row.step]; check(allowed && Object.keys(row.data).every(k => allowed.includes(k)));
    for (const [k, v] of Object.entries(row.data)) {
      if (["amount", "chain", "direction", "fee", "network", "recipient", "route", "withdrawMint", "hlNonce", "hyperEvmFromBlock", "sourceTx", "destinationTx", "message", "messageNonce", "burnAmount", "feeExecuted"].includes(k)) {
        if (fixed.has(k)) check(same(fixed.get(k), v)); else fixed.set(k, v);
      }
      if (["sourceTx", "destinationTx", "messageNonce"].includes(k)) check(typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v));
      if (["message", "attestation"].includes(k)) check(typeof v === "string" && v.length <= 131074 && /^0x(?:[0-9a-fA-F]{2})+$/.test(v));
      if (["burnAmount", "feeExecuted", "hyperEvmFromBlock"].includes(k)) check(typeof v === "string" && v.length <= 78 && /^(0|[1-9][0-9]*)$/.test(v));
      if (k === "hlNonce") check(Number.isSafeInteger(v) && (v as number) > 0);
      if (k === "approvalConfirmed") check(typeof v === "boolean");
      if (["approvalTx", "tx", "mintTx", "txLaneKey"].includes(k)) {
        check(v && typeof v === "object" && !Array.isArray(v)); const slot = v as Record<string, unknown>;
        check(typeof slot.raw === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(slot.raw) && typeof slot.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(slot.hash) &&
          Number.isSafeInteger(slot.nonce) && (slot.nonce as number) >= 0 && Object.keys(slot).every(k => ["raw", "hash", "nonce", "deadline", "cancelOf", "kind"].includes(k)));
      }
      if (["approvalTx", "tx", "mintTx", "txLaneKey", "sourceTx", "destinationTx", "hlNonce", "message", "messageNonce", "burnAmount", "feeExecuted", "attestation", "hyperEvmFromBlock"].includes(k)) material = true;
    }
  }
  check(rows[0]!.step === "intent"); const d = rows[0]!.data;
  check(d.network === "mainnet" && d.chain === "base" && typeof d.recipient === "string" && isAddress(d.recipient) && d.recipient.toLowerCase() === account && ["toHyperCore", "fromHyperCore"].includes(String(d.direction)) &&
    typeof d.amount === "string" && d.amount.length <= 78 && /^(0|[1-9][0-9]*)$/.test(d.amount) && BigInt(d.amount) > 0n &&
    typeof d.fee === "string" && d.fee.length <= 78 && /^(0|[1-9][0-9]*)$/.test(d.fee));
  check(d.direction === "toHyperCore" ? d.route === "cctp-fast" && !own(d, "withdrawMint") : d.route === "cctp-withdraw" && d.withdrawMint === "forwarded");
  check(["arrived", "failed"].includes(rows.at(-1)!.step));
  // A final label cannot make a burn or an incompletely recorded send inert. Retain these as unresolved obligations.
  return material || !(rows.length === 2 && rows[0]!.step === "intent" && rows[1]!.step === "failed");
}

/** No network, mutation or current-state authority. Callers must not use this snapshot as a verified enrollment baseline. */
export async function inspectFiniteLegacyHistory(input: LegacyHistoryInput): Promise<LegacyHistorySnapshot> {
  try {
    const options = JSON.parse(JSON.stringify(input)) as LegacyHistoryInput, identity = options.identity;
    check(identity.network === "mainnet" && identity.evmChainId === 8453 && [identity.evmAccount, identity.hlAccount, identity.hlSigner].every(x => isAddress(x)) &&
      identity.evmAccount.toLowerCase() === identity.hlAccount.toLowerCase() && identity.hlAccount.toLowerCase() === identity.hlSigner.toLowerCase());
    identity.evmAccount = identity.evmAccount.toLowerCase() as Address; identity.hlAccount = identity.hlAccount.toLowerCase() as Address; identity.hlSigner = identity.hlSigner.toLowerCase() as Address;
    const dir = dirname(options.canonicalJournalPath); canonicalDirectory(dir); check(basename(dir) === "state" && basename(options.canonicalJournalPath) === "journal.ndjson");
    check(same(options.auxiliaryJournalPaths, [join(dir, "bridge-mainnet.ndjson")]));
    const entries = readdirSync(dir).sort(); check(same(entries, ["bridge-mainnet.ndjson", "journal.ndjson", "run-alerts.json", "state.json"]));
    const stat = lstatSync(dir, { bigint: true }), directory = { path: dir, dev: String(stat.dev), ino: String(stat.ino), entries };
    const files = entries.map(name => capture(join(dir, name), name.endsWith(".ndjson") ? 64 << 20 : 2 << 20));
    for (const file of files.filter(x => !x.path.endsWith(".ndjson"))) {
      const data = JSON.parse(file.text); bounded(data, object => { check(!["raw", "signed", "signature", "privateKey", "nonce", "txLaneKey"].some(k => own(object, k))); });
      const allowed = file.path.endsWith("/state.json") ? ["version", "updatedAt", "stage", "market", "capital", "executor", "executorBlock", "long", "short", "monitor"] : ["sent"];
      check(data && typeof data === "object" && !Array.isArray(data) && Object.keys(data).every(k => allowed.includes(k)));
    }
    const snapshots = files.filter(x => x.path.endsWith(".ndjson")).map(file => ({ file, ...rowsOf(file) }));
    const canonical = snapshots.find(s => s.file.path === options.canonicalJournalPath)!; check(canonical && canonical.rows.length > 0);
    const actions: LegacyHistorySnapshot["actions"] = [], episodes: LegacyHistorySnapshot["episodes"] = [], bridges: LegacyHistorySnapshot["bridges"] = [];
    const evm = new Map<string, LegacyEvmKey>(), hl = new Map<string, LegacyHlKey>(); const hlNonce = new Map<number, string>();
    for (const s of snapshots) {
      for (const [id, rows] of s.actions) {
        const first = rows[0]!, last = rows.at(-1)!;
        actions.push({ file: s.file.path, id, kind: first.kind, firstSeq: first.seq, finalSeq: last.seq, finalStep: last.step });
        if (first.kind === "episode") {
          const ep = fold(rows.map(row => episodeEntrySchema.parse(row))); check(ep.open.length === 0 && ep.endedAt !== undefined);
          episodes.push({ file: s.file.path, id, firstSeq: first.seq, finalSeq: last.seq, intents: ep.steps.reduce((n, step) => n + step.intents.length, 0), finalStep: last.step });
        } else if (first.kind === "bridge") bridges.push({ file: s.file.path, id, rows, hasActionableMaterial: bridgeRows(rows, identity.evmAccount) });
        else if (first.kind === ARRIVAL_CASH_KIND) check(rows.length === 1 && validArrivalCashRecord(first));
        else for (const row of rows) { const allowed = otherFields[first.kind]?.[row.step]; check(allowed && Object.keys(row.data).every(k => allowed.includes(k))); }
      }
      for (const row of s.rows) {
        const rawKeys: { data: Record<string, unknown>; field: string }[] = [];
        bounded(row.data, (data, field) => {
          if (own(data, "raw")) {
            check(row.kind === "episode" ? field === "key" && data.kind === "baseTx" : row.kind === "bridge" && ["approvalTx", "tx", "mintTx", "txLaneKey"].includes(field));
            rawKeys.push({ data, field });
          }
          if (own(data, "signed")) check(row.kind === "episode" && field === "key" && ["hlOrder", "hlMargin", "hlLeverage"].includes(String(data.kind)));
          if (own(data, "signature")) check(row.kind === "episode" && field === "key.signed");
        });
        const ref = (field: string): LegacyProvenance => ({ file: s.file.path, seq: row.seq, actionId: row.id, step: row.step, field });
        for (const { data, field } of rawKeys) {
          check(typeof data.raw === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(data.raw)); const raw = data.raw as TransactionSerialized, tx = parseTransaction(raw), hash = keccak256(raw);
          const owner = (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase() as Address;
          check(tx.chainId === 8453 && owner === identity.evmAccount && Number.isSafeInteger(tx.nonce) && tx.nonce! >= 0 && ["eip1559", "eip2930", "legacy"].includes(tx.type ?? "legacy") &&
            (!own(data, "hash") || data.hash === hash) && (!own(data, "nonce") || data.nonce === tx.nonce));
          const entry: LegacyEvmKey = { hash, nonce: tx.nonce!, chainId: 8453, owner, target: tx.to?.toLowerCase() as Address ?? null, transactionType: tx.type ?? "legacy", refs: [] };
          const prior = evm.get(hash); if (prior) check(same({ ...prior, refs: [] }, entry)); else evm.set(hash, entry); evm.get(hash)!.refs.push(ref(field));
        }
        if (row.kind === "episode" && /(?:^|:)intent$/.test(row.step)) {
          const key = actionKeySchema.parse(row.data.key); if (isHlJournalKey(key)) {
            check(key.signed && Number.isSafeInteger(key.signed.expiresAfter) && key.signed.expiresAfter > key.signed.nonce &&
              await ownerSigned(key, { account: identity.hlAccount, signer: identity.hlSigner, network: identity.network }));
            const signature = fileDigest(bytesOf(key.signed)), keyHash = fileDigest(bytesOf(key)), id = keyId(key), prior = hl.get(id);
            check(!hlNonce.has(key.signed!.nonce) || hlNonce.get(key.signed!.nonce) === signature); hlNonce.set(key.signed!.nonce, signature);
            if (prior) check(prior.keySha256 === keyHash); else hl.set(id, { id, signedSha256: signature, keySha256: keyHash, kind: key.kind, nonce: key.signed!.nonce, expiresAfter: key.signed!.expiresAfter, refs: [] });
            hl.get(id)!.refs.push(ref("key"));
          }
        }
        check(evm.size <= 4096 && hl.size <= 4096);
      }
    }
    const imports: LegacyHistorySnapshot["imports"] = []; let total = 0n, end = 0; const seen = new Set<string>();
    check(options.importedRuns.length > 0 && options.importedRuns.length <= 16);
    for (const imported of options.importedRuns) {
      check(!seen.has(imported.sourceRunId) && basename(dirname(imported.sourceArtifact.path)) === imported.sourceRunId && basename(imported.sourceArtifact.path) === "run.json"); seen.add(imported.sourceRunId);
      const file = capture(imported.sourceArtifact.path, 8 << 20); files.push(file); check(file.sha256 === imported.sourceArtifact.sha256);
      const run = JSON.parse(file.text); bounded(run);
      check(run.venue === "live" && run.complete === "L8 passed: the run is complete" && Number.isSafeInteger(run.startSeq) && run.startSeq >= 0 && Number.isSafeInteger(run.startedAt) &&
        Array.isArray(run.stages) && run.stages.length > 0 && Number.isSafeInteger(imported.journalEnd.seq) && imported.journalEnd.seq > run.startSeq && imported.journalEnd.seq <= canonical.rows.length);
      const final = run.stages.at(-1); check(final.stage === "L8" && final.status === "pass"); parseUtc(final.at);
      const spent = usd(String(run.spent.usd)), cost = usd(String(run.spent.costedUsd)), loss = signedUsd(String(run.spent.lossUsd));
      check(spent === (cost > loss ? cost : loss) && usd(imported.spentUsd) === spent && usd(String(run.priorUsd)) === total && (!imports.length || run.startSeq === end));
      const prefix = Buffer.from(canonical.file.text).subarray(0, canonical.offsets[imported.journalEnd.seq]); check(fileDigest(prefix) === imported.journalEnd.prefixSha256); parseUtc(imported.journalEnd.observedAt);
      check(canonical.rows.slice(run.startSeq, imported.journalEnd.seq).every(row => parseUtc(row.at) >= run.startedAt && parseUtc(row.at) <= parseUtc(final.at)));
      if (run.startSeq > 0) check(parseUtc(canonical.rows[run.startSeq-1]!.at) <= run.startedAt);
      total += spent; end = imported.journalEnd.seq; imports.push({ imported, startSeq: run.startSeq, endSeq: end, startedAt: new Date(run.startedAt).toISOString(), completedAt: final.at });
    }
    check(end === canonical.rows.length && usd(options.historicalFloorUsd) >= total);
    check(snapshots.filter(s => s !== canonical).every(s => s.rows.every(row => parseUtc(row.at) <= parseUtc(imports[0]!.startedAt))));
    const inspectedAt = new Date().toISOString();
    // Seal ALL original files and directory inventory after every asynchronous signature recovery.
    check(same(readdirSync(dir).sort(), entries)); const nowDir = lstatSync(dir, { bigint: true }); check(String(nowDir.dev) === directory.dev && String(nowDir.ino) === directory.ino);
    for (const f of files) check(same(capture(f.path, Math.max(f.bytes, 1)), f));
    return freeze({ kind: "finite-legacy-history.v1", identity, inspectedAt, stateDirectory: directory, files,
      canonicalAnchor: { seq: canonical.rows.length, prefixSha256: canonical.file.sha256, observedAt: inspectedAt }, actions, episodes,
      evmKeys: [...evm.values()], hlKeys: [...hl.values()], bridges, imports, historicalFloorUsd: options.historicalFloorUsd,
      importedTotalUsd: usdString(total), preexistingUnattributedPrefixSeq: imports[0]!.startSeq, authority: false });
  } catch { throw Error("finite-legacy-history: verification-refused"); }
}
