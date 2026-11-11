/** Private, bounded evidence capture. Never opens a writable journal or repairs its tail. */
import { constants as C, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const jsonBytes = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
/** Check the remaining record budget before JSON decoding; never split a whole large file into strings. */
export function boundedRows(bytes: Buffer, maxRows: number): Record<string, unknown>[] {
  check(Number.isSafeInteger(maxRows) && maxRows >= 0 && maxRows <= 500_000);
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const end = bytes.indexOf(10, offset); check(end >= 0);
    const line = bytes.subarray(offset, end).toString("utf8"); offset = end + 1;
    if (!line.trim()) continue;
    check(rows.length < maxRows);
    const row: unknown = JSON.parse(line); check(row !== null && typeof row === "object" && !Array.isArray(row));
    rows.push(row as Record<string, unknown>);
  }
  return rows;
}
const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) => a.dev === b.dev && a.ino === b.ino;
function check(ok: unknown): asserts ok { if (!ok) throw new Error("unsafe_or_changed_file"); }

/** Walk held directories without following a user-controlled symbolic link. Linux reporting worker. */
function directory(path: string): number {
  check(process.platform === "linux" && isAbsolute(path) && resolve(path) === path);
  let fd = openSync("/", C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    for (const part of path.split("/").filter(Boolean)) {
      const next = openSync(`/proc/self/fd/${fd}/${part}`, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      closeSync(fd); fd = next;
      const st = fstatSync(fd), stickyRoot = st.uid === 0 && (st.mode & 0o1000) !== 0;
      check([0, process.getuid!()].includes(st.uid) && ((st.mode & 0o022) === 0 || stickyRoot));
    }
    check(same(lstatSync(path), fstatSync(fd)) && !lstatSync(path).isSymbolicLink());
    return fd;
  } catch (e) { closeSync(fd); throw e; }
}
export interface Captured {
  bytes: Buffer; source: { pathSha256: string; dev: number; ino: number; observedBytes: number; observedSha256: string; completeBytes: number; tornTailBytes: number };
}
/** Two equal reads of the initially observed extent; later append is allowed, replacement/truncation is refused. */
export function capture(path: string, maxBytes: number): Captured {
  check(isAbsolute(path) && resolve(path) === path);
  const parent = directory(dirname(path)); let fd: number | undefined;
  try {
    fd = openSync(`/proc/self/fd/${parent}/${basename(path)}`, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    const st = fstatSync(fd); check(st.isFile() && st.size <= maxBytes && st.nlink === 1 && [0, process.getuid!()].includes(st.uid));
    const read = () => {
      const bytes = Buffer.alloc(st.size); let offset = 0;
      while (offset < bytes.length) { const n = readSync(fd!, bytes, offset, bytes.length - offset, offset); check(n > 0); offset += n; }
      return bytes;
    };
    const bytes = read(); check(bytes.equals(read()));
    check(same(st, fstatSync(fd)) && fstatSync(fd).size >= st.size && same(st, lstatSync(path)) && !lstatSync(path).isSymbolicLink());
    check(same(fstatSync(parent), lstatSync(dirname(path))) && !lstatSync(dirname(path)).isSymbolicLink());
    const end = bytes.lastIndexOf(10) + 1;
    return { bytes: bytes.subarray(0, end), source: { pathSha256: sha256(path), dev: st.dev, ino: st.ino, observedBytes: bytes.length, observedSha256: sha256(bytes), completeBytes: end, tornTailBytes: bytes.length - end } };
  } finally { if (fd !== undefined) closeSync(fd); closeSync(parent); }
}
export function logFiles(path: string): string[] {
  const fd = directory(path);
  try {
    const names = readdirSync(`/proc/self/fd/${fd}`).filter(x => /^\d{4}-\d\d-\d\d\.ndjson$/.test(x)).sort();
    check(names.length <= 40 && same(fstatSync(fd), lstatSync(path)));
    return names.map(n => join(path, n));
  } finally { closeSync(fd); }
}
export interface SavedFile { name: string; bytes: number; sha256: string }
/** All paths are fixed internal basenames. Publication is exclusive; completion is a separate last file. */
export class BundleDirectory {
  readonly path: string; #fd: number; #parent: number; #closed = false;
  #charged = 0;
  constructor(path: string, private readonly maximumBytes = Number.MAX_SAFE_INTEGER, private readonly terminalReserveBytes = 0) {
    check(Number.isSafeInteger(maximumBytes) && maximumBytes > 0 && Number.isSafeInteger(terminalReserveBytes) && terminalReserveBytes >= 0 && terminalReserveBytes < maximumBytes);
    check(isAbsolute(path) && resolve(path) === path);
    this.path = path; this.#parent = directory(dirname(path));
    let fd: number | undefined;
    try {
      const name = basename(path);
      check(name.length > 0);
      const held = `/proc/self/fd/${this.#parent}/${name}`;
      mkdirSync(held, { mode: 0o700 });
      fd = openSync(held, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW); this.#fd = fd;
      // Never chmod an unexpected replacement into acceptance or write into a pre-populated directory.
      const st = fstatSync(fd); check(st.uid === process.getuid!() && (st.mode & 0o7777) === 0o700 && readdirSync(`/proc/self/fd/${fd}`).length === 0);
      this.assert(); fsyncSync(fd); fsyncSync(this.#parent);
    } catch (e) { if (fd !== undefined) closeSync(fd); closeSync(this.#parent); throw e; }
  }
  assert() {
    check(!this.#closed && same(fstatSync(this.#parent), lstatSync(dirname(this.path))) && !lstatSync(dirname(this.path)).isSymbolicLink());
    const st = lstatSync(this.path);
    check(!st.isSymbolicLink() && same(st, fstatSync(this.#fd)) && st.uid === process.getuid!() && (st.mode & 0o7777) === 0o700);
  }
  write(name: string, bytes: Buffer, maxBytes = 64 << 20): SavedFile {
    this.assert(); check(/^[a-z0-9][a-z0-9.-]{0,99}$/.test(name) && bytes.length <= maxBytes);
    const terminal = name === "manifest.json" || name === "complete.json";
    // Exclusive publication briefly retains BOTH names; a crash can leave both logical file extents.
    check(this.#charged + 2 * bytes.length <= this.maximumBytes - (terminal ? 0 : this.terminalReserveBytes));
    // Charge before opening/writing: a failed write may retain a partial temporary file.
    this.#charged += bytes.length;
    const path = `/proc/self/fd/${this.#fd}/${name}`, tmp = `${path}.pending`;
    const fd = openSync(tmp, C.O_RDWR | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(fd, 0o600); writeFileSync(fd, bytes); fsyncSync(fd);
      const held = fstatSync(fd); this.assert();
      check(same(held, lstatSync(tmp)) && !lstatSync(tmp).isSymbolicLink());
      this.#charged += bytes.length; linkSync(tmp, path);
      check(same(held, lstatSync(path)) && !lstatSync(path).isSymbolicLink());
      const observed = Buffer.alloc(bytes.length); let offset = 0;
      while (offset < observed.length) { const n = readSync(fd, observed, offset, observed.length - offset, offset); check(n > 0); offset += n; }
      check(fstatSync(fd).size === bytes.length && observed.equals(bytes));
      check(same(held, lstatSync(tmp))); unlinkSync(tmp); this.#charged -= bytes.length; fsyncSync(this.#fd);
    } finally { closeSync(fd); }
    return { name, bytes: bytes.length, sha256: sha256(bytes) };
  }
  close() { if (!this.#closed) { this.#closed = true; closeSync(this.#fd); closeSync(this.#parent); } }
}
