import type { Direction } from "../bridge/types.ts";
import type { Config } from "../config/schema.ts";
import { ACCEPTANCE_STAGES, type AcceptanceStage, type EngineSnapshot, type Goal } from "../engine/types.ts";
import { distances, equity, planRebalance, rebalancePolicy, type Policy } from "../rebalance/policy.ts";
import { deriveTargets, type Targets } from "../strategy/targets.ts";
import { rebalanceOverlay, type RunConfigs } from "./config.ts";
import { checkPlan, recentreExcess, transferRule, type ExpectedPlan } from "./expect.ts";
import type { CapitalProfile } from "./profiles.ts";
export type TriggerMethod = "plan" | "minimal" | "price";
export const TRIGGER_METHODS: readonly TriggerMethod[] = [];
export interface PhaseContext {
    method: TriggerMethod;
    profile: CapitalProfile;
    configs: RunConfigs;
    snap: EngineSnapshot;
    targets: Targets;
    policy: Policy;
}
export interface Trigger {
    overlay?: object;
    move?: number;
    restore?: boolean;
    note: string;
    skip?: string;
}
export interface StagePhase {
    name: string;
    goal: (c: PhaseContext) => Goal;
    trigger?: (c: PhaseContext) => Trigger;
    setup?: (c: PhaseContext) => {
        bridge: {
            to: "base" | "hl";
            usd: number;
        };
    };
    drill?: {
        spec: string;
        required: boolean;
    };
    expect: (c: Pick<PhaseContext, "method">) => ExpectedPlan;
    outcome: "idle" | "aborted";
}
export type StageCheck = "transferWithin120s" | "longConfirmed" | "shortAttempts" | "flatAfterRewind" | "unhedgedWithinLimit" | "splitAfterStart" | "arrivalThenOpen" | "leverageSetting" | "restartFollowedTransfer" | "bumpedGrowRefused" | "netLongWithin30s" | "imageState" | "emergencyAtTrigger" | "emergencyWithin60s" | "hedgedAfterEveryGroup" | "freeMarginFirst" | "localUnstaged" | "bridgeAttempts" | "l2ShrankLong" | "nextTickCompletes" | "closedClean";
export interface StageSpec {
    id: AcceptanceStage;
    title: string;
    proves: number[];
    from: "idle" | "hedged";
    readOnly?: boolean;
    phases: StagePhase[];
    endAt: "last" | "flat" | "none";
    checks: StageCheck[];
    costUsd: number;
}
export const STAGES: readonly StageSpec[] = [];
export const stageSpec = (id: AcceptanceStage): never => { throw Error("Operational rehearsal presets are omitted from this edition"); };
export function selectStages(o: { from?: string; only?: string }, order: readonly AcceptanceStage[] = ACCEPTANCE_STAGES): StageSpec[] { throw Error("Operational rehearsal presets are omitted from this edition"); }
