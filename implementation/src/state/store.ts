import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { toJson } from "../log/logger.ts";

const STATE_VERSION = 1;

export interface StrategyState {
  version: number;
  updatedAt: string;
  /** Lifecycle of the position: deposits checked ("funded"), then the long open, then both legs. */
  stage: "idle" | "funded" | "long-open" | "hedged";
  market?: string;
  /** Capital plan recorded when deposits were confirmed (USDC). */
  capital?: { lendingEquity: number; perpMargin: number; notional: number };
  /** LeverageExecutor contract owned by the strategy wallet (deployed once, reused). */
  executor?: string;
  /** A block at or before the executor's deployment (decimal): where `check` reads its history from. */
  executorBlock?: string;
  /** Long leg as opened (base units as decimal strings). */
  long?: { openedAt: string; collateral: string; debt: string; txHash: string };
  /** Short leg as opened (size in coins, average fill price in USDC). */
  short?: { openedAt: string; coin: string; size: number; avgPrice: number };
  /** Last monitor reading. */
  monitor?: { at: string; band: string; room: number; tightestLeg: string; netDeltaRatio: number; leverage: number; carryApr: number; rebalance?: string };
}

/** JSON state file written atomically (temp file + rename), so a crash never leaves it half-written. */
export class StateStore {
  constructor(readonly path: string) {}

  load(): StrategyState {
    if (!existsSync(this.path)) return { version: STATE_VERSION, updatedAt: new Date(0).toISOString(), stage: "idle" };
    const state = JSON.parse(readFileSync(this.path, "utf8")) as StrategyState;
    if (state.version !== STATE_VERSION) {
      throw new Error(`state file ${this.path} has version ${state.version}, expected ${STATE_VERSION}`);
    }
    return state;
  }

  save(state: StrategyState): StrategyState {
    const next = { ...state, version: STATE_VERSION, updatedAt: new Date().toISOString() };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${toJson(next)}\n`);
    renameSync(tmp, this.path);
    return next;
  }
}
