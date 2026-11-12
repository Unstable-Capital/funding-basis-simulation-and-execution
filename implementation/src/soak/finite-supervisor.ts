/** Launch-owned keyless IPC supervisor. No ledger, lifecycle, key, RPC, journal or send dependencies.
 * Lease proposals are observations only. A separate serialized writer adapter must commit both stores before ACK.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import { currentProcessIdentity, assertCurrentProcessIdentity, assertKernelProcessIdentity, kernelProcessIdentity } from "./process-identity.ts";
import { digest, parseUtc } from "./primitives.ts";
import type { Lease, ProcessIdentity } from "./types.ts";
import { HANDSHAKE_MS, binding, checkSupervisor as check, decodeFrame, detach, encodeFrame, exact, fresh, makeLease, same,
  type Frame, type Received, type SupervisorBinding } from "./finite-supervisor-protocol.ts";

export type SupervisorMode = "reviewed-sea" | "source-test";
export interface SupervisorLaunch {
  kind: "finite-supervisor-launch.v1"; mode: SupervisorMode; nonce: string; writer: ProcessIdentity; supervisor: ProcessIdentity;
  executableSha256: string; handshake: Received;
}
export interface SupervisorSnapshot {
  launch: SupervisorLaunch; binding: SupervisorBinding | null; lease: Lease | null; heartbeat: Received; proposal: Received | null;
}
const TOKEN = Symbol("finite-supervisor"), owned = new WeakMap<object, { mode: SupervisorMode; assertCurrent: () => void }>();
const kernel = ({ pid, startIdentity, bootId }: ProcessIdentity) => ({ pid, startIdentity, bootId });
function imageHash(pid: number): string {
  const fd = openSync(`/proc/${pid}/exe`, "r");
  try {
    const before = fstatSync(fd), hash = createHash("sha256"), buf = Buffer.alloc(1 << 20); let total = 0, count: number;
    check(before.isFile() && before.size > 0 && before.size < 512 * 1024 ** 2);
    while ((count = readSync(fd, buf, 0, buf.length, null))) { total += count; check(total <= before.size); hash.update(buf.subarray(0, count)); }
    const after = fstatSync(fd); check(total === before.size && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs);
    return hash.digest("hex");
  } finally { closeSync(fd); }
}
function received(frame: Frame): Received { return { frame, receivedAt: new Date().toISOString(), receivedMonotonicNs: String(process.hrtime.bigint()) }; }
export function assertFiniteSupervisor(value: unknown, mode?: SupervisorMode): asserts value is FiniteSupervisor {
  check(typeof value === "object" && value !== null && owned.has(value) && (!mode || owned.get(value)?.mode === mode));
  owned.get(value as object)!.assertCurrent();
}

export class FiniteSupervisor {
  #mode: SupervisorMode;
  get mode(): SupervisorMode { return this.#mode; }
  #child: ChildProcess; #writer = currentProcessIdentity(); #nonce = randomUUID(); #onLost: () => void;
  #launch?: SupervisorLaunch; #binding?: SupervisorBinding; #lease?: Lease; #heartbeat?: Received; #proposal?: Received;
  #leaseSource?: Received;
  #last?: Received; #seq = 0; #rx = 0; #lost = false; #closed = false; #timer: ReturnType<typeof setInterval>;
  #resolveHello!: () => void; #rejectHello!: (e: Error) => void; #resolveBind?: (lease: Lease) => void; #rejectBind?: (e: Error) => void;
  #pendingWrites = 0;
  #expectedImage: string; #spawnedKernel?: ReturnType<typeof kernelProcessIdentity>;
  private constructor(token: symbol, mode: SupervisorMode, onLost: () => void) {
    check(token === TOKEN && typeof onLost === "function"); this.#mode = mode; this.#onLost = onLost;
    // No caller-selected executable/arguments/environment. Source mode can never masquerade as SEA mode.
    check(mode === "reviewed-sea" ? isSea() : !isSea());
    this.#expectedImage = imageHash(process.pid);
    const args = mode === "reviewed-sea" ? ["_finite-supervisor-worker"] :
      ["--import", fileURLToPath(import.meta.resolve("tsx")), fileURLToPath(new URL("../cli/finite-supervisor-worker.ts", import.meta.url))];
    this.#child = spawn(process.execPath, args, { cwd: "/", env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json" });
    this.#timer = setInterval(() => { try { this.#assertLive(); } catch { this.#lose(); } }, 100);
    this.#child.on("message", raw => { try { this.#receive(raw); } catch { this.#lose(); } });
    this.#child.on("error", () => this.#lose()); this.#child.on("exit", () => this.#lose()); this.#child.on("disconnect", () => this.#lose());
    owned.set(this, { mode, assertCurrent: () => this.#assertLive() }); Object.freeze(this);
  }
  static async launch(mode: SupervisorMode, onLost: () => void): Promise<FiniteSupervisor> {
    const channel = new FiniteSupervisor(TOKEN, mode, onLost);
    try {
      await new Promise<void>((resolve, reject) => {
        channel.#resolveHello = resolve; channel.#rejectHello = reject;
        channel.#child.once("spawn", () => {
          try { channel.#spawnedKernel = kernelProcessIdentity(channel.#child.pid!); channel.#send("hello", { mode }); } catch { channel.#lose(); }
        });
      });
      channel.#assertLive(); return channel;
    } catch { channel.close(); throw Error("finite-supervisor: launch-refused"); }
  }
  #started = received({ version: 1, nonce: this.#nonce, seq: 1, type: "local-start", from: this.#writer, utc: new Date().toISOString(), monotonicNs: String(process.hrtime.bigint()), data: null });
  #assertLive(): void {
    try {
    check(!this.#lost && !this.#closed && this.#child.connected); assertCurrentProcessIdentity(this.#writer);
    if (this.#spawnedKernel) assertKernelProcessIdentity(this.#spawnedKernel);
    if (!this.#lease) fresh(this.#started, HANDSHAKE_MS);
    fresh(this.#heartbeat ?? this.#started, this.#binding ? this.#binding.silenceAlarmSeconds * 1000 : HANDSHAKE_MS);
    if (this.#lease) { check(Date.now() < parseUtc(this.#lease.expiresAt) && this.#leaseSource && this.#binding); fresh(this.#leaseSource!, this.#binding!.leaseDurationSeconds * 1000); }
    } catch { this.#lose(); throw Error("finite-supervisor: invalid-or-lost-channel"); }
  }
  #lose(): void {
    if (this.#lost || this.#closed) return; this.#lost = true; clearInterval(this.#timer);
    this.#rejectHello?.(Error("finite-supervisor: launch-refused")); this.#rejectBind?.(Error("finite-supervisor: bind-refused"));
    try { this.#onLost(); } catch { /* The channel is already permanently revoked. */ }
    this.#child.kill("SIGTERM");
  }
  #send(type: string, data: unknown): void {
    try {
    check(!this.#lost && !this.#closed && this.#child.connected);
    const frame: Frame = { version: 1, nonce: this.#nonce, seq: ++this.#seq, type, from: this.#writer,
      utc: new Date().toISOString(), monotonicNs: String(process.hrtime.bigint()), data };
    check(this.#pendingWrites < 2); this.#pendingWrites++;
    if (!this.#child.send(encodeFrame(frame), error => { this.#pendingWrites--; if (error) this.#lose(); })) this.#lose();
    check(!this.#lost);
    } catch { this.#lose(); throw Error("finite-supervisor: invalid-or-lost-channel"); }
  }
  #receive(raw: unknown): void {
    this.#assertLive(); const f = decodeFrame(raw), r = received(f);
    check(f.nonce === this.#nonce && f.seq === this.#rx + 1 && f.from.pid === this.#child.pid && f.from.bootId === this.#writer.bootId);
    check(same(kernel(f.from), this.#spawnedKernel)); assertKernelProcessIdentity(kernel(f.from));
    fresh(r, this.#binding ? this.#binding.heartbeatEverySeconds * 1000 : HANDSHAKE_MS);
    if (this.#last) check(BigInt(f.monotonicNs) >= BigInt(this.#last.frame.monotonicNs) && parseUtc(f.utc) >= parseUtc(this.#last.frame.utc));
    if (!this.#launch) {
      check(f.type === "hello" && exact(f.data, ["mode", "writer", "environmentKeys"]) && same(f.data, { mode: this.#mode, writer: this.#writer, environmentKeys: [] }));
      check(imageHash(f.from.pid) === this.#expectedImage); assertKernelProcessIdentity(kernel(f.from));
      this.#launch = { kind: "finite-supervisor-launch.v1", mode: this.#mode, nonce: this.#nonce, writer: detach(this.#writer), supervisor: detach(f.from), executableSha256: this.#expectedImage, handshake: r };
      this.#heartbeat = r; this.#resolveHello();
    } else {
      check(same(f.from, this.#launch.supervisor) && this.#binding);
      const b = this.#binding!;
      check(exact(f.data, ["stageId", "manifestIntentSha256", "lease"]) && (f.data as { stageId: string }).stageId === b.stageId && (f.data as { manifestIntentSha256: string }).manifestIntentSha256 === b.manifestIntentSha256);
      const lease = (f.data as { lease: Lease | null }).lease;
      if (f.type === "bound") {
        check(!this.#lease && this.#resolveBind && lease && same(lease, makeLease(b, f.from, f.utc, null)));
        this.#lease = detach(lease!); this.#leaseSource = r; this.#heartbeat = r; this.#resolveBind!(detach(this.#lease)); this.#resolveBind = undefined;
      } else if (f.type === "heartbeat") {
        check(this.#lease && lease === null); this.#heartbeat = r;
      } else if (f.type === "proposal") {
        check(this.#lease && !this.#proposal && lease && same(lease, makeLease(b, f.from, f.utc, this.#lease!)));
        this.#proposal = r; this.#heartbeat = r;
      } else check(false);
    }
    this.#rx = f.seq; this.#last = r;
  }
  snapshot(): SupervisorSnapshot {
    this.#assertLive(); check(this.#launch && this.#heartbeat);
    return detach({ launch: this.#launch!, binding: this.#binding ?? null, lease: this.#lease ?? null, heartbeat: this.#heartbeat!, proposal: this.#proposal ?? null });
  }
  async bind(input: SupervisorBinding): Promise<Lease> {
    this.#assertLive(); check(this.#launch && !this.#binding); const b = detach(input); binding(b); this.#binding = b;
    return new Promise<Lease>((resolve, reject) => { this.#resolveBind = resolve; this.#rejectBind = reject; try { this.#send("bind", b); } catch { this.#lose(); } });
  }
  /** Call only after actual completed serialized owner work. This message does not itself prove Engine success. */
  progress(): void { this.#assertLive(); check(this.#binding && this.#lease); this.#send("progress", { stageId: this.#binding!.stageId, manifestIntentSha256: this.#binding!.manifestIntentSha256 }); }
  /** ACK is protocol bookkeeping, never a durable commit. Caller must separately commit ledger then lifecycle. */
  acknowledge(proposal: Received): void {
    this.#assertLive(); check(this.#binding && this.#lease && this.#proposal && same(proposal, this.#proposal));
    fresh(this.#proposal!, this.#binding!.leaseDurationSeconds * 1000);
    const lease = (this.#proposal!.frame.data as { lease: Lease }).lease;
    this.#send("ack", { stageId: this.#binding!.stageId, manifestIntentSha256: this.#binding!.manifestIntentSha256, leaseSha256: digest(lease) });
    this.#lease = detach(lease); this.#leaseSource = this.#proposal; this.#proposal = undefined;
  }
  close(): void { if (this.#closed) return; this.#lose(); this.#closed = true; clearInterval(this.#timer); this.#child.kill("SIGTERM"); }
}

export const launchFiniteSupervisor = (onLost: () => void): Promise<FiniteSupervisor> => FiniteSupervisor.launch("reviewed-sea", onLost);
/** Explicitly nonlive source transport for qualification. Live enrollment must require reviewed-sea branding. */
export const launchSourceTestSupervisor = (onLost: () => void): Promise<FiniteSupervisor> => FiniteSupervisor.launch("source-test", onLost);

/** Hidden SEA/source worker entry. Inherited IPC is required; no application configuration is loaded. */
export function runFiniteSupervisorWorker(): void {
  check(process.connected && typeof process.send === "function" && process.argv.length === (isSea() ? 3 : 2));
  check(Object.keys(process.env).length === 0);
  const own = currentProcessIdentity(); let writer: ProcessIdentity | undefined, nonce: string | undefined, b: SupervisorBinding | undefined;
  let lease: Lease | undefined, pending: Lease | undefined, rx = 0, tx = 0, last: Received | undefined, progress: Received | undefined;
  const start = process.hrtime.bigint(); let lastHeartbeat = start, pendingWrites = 0;
  let leaseUntilNs: bigint | undefined, pendingUntilNs: bigint | undefined, pendingAt: string | undefined;
  const stop = () => { clearInterval(timer); process.exit(1); };
  const live = () => { assertCurrentProcessIdentity(own); check(process.connected && process.ppid > 1);
    if (writer) { check(process.ppid === writer.pid); assertKernelProcessIdentity(kernel(writer)); }
    const now = process.hrtime.bigint();
    if (!b) check(now - start < BigInt(HANDSHAKE_MS) * 1_000_000n);
    if (b && lease) { check(Date.now() < parseUtc(lease.expiresAt) && leaseUntilNs !== undefined && now < leaseUntilNs); check(progress); fresh(progress!, b.maxProgressAgeSeconds * 1000); }
  };
  const origin = () => ({ utc: new Date().toISOString(), monotonicNs: String(process.hrtime.bigint()) });
  const send = (type: string, data: unknown, at = origin()) => {
    live(); const frame: Frame = { version: 1, nonce: nonce!, seq: ++tx, type, from: own, ...at, data };
    check(pendingWrites < 2); pendingWrites++;
    if (!process.send!(encodeFrame(frame), error => { pendingWrites--; if (error) stop(); })) stop();
  };
  const data = (value: Lease | null) => ({ stageId: b!.stageId, manifestIntentSha256: b!.manifestIntentSha256, lease: value });
  const timer = setInterval(() => { try {
    live(); if (!b || !lease || process.hrtime.bigint() - lastHeartbeat < BigInt(b.heartbeatEverySeconds) * 1_000_000_000n) return;
    lastHeartbeat = process.hrtime.bigint();
    if (!pending) { const at = origin(); pending = makeLease(b, own, at.utc, lease); pendingAt = at.utc; pendingUntilNs = BigInt(at.monotonicNs) + BigInt(b.leaseDurationSeconds) * 1_000_000_000n; send("proposal", data(pending), at); }
    else send("heartbeat", data(null));
  } catch { stop(); } }, 100);
  process.on("disconnect", stop);
  process.on("message", raw => { try {
    live(); const f = decodeFrame(raw), r = received(f); check(f.seq === rx + 1 && f.from.pid === process.ppid && f.from.bootId === own.bootId);
    assertKernelProcessIdentity(kernel(f.from)); fresh(r, b ? b.heartbeatEverySeconds * 1000 : HANDSHAKE_MS);
    if (last) check(BigInt(f.monotonicNs) >= BigInt(last.frame.monotonicNs) && parseUtc(f.utc) >= parseUtc(last.frame.utc));
    if (!writer) {
      check(f.type === "hello" && same(f.data, { mode: isSea() ? "reviewed-sea" : "source-test" })); writer = detach(f.from); nonce = f.nonce;
      send("hello", { mode: isSea() ? "reviewed-sea" : "source-test", writer, environmentKeys: Object.keys(process.env).sort() });
    } else {
      check(same(f.from, writer) && f.nonce === nonce);
      if (!b) {
        check(f.type === "bind"); binding(f.data as SupervisorBinding); b = detach(f.data as SupervisorBinding); progress = r;
        const at = origin(); lease = makeLease(b, own, at.utc, null); leaseUntilNs = BigInt(at.monotonicNs) + BigInt(b.leaseDurationSeconds) * 1_000_000_000n; send("bound", data(lease), at); lastHeartbeat = process.hrtime.bigint();
      } else if (f.type === "progress") {
        check(same(f.data, { stageId: b.stageId, manifestIntentSha256: b.manifestIntentSha256 })); progress = r;
      } else if (f.type === "ack") {
        check(pending && same(f.data, { stageId: b.stageId, manifestIntentSha256: b.manifestIntentSha256, leaseSha256: digest(pending) }));
        check(pendingUntilNs !== undefined && process.hrtime.bigint() < pendingUntilNs && pendingAt !== undefined && Date.now() >= parseUtc(pendingAt) && Date.now() < parseUtc(pending!.expiresAt));
        lease = pending; leaseUntilNs = pendingUntilNs; pending = undefined; pendingUntilNs = undefined; pendingAt = undefined;
      } else check(false);
    }
    rx = f.seq; last = r;
  } catch { stop(); } });
}
