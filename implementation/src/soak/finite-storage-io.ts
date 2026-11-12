/** Filesystem helpers for shared finite ownership. No writer ownership is granted by these functions. */
import { constants as C, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync as unlinkOwnedTemporary, writeSync, type BigIntStats } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { boundedCanonicalJson } from "./contracts.ts";

export interface FileFloor { dev: string; ino: string; bytes: number; sha256: string }
class FiniteError extends Error { constructor(code: string) { super(`finite storage: ${code}`); } }
export const finiteCheck = (ok: unknown, code: string): void => { if (!ok) throw new FiniteError(code); };
/** Public boundaries never preserve adapter-controlled messages, even if the adapter calls finiteCheck. */
export const finiteError = (_error: unknown): Error => new FiniteError("verification-or-storage-failed");
export const jsonLine = (v: unknown) => Buffer.from(boundedCanonicalJson(v) + "\n");
export const byteHash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
export const equal = (a: unknown, b: unknown) => boundedCanonicalJson(a) === boundedCanonicalJson(b);
export const physical = (s: BigIntStats) => ({ dev: String(s.dev), ino: String(s.ino) });
const token = (s: BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.uid, s.nlink].join(":");

export function directoryFd(path: string): number {
  finiteCheck(isAbsolute(path) && resolve(path) === path, "canonical-path-required");
  let fd = openSync(sep, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    for (const part of path.split(sep).filter(Boolean)) {
      const next = openSync(`/proc/self/fd/${fd}/${part}`, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      closeSync(fd); fd = next;
    }
    const named = lstatSync(path, { bigint: true }), held = fstatSync(fd, { bigint: true });
    finiteCheck(named.isDirectory() && named.dev === held.dev && named.ino === held.ino, "directory-changed");
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
export function canonicalDirectory(path: string): void { closeSync(directoryFd(path)); }
/** Keep mutation attached to the checked parent inode even if its public name changes. */
export function makePrivateDirectory(path: string, owned: () => void): { dev: string; ino: string } {
  owned(); const fd = directoryFd(dirname(path));
  let child = -1;
  try {
    const name = `/proc/self/fd/${fd}/${basename(path)}`;
    owned(); mkdirSync(name, { mode: 0o700 }); child = openSync(name, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    const s = fstatSync(child, { bigint: true }), id = physical(s);
    finiteCheck(s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o700n && readdirSync(`/proc/self/fd/${child}`).length === 0, "new-directory-not-empty-or-private");
    owned(); fsyncSync(child); fsyncSync(fd); owned();
    finiteCheck(equal(physical(lstatSync(path, { bigint: true })), id), "created-directory-replaced"); return id;
  }
  finally { try { if (child >= 0) closeSync(child); } finally { closeSync(fd); } }
}
export function checkedFile(path: string, maximum: number, privateMode = true): { fd: number; stat: BigIntStats } {
  finiteCheck(isAbsolute(path) && resolve(path) === path, "canonical-path-required");
  const parent = directoryFd(dirname(path)); let fd = -1;
  try {
    const parentIdentity = fstatSync(parent, { bigint: true });
    fd = openSync(`/proc/self/fd/${parent}/${basename(path)}`, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    canonicalDirectory(dirname(path)); const namedParent = lstatSync(dirname(path), { bigint: true });
    finiteCheck(namedParent.dev === parentIdentity.dev && namedParent.ino === parentIdentity.ino, "file-parent-changed");
    const stat = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
    finiteCheck(stat.isFile() && named.isFile() && stat.dev === named.dev && stat.ino === named.ino && stat.nlink === 1n && stat.uid === BigInt(process.getuid!()) &&
      (privateMode ? (stat.mode & 0o7777n) === 0o600n : (stat.mode & 0o7022n) === 0n) && stat.size <= BigInt(maximum), "private-file-or-size");
    return { fd, stat };
  } catch (e) { if (fd >= 0) closeSync(fd); throw e; }
  finally { closeSync(parent); }
}
export function readExactFile(path: string, maximum: number, privateMode = true): Buffer {
  return readExactFileWithIdentity(path, maximum, privateMode).bytes;
}
/** Bytes and retained physical identity from the same checked descriptor; no cache or skipped final seals. */
export function readExactFileWithIdentity(path: string, maximum: number, privateMode = true): { bytes: Buffer; identity: { dev: string; ino: string } } {
  const { fd, stat } = checkedFile(path, maximum, privateMode);
  try {
    const bytes = Buffer.alloc(Number(stat.size)); let offset = 0;
    while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, offset); finiteCheck(n > 0, "short-read"); offset += n; }
    finiteCheck(token(fstatSync(fd, { bigint: true })) === token(stat) && token(lstatSync(path, { bigint: true })) === token(stat), "file-changed");
    return { bytes, identity: physical(stat) };
  } finally { closeSync(fd); }
}
/** Streaming prefix verification, bounded before allocation; complete validated suffixes are retained. */
export function fileFloor(path: string, maximum: number, expected?: FileFloor): FileFloor {
  const { fd, stat } = checkedFile(path, maximum);
  try {
    const size = expected?.bytes ?? Number(stat.size);
    finiteCheck(Number.isSafeInteger(size) && size >= 0 && size <= Number(stat.size) && (!expected || equal(physical(stat), { dev: expected.dev, ino: expected.ino })), "missing-physical-prefix");
    const hash = createHash("sha256"), chunk = Buffer.alloc(Math.min(64 << 10, size)); let offset = 0;
    while (offset < size) { const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset); finiteCheck(n > 0, "short-read"); hash.update(chunk.subarray(0, n)); offset += n; }
    finiteCheck(token(fstatSync(fd, { bigint: true })) === token(stat) && token(lstatSync(path, { bigint: true })) === token(stat), "file-changed");
    const result = { ...physical(stat), bytes: size, sha256: hash.digest("hex") };
    finiteCheck(!expected || equal(result, expected), "history-prefix-mismatch"); return result;
  } finally { closeSync(fd); }
}
export function writeComplete(fd: number, bytes: Buffer, owned: () => void): void {
  let offset = 0;
  while (offset < bytes.length) { owned(); const n = writeSync(fd, bytes, offset, bytes.length - offset); finiteCheck(n > 0, "short-write"); offset += n; }
  owned(); fsyncSync(fd); owned();
}
/** Guard both normal and failure paths; uncertain temporary files remain for inspection. */
export function publishJson(directory: string, name: string, value: unknown, exclusive: boolean, owned: () => void): void {
  finiteCheck(name.length > 0 && !name.includes(sep) && name !== "." && name !== "..", "invalid-publication-name");
  owned(); const dir = directoryFd(directory); let fd = -1;
  try {
    const parent = physical(fstatSync(dir, { bigint: true }));
    const guard = () => { owned(); canonicalDirectory(directory); finiteCheck(equal(physical(lstatSync(directory, { bigint: true })), parent) && equal(physical(fstatSync(dir, { bigint: true })), parent), "publication-parent-changed"); };
    const target = `/proc/self/fd/${dir}/${name}`, temporary = `/proc/self/fd/${dir}/${name}.${randomUUID()}.tmp`, bytes = jsonLine(value);
    guard(); fd = openSync(temporary, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    writeComplete(fd, bytes, guard);
    const readBack = () => {
      const stat = fstatSync(fd, { bigint: true });
      finiteCheck(stat.isFile() && stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o7777n) === 0o600n && stat.nlink === 1n && stat.size === BigInt(bytes.length), "published-file-shape");
      const actual = Buffer.alloc(bytes.length); let offset = 0;
      while (offset < actual.length) { const n = readSync(fd, actual, offset, actual.length - offset, offset); finiteCheck(n > 0, "short-read"); offset += n; }
      finiteCheck(actual.equals(bytes) && token(fstatSync(fd, { bigint: true })) === token(stat), "published-bytes-changed");
    };
    readBack();
    const held = physical(fstatSync(fd, { bigint: true }));
    finiteCheck(equal(held, physical(lstatSync(temporary, { bigint: true }))), "temporary-replaced"); guard();
    if (exclusive) linkSync(temporary, target); else renameSync(temporary, target);
    finiteCheck(equal(held, physical(lstatSync(target, { bigint: true }))), "published-file-replaced");
    // Exclusive publication keeps its temporary hardlink until safely unlinked by the owning caller below.
    if (exclusive) {
      guard(); finiteCheck(equal(held, physical(lstatSync(temporary, { bigint: true }))), "temporary-replaced");
      // unlink is restricted to our still-matching temporary, never an enrollment barrier.
      unlinkOwnedTemporary(temporary);
    }
    guard(); fsyncSync(dir); readBack(); guard();
  } finally { try { if (fd >= 0) closeSync(fd); } finally { closeSync(dir); } }
}
/** Last complete record at a retained byte boundary, without allocating the entire history. */
export function lastRecord(path: string, bytes: number, maximum: number): Record<string, any> | null {
  const { fd, stat } = checkedFile(path, 2 * 1024 ** 3);
  try {
    finiteCheck(Number.isSafeInteger(bytes) && bytes >= 0 && BigInt(bytes) <= stat.size, "invalid-record-boundary");
    if (bytes === 0) return null;
    const size = Math.min(bytes, maximum + 1), raw = Buffer.alloc(size); let offset = 0;
    while (offset < size) { const n = readSync(fd, raw, offset, size - offset, bytes - size + offset); finiteCheck(n > 0, "short-read"); offset += n; }
    finiteCheck(raw.at(-1) === 10, "incomplete-record-boundary");
    const start = raw.lastIndexOf(10, raw.length - 2) + 1;
    finiteCheck((start > 0 || size === bytes) && size - start <= maximum, "record-size-limit");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(start, -1)));
    finiteCheck(token(fstatSync(fd, { bigint: true })) === token(stat) && token(lstatSync(path, { bigint: true })) === token(stat), "file-changed"); return value;
  } finally { closeSync(fd); }
}
