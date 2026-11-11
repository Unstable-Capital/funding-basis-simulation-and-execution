/** Human action history from allowlisted journal observations. No inference of fills from plans. */
import type { Attempt, BridgeRecord, Episode, RecordedState, RecordedTarget } from "./model.ts";

const cell = (x: unknown) => String(x ?? "unavailable").replace(/[|\r\n<>]/g, " ");
const utc = (x?: number) => x === undefined ? "unavailable" : new Date(x).toISOString();
const amount = (x?: number) => x === undefined ? "unavailable" : String(x);
function target(t?: RecordedTarget): string {
  if (!t) return "unavailable";
  if (t.kind === "resizeLong") return `collateral ${amount(t.collateral)} coin${t.keep === undefined ? "" : `; keep $${amount(t.keep)}`}`;
  if (t.kind === "resizeShort") return `short ${amount(t.size)} coin`;
  return `${t.kind === "bridge" ? `${t.direction === "toHyperCore" ? "Base→HL" : t.direction === "fromHyperCore" ? "HL→Base" : "direction unavailable"} ` : ""}$${amount(t.usd)}`;
}
function movement(a: Attempt): string {
  const before = a.intentDetails[0]?.before, after = a.observed;
  const fields: (keyof RecordedState)[] = a.operation === "resizeLong" ? ["collateral", "debt"]
    : a.operation === "resizeShort" ? ["short"] : a.operation === "repay" || a.operation === "borrow" ? ["debt", "wallet"]
      : a.operation === "addMargin" || a.operation === "removeMargin" ? ["rawMargin", "freeMargin"] : [];
  if (!fields.length) return a.operation === "bridge" ? "see separate bridge lifecycle" : "unavailable";
  return fields.map(k => `${k} ${amount(before?.[k])} → ${amount(after?.[k])}`).join("; ");
}
function readback(a: Attempt): string {
  const pre = a.intentDetails[0]?.preRead;
  return `pre-read Base ${pre?.base === undefined ? "unknown" : pre.base ? "reported" : "unavailable"}, HL ${pre?.hl === undefined ? "unknown" : pre.hl ? "reported" : "unavailable"}; ` +
    (a.observed && Object.keys(a.observed).length ? a.observedRead ? "bounded local readback" : "recorded readback; freshness metadata absent" : "readback unavailable");
}

export function activityMarkdown(episodes: readonly Episode[], bridges: readonly BridgeRecord[], limit = 100): string[] {
  const actions = episodes.flatMap((e, index) => e.attempts.map(a => ({ episode: e, ref: `E${index + 1}`, a })))
    .sort((x, y) => x.a.journalSeq - y.a.journalSeq);
  const shown = actions.slice(-limit);
  const lines = ["## Action timeline", "",
    `Showing ${shown.length} of ${actions.length} logical attempts in journal sequence order (${actions.length - shown.length} earlier attempts omitted here; full history is in JSON). Episode references match the rebalances table.`, "",
    "UTC values below are local journal observations, not block inclusion times. Requested and expected values are not executions. Before/after values are recorded once per logical attempt, even when it has several approval, transaction or cancellation keys. Collateral/short are coin quantities; debt, wallet and margin are USD. The before value is the first intent's state; an absent field remains unavailable.", "",
    "| Local UTC intent → outcome | Episode / plan / trigger | Step / attempt / action | Requested target | Recorded before → after | Journal outcome |",
    "|---|---|---|---|---|---|"];
  for (const { ref, a } of shown) {
    const inversion = a.firstIntentAtMs !== undefined && a.outcomeAtMs !== undefined && a.outcomeAtMs < a.firstIntentAtMs;
    const requested = [...new Set(a.intentDetails.map(i => target(i.target)))].join("; ") || "no recorded submission intent";
    lines.push(`| ${utc(a.firstIntentAtMs)} → ${utc(a.outcomeAtMs)}${inversion ? " (CLOCK INVERSION)" : ""} | ${ref} / ${cell(a.planKind)} / ${cell(a.cause)}${a.recoveryLevel ? ` / ${cell(a.recoveryLevel)}` : ""} | ${a.step} / ${a.attempt}${a.attemptNumberSource === "inferred-no-intent" ? " (inferred association)" : ""} / ${cell(a.operation)} | ${cell(requested)} | ${cell(movement(a))} | ${cell(a.outcome)}${a.intents ? "" : "; no recorded submission"} |`);
  }
  if (!shown.length) lines.push("| No recorded attempts | — | — | — | — | — |");
  lines.push("", "### Submission identities and observation limits", "",
    "A key's applied settlement is a journal assertion, not independently verified receipt/fill evidence. A bridge submission being applied does not establish destination credit. A completed step without an intent does not prove a submitted transaction or a no-op. Expected post-state is retained separately in JSON.", "",
    "| Episode / step / attempt | Intent sequence / public identity / settlement | Read provenance | Linked bridge outcome at report cutoff |", "|---|---|---|---|");
  for (const { ref, a } of shown) {
    const keys = a.intentDetails.map(i => {
      const k = i.key;
      return `seq ${i.journalSeq}: ${k?.kind ?? "unknown"} ${k?.hash ?? k?.cloid ?? "identity unavailable"}${k?.cancelOf ? ` cancels ${k.cancelOf}` : ""}; ` +
        (i.settlement ? `${i.settlement.status} at seq ${i.settlement.journalSeq}, ${utc(i.settlement.atMs)}${i.settlement.atMs < i.atMs ? " (CLOCK INVERSION)" : ""}` : "settlement unresolved");
    }).join("; ") || "no recorded submission intent";
    const transfers = [...new Set([a.transferId, ...a.intentDetails.map(i => i.settlement?.transferId)].filter((id): id is string => !!id))];
    const linked = transfers.map(id => {
      const bridge = bridges.find(b => b.id === id);
      return `${id}: ${bridge ? `${bridge.status} at ${utc(bridge.lastMs)} (journal observation; credit requires separate proof)` : "not present in selected bridge history"}`;
    }).join("; ") || "no explicit transfer link";
    lines.push(`| ${ref} / ${a.step} / ${a.attempt} | ${cell(keys)} | ${cell(readback(a))} | ${cell(linked)} |`);
  }
  return lines;
}
