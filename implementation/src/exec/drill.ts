/**
 * Applying a drill fault where an action reaches one of its fault points (decision 5, "Fault drills"). The action asks
 * ActionContext.fault(point), which journals the firing before returning it; this turns the kind into what happens:
 *
 * - throw: an unexpected error (DrillError);
 * - kill: SIGKILL of this process (sim-world passes a `kill` that throws SimulatedKill, a crash the test restarts from);
 * - reject: the venue's refusal with nothing sent (DrillReject), which the action turns into ActionError("refused")
 *   after settling `none` any key it recorded but never sent; valid only at or before `before:<kind>.send`;
 * - minOutBump: returned to the action, which raises its swap's minimum out (only at after:resizeLong.quote).
 */
import { decodeFunctionData, encodeFunctionData, type Hex } from "viem";
import type { ActionContext, FaultKind, FaultPoint } from "../engine/types.ts";
import { leverageExecutorAbi } from "../executor/artifact.ts";
import type { Call } from "../markets/types.ts";

/** A drilled `throw`. */
export class DrillError extends Error {}
/** A drilled `reject`: the venue refused, nothing was sent. */
export class DrillReject extends Error {
  constructor(readonly point: FaultPoint) {
    super(`drill: the venue refused at ${point} (armed fault); nothing was sent`);
  }
}
/** sim-world's `kill`: the process "died" here; the test reopens the journal and resumes. Never caught by an action. */
export class SimulatedKill extends Error {
  constructor(readonly point: FaultPoint) {
    super(`drill: killed at ${point}`);
  }
}

/** SIGKILL, as `lfa` drills do. */
export function killProcess(point: FaultPoint): never {
  process.kill(process.pid, "SIGKILL");
  throw new SimulatedKill(point);
}

/** Errors an action must let through untouched: they stand for the process stopping, not for an outcome. */
export const isKill = (err: unknown) => err instanceof SimulatedKill;

/** Where a reject is truthful: nothing has gone out yet (decision 5; parseFaults enforces it for LFA_FAULTS). */
const rejectableAt = (point: FaultPoint) => /^(?:before|after):\w+\.(?:quote|intent)$|^before:\w+\.send$/.test(point);

/**
 * The fault armed at `point`, applied: throws for throw, kill and reject; returns "minOutBump" for the caller to apply;
 * undefined when nothing fired.
 */
export function fireFault(
  ctx: Pick<ActionContext, "fault">,
  point: FaultPoint,
  kill: (point: FaultPoint) => never = killProcess,
  /** Whether a reject may fire here; default: at or before before:<kind>.send. A Base step passes false past its intent. */
  rejectable = rejectableAt(point),
): "minOutBump" | undefined {
  const kind: FaultKind | undefined = ctx.fault(point);
  switch (kind) {
    case undefined:
      return undefined;
    case "throw":
      throw new DrillError(`drill: throw at ${point}`);
    case "kill":
      return kill(point);
    case "reject":
      if (!rejectable) throw new DrillError(`drill: a reject at ${point} would claim nothing was sent after the send; refused`);
      throw new DrillReject(point);
    case "minOutBump":
      if (point !== "after:resizeLong.quote") throw new DrillError(`drill: minOutBump applies only at after:resizeLong.quote, not at ${point}`);
      return "minOutBump";
  }
}

/**
 * The executor call with its swap minimum raised far above the quote (×2 + 1), as signed: the estimate's simulation
 * then refuses it, so nothing reaches the chain (class refused). The open's minCollateral or the close's minAmountOut,
 * on the call's data and on every re-quote (Call.refresh).
 */
export function bumpMinOut(call: Call): Call {
  const bump = (data: Hex): Hex => {
    const d = decodeFunctionData({ abi: leverageExecutorAbi, data });
    const args = [...(d.args as readonly unknown[])];
    const i = d.functionName === "open" ? 5 : d.functionName === "close" ? 6 : -1;
    if (i < 0) throw new Error(`minOutBump: ${d.functionName} has no swap minimum`);
    args[i] = (args[i] as bigint) * 2n + 1n;
    return encodeFunctionData({ abi: leverageExecutorAbi, functionName: d.functionName, args } as Parameters<typeof encodeFunctionData>[0]);
  };
  const refresh = call.refresh;
  return { ...call, data: bump(call.data), description: `${call.description} (drill: minimum out bumped)`, ...(refresh && { refresh: async () => bump(await refresh()) }) };
}
