/** Read-only integrity check. A cached index never substitutes for replay or immutable bundle verification. */
import { readdirSync, closeSync, fstatSync } from "node:fs";
import { join } from "node:path";
import { equal, jsonLine, readExactFile, byteHash, fileFloor, directoryFd, physical, type FileFloor } from "../soak/finite-storage-io.ts";
import { check, eventSchema, MAX_EVENTS, MAX_EVENT_BYTES, replayWatch, requestSchema } from "./model.ts";
import { verifyRetainedResults } from "./store.ts";
import { watchIndex, watchMarkdown } from "./report.ts";

export function verifyWatch(root: string) {
  const rootIdentity = () => { const fd = directoryFd(root); try { const s = fstatSync(fd, { bigint: true }); check(s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o700n); return physical(s); } finally { closeSync(fd); } };
  const identity = rootIdentity(), pins = new Map<string, { floor: FileFloor; limit: number }>();
  const read = (name: string, limit: number) => {
    const path = join(root, name), floor = fileFloor(path, limit), bytes = readExactFile(path, limit);
    check(bytes.length === floor.bytes && byteHash(bytes) === floor.sha256 && equal(fileFloor(path, limit), floor)); pins.set(name, { floor, limit }); return bytes;
  };
  const requestBytes = read("request.json", 64 << 10), r = requestSchema.parse(JSON.parse(requestBytes.toString()));
  check(requestBytes.equals(jsonLine(r)));
  const enrollment = JSON.parse(read("enrollment.json", 64 << 10).toString());
  check(enrollment.schema === "lfa-report-watch-enrollment.v1" && enrollment.requestSha256 === byteHash(requestBytes));
  const headBytes = read("head.json", 4096), head = JSON.parse(headBytes.toString());
  check(Number.isSafeInteger(head.seq) && head.seq >= 0 && head.seq <= MAX_EVENTS);
  const files = readdirSync(root).filter(n => /^event-\d{5}\.json$/.test(n)).sort(); check(files.length === head.seq);
  const events = files.map((n, i) => { check(n === `event-${String(i + 1).padStart(5, "0")}.json`); const bytes = read(n, MAX_EVENT_BYTES), e = eventSchema.parse(JSON.parse(bytes.toString())); check(bytes.equals(jsonLine(e))); return e; });
  const state = replayWatch(r, events); check(head.sha256 === (events.at(-1)?.sha256 ?? null));
  verifyRetainedResults(root, r, state);
  const index = watchIndex(r, events);
  check(read("index.json", 8 << 20).toString() === JSON.stringify(index) + "\n");
  check(read("watch-report.md", 4 << 20).toString() === watchMarkdown(index));
  for (const [name, pin] of pins) check(equal(fileFloor(join(root, name), pin.limit), pin.floor));
  check(equal(rootIdentity(), identity) && readdirSync(root).filter(n => /^event-\d{5}\.json$/.test(n)).length === files.length);
  return index;
}
