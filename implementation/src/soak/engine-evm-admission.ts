/** Finite admission for existing engine EVM intents only. Never creates a permit, reservation, or cleanup window. */
import { keccak256, parseTransaction, recoverTransactionAddress, type Hex, type TransactionSerialized } from "viem";
import { fold } from "../engine/episode.ts";
import { EPISODE_KIND, episodeEntrySchema, type EpisodeEntry } from "../engine/types.ts";
import { SubmissionDeniedError, submissionRequest, type AdmissionClock, type SubmissionAdmission } from "../exec/admission.ts";
import { assertFiniteSession, type FiniteStorageSession } from "./finite-storage.ts";
import { byteHash, equal, readExactFile } from "./finite-storage-io.ts";
import { LifecycleController, type SafetySample } from "./lifecycle.ts";
import { parseUtc } from "./primitives.ts";
import { verifyRepaymentIntent } from "./engine-evm-semantics.ts";
import { assertFiniteEvmRegistrarOwnership, type FiniteEvmRegistrar } from "./finite-evm-registrar.ts";
import type { Anchor } from "./types.ts";

const check = (ok: unknown): void => { if (!ok) throw new SubmissionDeniedError("verification-failed"); };
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Caller must pass BOTH members to admittedLiveVenue/admittedRawSender. The clock shares lifecycle's boot origin. */
export function finiteEngineEvmAdmission(options: {
  session: FiniteStorageSession;
  lifecycle: LifecycleController;
  /** Fresh, independently verified observations; no network calls, writes or promises inside this callback. */
  sample(): SafetySample;
  registrar?: FiniteEvmRegistrar;
}): { admit: SubmissionAdmission; clock: AdmissionClock } {
  const { session, lifecycle } = options, sample = options.sample.bind(options);
  assertFiniteSession(session); check(lifecycle instanceof LifecycleController);
  const registrar = options.registrar;
  if (registrar) assertFiniteEvmRegistrarOwnership(registrar, session, lifecycle);
  const verifyPrepared = registrar?.verifyPhysical.bind(registrar);
  const journal = session.journal, ledger = session.ledger, store = session.store, binding = session.binding();
  const readClock = () => { try { return lifecycle.dispatchClock(); } catch { throw new SubmissionDeniedError("verification-failed"); } };
  const clock: AdmissionClock = Object.freeze({
    utc: () => parseUtc(readClock().utc),
    monotonic: () => {
      const n = Number(BigInt(readClock().monotonicNs) / 1_000_000n);
      check(Number.isSafeInteger(n) && n >= 0); return n;
    },
  });
  const admit: SubmissionAdmission = async input => {
    try {
      const request = submissionRequest(input);
      // HL and direct bridge records need their own exact physical-intent adapters. Never infer from a nonce.
      check(request.venue === "evm"); if (request.venue !== "evm") throw new SubmissionDeniedError("invalid-request");
      const raw = request.signedPayload as Hex, tx = parseTransaction(raw), hash = keccak256(raw);
      check((tx.type === "eip1559" || tx.type === "legacy") && tx.chainId === request.chainId && tx.to &&
        (tx.value ?? 0n) === 0n && Number.isSafeInteger(tx.nonce) && tx.r && tx.s);
      const account = (await recoverTransactionAddress({ serializedTransaction: raw as TransactionSerialized })).toLowerCase();
      let selectedPermit: string | undefined;

      const current = () => {
        session.assertOwnership();
        const before = journal.finiteSnapshot(session), control = lifecycle.snapshot();
        const supplied = sample();
        if (supplied instanceof Promise) { void supplied.catch(() => {}); throw new SubmissionDeniedError("verification-failed"); }
        const observations = clone(supplied);
        const projection = ledger.verifiedProjection();
        const durable = store.verifiedCurrent(session);
        check(durable && equal(control, durable) && equal(control.state.writer, session.writer()) &&
          control.state.campaignId === binding.campaignId && control.state.stageId === binding.stageId && control.state.manifestSha256 === binding.manifestSha256);
        check(projection.projection.record?.identity.evmAccount.toLowerCase() === account && projection.projection.record.identity.chainId === request.chainId);
        const stage = projection.projection.stages.find(s => s.stageId === binding.stageId);
        check(stage && stage.manifest.sha256 === binding.manifestSha256 && !stage.closed);
        lifecycle.assertDispatchBinding(store, session.writer(), stage!.origin.manifest, stage!.manifest.sha256, stage!.origin.manifestIntentSha256);
        const permits = projection.projection.events.flatMap(e => e.payload.type === "submission-permitted" && e.payload.signedKey.kind === "evm" &&
          e.payload.signedKey.transactionHash.toLowerCase() === hash.toLowerCase() ? [e.payload] : []);
        check(permits.length === 1);
        const permit = permits[0]!;
        check(permit.signedKey.kind === "evm"); if (permit.signedKey.kind !== "evm") throw new Error();
        check(permit.signedKey.chainId === request.chainId && permit.signedKey.account.toLowerCase() === account && permit.signedKey.nonce === String(tx.nonce));
        if (selectedPermit !== undefined) check(selectedPermit === permit.permitId);
        selectedPermit = permit.permitId;
        const reservation = projection.projection.record!.reservations.find(r => r.reservationId === permit.reservationId);
        const group = projection.projection.record!.groups.find(g => g.groupId === reservation?.groupId);
        check(group && group.stageId === binding.stageId && group.campaignId === binding.campaignId);
        const allocation = group!.allocations.find(a => a.allocationId === reservation?.allocationId);
        // The ledger validates DAG structure, not whether an economic prerequisite has completed. Until a
        // concrete prerequisite-proof adapter exists, even a superficially settled dependency is unsupported.
        check(allocation && (verifyPrepared || allocation.dependsOnAllocationIds.length === 0));
        const gasPrice = tx.type === "eip1559" ? tx.maxFeePerGas : tx.gasPrice;
        const native = reservation?.nativeLiabilities.filter(n => n.chainId === request.chainId &&
          n.network === projection.projection.record!.identity.network && n.asset === "ETH" && n.decimals === 18);
        check(tx.gas && tx.gas > 0n && gasPrice && gasPrice > 0n && native?.length === 1 && native[0]!.status === "bounded" &&
          BigInt(native[0]!.ceilingUnits) >= tx.gas * gasPrice);

        const bytes = readExactFile(session.paths().journal, 64 << 20);
        check(byteHash(bytes) === before.floor.sha256);
        const lines = bytes.toString("utf8").split("\n"); check(lines.pop() === "" && lines.length === before.seq);
        const prefix = (a: Anchor) => {
          check(Number.isSafeInteger(a.seq) && a.seq >= 0 && a.seq <= lines.length);
          check(byteHash(a.seq ? lines.slice(0, a.seq).join("\n") + "\n" : "") === a.prefixSha256);
        };
        prefix(permit.journalIntentAnchor); prefix(observations.anchor);
        const episodes = new Map<string, EpisodeEntry[]>();
        for (const line of lines) {
          const row = JSON.parse(line);
          if (row.kind !== EPISODE_KIND) continue;
          const e = episodeEntrySchema.parse(row), list = episodes.get(e.id) ?? [];
          list.push(e); episodes.set(e.id, list);
        }
        const intents = [...episodes.values()].flatMap(entries => {
          const ep = fold(entries);
          return entries.flatMap(e => e.phase === "intent" && e.data.key.kind === "baseTx" && e.data.key.hash.toLowerCase() === hash.toLowerCase()
            ? [{ e, entries, key: e.data.key, open: ep.open.some(o => o.key.kind === "baseTx" && o.key.hash.toLowerCase() === hash.toLowerCase()) }] : []);
        });
        check(intents.length === 1);
        const intent = intents[0]!;
        check(intent.open && intent.e.seq <= permit.journalIntentAnchor.seq && intent.key.raw === raw && intent.key.nonce === tx.nonce);
        prefix(group!.stateAnchor);
        const semantics = verifyPrepared ? verifyPrepared(raw, group!, allocation!) : verifyRepaymentIntent({ raw, account, chainId: request.chainId, admissionAtMs: parseUtc(readClock().utc), entries: intent.entries, intentSeq: intent.e.seq,
          group: group!, allocation: allocation!, manifest: stage!.origin.manifest });
        const maxAge = stage!.origin.manifest.maxAccountingAgeSeconds * 1000;
        const gasReserves = projection.projection.record!.snapshot.nativeReserves.filter(n => n.chainId === request.chainId &&
          n.network === projection.projection.record!.identity.network && n.asset === "ETH" && n.decimals === 18);
        check(gasReserves.length === 1 && gasReserves[0]!.balanceObservedAt && gasReserves[0]!.valuationExpiresAt && native![0]!.valuationExpiresAt);
        const notAfter = new Date(Math.min(parseUtc(permit.notAfter), intent.key.deadline, semantics.validUntilMs,
          ...(permit.purpose === "ordinary" ? [parseUtc(group!.stateAnchor.observedAt) + maxAge] : []),
          parseUtc(gasReserves[0]!.balanceObservedAt!) + maxAge, parseUtc(gasReserves[0]!.valuationExpiresAt!), parseUtc(native![0]!.valuationExpiresAt!))).toISOString();
        let window = lifecycle.assertDispatch(permit.purpose, observations, notAfter);
        const anchor: Anchor = { seq: before.seq, prefixSha256: before.floor.sha256, observedAt: window.effectiveAt };
        const receipt = ledger.assertSubmissionPermit(permit.permitId, window.effectiveAt, anchor);
        check(equal(receipt.payload, permit));
        // Callback-bearing verification is finished. These checks neither call evidence adapters nor append state.
        lifecycle.assertDispatchBinding(store, session.writer(), stage!.origin.manifest, stage!.manifest.sha256, stage!.origin.manifestIntentSha256);
        window = lifecycle.assertDispatch(permit.purpose, observations, notAfter);
        check(equal(control, lifecycle.snapshot()));
        store.assertCurrent(session, control);
        ledger.assertCurrentHead(session, projection.head);
        check(equal(before, journal.finiteSnapshot(session)));
        session.assertOwnership();
        const sourceMono = "validUntilMonotonicMs" in semantics ? semantics.validUntilMonotonicMs : window.notAfterMonotonicMs;
        check(typeof sourceMono === "number" && Number.isSafeInteger(sourceMono));
        return { ...window, notAfterMonotonicMs: Math.min(window.notAfterMonotonicMs, sourceMono as number) };
      };
      const window = current();
      return { payloadSha256: request.payloadSha256, notAfterUtcMs: window.notAfterUtcMs, notAfterMonotonicMs: window.notAfterMonotonicMs,
        assertCurrent: () => { try {
          const checked = current();
          // prepareSubmission's final clock check uses the initially captured deadlines. Refuse any later evidence
          // whose earlier expiry would otherwise be hidden behind them while the disk seals consume time.
          check(checked.notAfterUtcMs >= window.notAfterUtcMs && checked.notAfterMonotonicMs >= window.notAfterMonotonicMs);
        } catch { throw new SubmissionDeniedError("verification-failed"); } } };
    } catch { throw new SubmissionDeniedError("verification-failed"); }
  };
  return Object.freeze({ admit, clock });
}
