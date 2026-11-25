import type { AcceptanceStage } from "../engine/types.ts";
import type { SideOverlay } from "./config.ts";
import { dropWithdrawal, type StageSpec, type TriggerMethod } from "./stages.ts";
export interface CapitalProfile {
    name: "200" | "18";
    equityUsd: number;
    config: object;
    preflight: {
        baseUsdcMin: number;
        ethMin: number;
        hlUsdcMin: number;
        hlUsdcMax: number;
    };
    l2BridgeUsd: number;
    imageFreeUsd: number;
    riseOverlay: SideOverlay;
    maxMinimalRiseGap?: number;
    cannot: Partial<Record<AcceptanceStage, string>>;
    order?: AcceptanceStage[];
    method?: TriggerMethod;
    costs?: Partial<Record<AcceptanceStage, number>>;
    waive?: Readonly<Record<string, string>>;
    gaps?: readonly string[];
    variants?: Partial<Record<AcceptanceStage, (s: StageSpec) => StageSpec>>;
    notes: string[];
}
export const RECORD: CapitalProfile = new Proxy({} as any, {get(){ throw Error("Operational rehearsal presets are omitted from this edition"); }});
export const SMALL: CapitalProfile = new Proxy({} as any, {get(){ throw Error("Operational rehearsal presets are omitted from this edition"); }});
export const PROFILES = {} as Readonly<Record<string, CapitalProfile>>;
export function chooseProfile(name: string | undefined, totalUsd?: number): CapitalProfile { throw Error("Operational rehearsal presets are omitted from this edition"); }
