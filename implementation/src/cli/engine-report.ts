/**
 * What a one-shot engine command (start, open, close, flatten, rehearse) prints while the engine runs its goal: the
 * lines P6's executors printed, now read from the journal the engine writes (each tick's new entries) and from the
 * reads after it, so a command's output (and the fork tests reading it) keeps its shape:
 *
 *   Long on <market>: 600 USDC equity + 1781.20 USDC flash-borrowed, 2,381.2 USDC of cbBTC     (the resizer, as quoted)
 *     swap 1781.20 USD → 1779.90 USD of cbBTC via kyberswap (cost 0.1%)
 *     ✓ open long (block 123)
 *     Position: 0.0216 cbBTC · 1781.2 USDC debt · LTV 74.9% (target 74.8%) · price room 12.9% · 0.021600 BTC exposure
 *   Short on paper: sold 0.0216 of 0.0216 BTC at 82000, 10x isolated, margin 220.8 USDC = 12.4% of notional (target 12.4%)
 *   Hedged: 0.021600 BTC long vs 0.0216 BTC short.
 *
 * and for flat: "✓ close long", "Long remaining: …", "Short on paper: bought back …"; a recovery ("Unwinding the long"
 * for a start's L4), a halt with its `lfa resolve` commands, each transfer's progress.
 */
import { formatUnits, parseUnits } from "viem";
import { BRIDGE_KIND, transferFromJournal } from "../bridge/types.ts";
import { EpisodeLog } from "../engine/episode.ts";
import { EPISODE_KIND, parseEpisodeStep, type ActionKey, type EpisodePlan, type LegState, type LongResizer, type StepDone, type StepFailed, type StepIntent, type TickResult } from "../engine/types.ts";
import type { Step } from "../rebalance/policy.ts";
import { longAmounts, pct, swapLine, usd } from "../format.ts";
import type { Logger } from "../log/logger.ts";
import type { Alerter } from "../monitor/alerts.ts";
import type { JournalEntry } from "../state/journal.ts";
import { hedgeExposure } from "../strategy/hedge.ts";
import type { Context } from "./context.ts";
import type { EngineVenue } from "./engine-venue.ts";

type Print = (line: string) => void;
const say: Print = (line) => console.log(line);

/** The long's resize API, printing what each resize is quoted at (the lines `open` printed before P6b). */
export function reportingResizer(inner: LongResizer, ctx: Pick<Context, "key" | "market">, print: Print = say): LongResizer {
  const { collateral, loan } = ctx.market;
  const whole = (x: bigint, decimals: number) => Number(formatUnits(x, decimals));
  return {
    async prepareGrow(p) {
      const plan = await inner.prepareGrow(p);
      const equity = whole(p.equity ?? 0n, loan.decimals);
      const debt = whole(p.debt, loan.decimals);
      print(`Long on ${ctx.key}: ${usd(equity)} equity + ${debt.toFixed(2)} ${loan.symbol} flash-borrowed, ${usd(equity + debt)} of ${collateral.symbol}`);
      for (const q of plan.quotes) print(`  swap ${swapLine(q, collateral.symbol)}`);
      for (const i of plan.issues) print(`  Blocked: ${i}`);
      return plan;
    },
    async prepareShrink(p) {
      const plan = await inner.prepareShrink(p);
      const all = p.collateral >= p.position.collateral;
      // A rise's shrink that keeps the borrow (resizeLong.keep): what its close leaves in the wallet for the bridge.
      const kept = p.keep && plan.kept > 0n ? `, keeping ${usd(whole(plan.kept, loan.decimals))} for the bridge (the borrow in the same transaction)` : "";
      print(`${all ? "Closing the long" : "Shrinking the long"}: sell ${whole(p.collateral, collateral.decimals)} ${collateral.symbol}, swap back ${swapLine(plan.quote, loan.symbol)}${kept}`);
      return plan;
    },
  };
}

/** Alerts of a one-shot command: warnings and critical ones on the console (info goes to the log only), all logged. */
export function commandAlerter(log: Logger, print: Print = say): Alerter {
  return {
    async send(severity, text) {
      log[severity === "critical" ? "error" : severity === "warn" ? "warn" : "info"]("alert", { severity, text });
      if (severity !== "info") print(`[${severity.toUpperCase()}] ${text}`);
    },
  };
}

/**
 * Prints the engine's progress from the journal: call afterTick() with each tick's result (driveGoal's onTick). Only
 * entries appended after it was made are reported.
 */
export function journalReporter(ctx: Pick<Context, "key" | "market" | "config">, ev: Pick<EngineVenue, "journal" | "venue" | "hl" | "targets">, print: Print = say) {
  const { market } = ctx;
  const coin = market.hedge.coin;
  const log = new EpisodeLog(ev.journal);
  const lastSeq = () => ev.journal.actions().reduce((m, a) => Math.max(m, ...a.steps.map((s) => s.seq)), 0);
  let seen = lastSeq();
  const transfers = new Map(ev.journal.actions(BRIDGE_KIND).map((a) => [a.id, a.step]));
  const route = ev.venue.chain.route.network === "mainnet" ? ctx.config.bridge.mode : ev.venue.chain.route.network;
  /** What ran, for a command's summary. */
  const ran = { long: false, short: false, opened: false };

  const readLong = async () => {
    const pos = await ev.venue.lending.readPosition(ev.venue.user);
    return { pos, exposure: await hedgeExposure(ev.venue.client, market, pos.collateral) };
  };
  const readShort = async () => {
    const [state, m] = await Promise.all([ev.hl.readState(coin), ev.hl.readMarket(coin)]);
    return { state, mark: m.mark };
  };

  const intentOf = (e: JournalEntry, index: number): StepIntent | undefined => {
    const all = ev.journal.action(e.id)?.steps.filter((x) => x.kind === EPISODE_KIND && x.step === `step:${index}:intent`) ?? [];
    return all.at(-1)?.data as StepIntent | undefined;
  };
  /** Step `index` of episode `id`: its plans' steps in order (planned, replanned, an L2 recovery's), as the index counts them. */
  const stepAt = (id: string, index: number): Step | undefined => {
    const steps: Step[] = [];
    for (const x of ev.journal.action(id)?.steps ?? []) {
      if (x.step === "planned" || x.step === "replanned") steps.push(...(x.data.plan as EpisodePlan).steps);
      else if (x.step === "recovery" && Array.isArray(x.data.steps)) steps.push(...(x.data.steps as Step[]));
    }
    return steps[index];
  };

  async function onEntry(e: JournalEntry, ep: { plan: EpisodePlan; goal: string; planGoal: string }): Promise<void> {
    const name = parseEpisodeStep(e.step);
    if (!name) return;
    const d = e.data as Record<string, unknown>;
    switch (name.phase) {
      case "planned": {
        const plan = d.plan as EpisodePlan;
        const goal = (d.goal as { kind: string }).kind;
        if (plan.steps.length > 0) print(`Engine (${goal}): ${plan.kind}${plan.cause ? ` (${plan.cause})` : ""}: ${plan.reason}`);
        return;
      }
      case "replanned":
        print(`  re-planned: ${(d.plan as EpisodePlan).kind}: ${d.reason as string}`);
        return;
      case "intent": {
        const key = (d as unknown as StepIntent).key as ActionKey;
        if (key.kind === "bridge") print(`Bridging ${usd(key.usd)} ${key.direction} (${route})…`);
        return;
      }
      case "settled": {
        const intent = ev.journal.action(e.id)!.steps.filter((x) => x.step === `step:${name.index}:intent`)[d.intent as number]?.data as StepIntent | undefined;
        if (intent?.key.kind === "bridge" && d.status === "applied" && typeof d.transferId === "string") print(`  transfer ${d.transferId}: sent`);
        return;
      }
      case "failed": {
        const f = d as unknown as StepFailed;
        const target = intentOf(e, name.index!)?.target ?? stepAt(e.id, name.index!);
        print(`  ${target?.kind ?? `step ${name.index}`} attempt ${f.attempt} failed (${f.class}): ${f.error}`);
        return;
      }
      case "done": {
        const intent = intentOf(e, name.index!);
        const target = intent?.target ?? stepAt(e.id, name.index!);
        if (!target) return;
        await onDone(target, d as unknown as StepDone, intent?.pre ?? {}, ep);
        return;
      }
      case "recovery": {
        const level = d.level as string;
        if (level === "L4" && ep.planGoal === "start") print(`Unwinding the long (${level}, goal flat): ${d.reason as string}`);
        else print(`Recovery ${level}${d.goal ? ` (goal ${(d.goal as { kind: string }).kind})` : ""}: ${d.reason as string}`);
        return;
      }
      case "halted": {
        print(`Halted (L5): ${d.reason as string}`);
        for (const c of (d.resolve as string[]) ?? []) print(`  ${c}`);
        return;
      }
      case "completed":
        // A final margin-only replan still completed this start's earlier short. Read its durable step history.
        if (ep.plan.kind === "start" && log.load(e.id).steps.some((s) => s.done && (s.intents[0]?.target ?? stepAt(e.id, s.index))?.kind === "resizeShort")) await onOpened(e.id);
        return;
      case "aborted":
      case "aborted:drill":
        print(`Episode ${e.id} ${name.phase}: ${d.reason as string}`);
        return;
    }
  }

  async function onDone(target: Step, d: StepDone, pre: LegState, ep: { plan: EpisodePlan; goal: string; planGoal: string }): Promise<void> {
    switch (target.kind) {
      case "resizeLong": {
        const opened = (pre.collateral ?? 0) === 0 && target.collateral > 0;
        const closed = target.collateral === 0;
        ran.long ||= closed;
        print(`  ✓ ${opened ? "open long" : closed ? "close long" : `resize long to ${target.collateral} ${market.collateral.symbol}`}${d.prices.block ? ` (block ${d.prices.block})` : ""}`);
        if (closed) {
          const { pos } = await readLong();
          print(`Long remaining: ${longAmounts(market, pos)}`);
          return;
        }
        // The long as the step's read-back saw it (a later step of the same tick, a flat say, may have moved it since).
        const o = d.observed;
        if (o.collateral !== undefined && o.debt !== undefined && d.prices.oracle) {
          const ltv = o.collateral > 0 ? o.debt / (o.collateral * d.prices.oracle) : 0;
          const exposure = await hedgeExposure(ev.venue.client, market, parseUnits(o.collateral.toFixed(market.collateral.decimals), market.collateral.decimals));
          print(
            `  Position: ${o.collateral} ${market.collateral.symbol} · ${o.debt} ${market.loan.symbol} debt · LTV ${pct(ltv)} (target ${pct(ev.targets.targetLtv)}) · price room ${pct(1 - ltv / market.lltv)} · ${exposure.toFixed(6)} ${coin} exposure`,
          );
          return;
        }
        const { pos, exposure } = await readLong();
        print(
          `  Position: ${longAmounts(market, pos)} · LTV ${pct(pos.ltv)} (target ${pct(ev.targets.targetLtv)}) · price room ${pct(pos.priceDropToLiquidation)} · ${exposure.toFixed(6)} ${coin} exposure`,
        );
        return;
      }
      case "resizeShort": {
        if (target.size === 0) {
          ran.short = true;
          const bought = (pre.short ?? 0) - (d.observed.short ?? 0);
          print(`Short on ${ev.hl.network}: bought back ${Number(bought.toFixed(8))} ${coin} at ${d.prices.mark}`);
        } else if (ep.plan.kind !== "start") print(`  ✓ short to ${target.size} ${coin}`);
        return;
      }
      case "bridge":
        print(`  ✓ bridge step done${d.transferId ? `: transfer ${d.transferId}` : ""}`);
        return;
      default:
        if (ep.plan.kind !== "start") print(`  ✓ ${target.kind} ${"usd" in target ? usd(target.usd) : ""}`.trimEnd());
    }
  }

  /** A start's open completed: the short as the venue shows it (of what its orders asked), and the hedge. */
  async function onOpened(id: string): Promise<void> {
    ran.opened = true;
    const [{ exposure }, { state, mark }] = await Promise.all([readLong(), readShort()]);
    const p = state.position;
    if (!p) return;
    const size = -p.size;
    // What the short's orders asked for: the sells whose keys applied (a partial fill's remainder is one more).
    const asked = log
      .load(id)
      .steps.flatMap((st) => st.settled.filter((x) => x.status === "applied").map((x) => st.intents[x.intent]!.key))
      .reduce((sum, k) => (k.kind === "hlOrder" && k.side === "sell" ? sum + Number(k.size) : sum), 0);
    print(
      `Short on ${ev.hl.network}: sold ${size} of ${Number(asked.toFixed(8))} ${coin} at ${p.entryPrice}, ${state.leverage.value}x ${state.leverage.type}, ` +
        `margin ${usd(p.margin)} = ${pct(p.margin / (size * mark))} of notional (target ${pct(ev.targets.perpMarginRatio)})`,
    );
    print(`Hedged: ${exposure.toFixed(6)} ${coin} long vs ${size} ${coin} short.`);
  }

  return {
    ran,
    /** Report what the journal gained since the last call, and each transfer's progress. */
    async afterTick(_r?: TickResult): Promise<void> {
      const fresh = ev.journal.actions().flatMap((a) => a.steps).filter((s) => s.seq > seen).sort((a, b) => a.seq - b.seq);
      for (const e of fresh) {
        if (e.kind === BRIDGE_KIND) {
          // A transfer's progress (its send is reported with its bridge step).
          if (e.step !== "intent" && e.step !== "sending" && e.step !== "sent" && transfers.get(e.id) !== e.step) {
            const t = transferFromJournal(ev.journal.action(e.id)!);
            print(`  transfer ${e.id}: ${e.step === "arrived" || e.step === "failed" ? e.step : t.status}${e.data.note ? ` (${e.data.note as string})` : ""}`);
          }
          transfers.set(e.id, e.step);
        } else if (e.kind === EPISODE_KIND) {
          const ep = log.load(e.id);
          await onEntry(e, { plan: ep.plan, goal: ep.goal.kind, planGoal: ep.planGoal.kind }).catch((err: unknown) => print(`  (could not report ${e.step}: ${(err as Error).message})`));
        }
      }
      if (fresh.length) seen = fresh.at(-1)!.seq;
    },
  };
}
