/**
 * The journal as a supervised run's supervisor sees it (P8a2): read-only, never holding the writer lock that its
 * children (and `lfa run`) take, and current: every read first reloads the file when it changed since the last one
 * (its size or modification time), so the plan check, the evidence, the spend and the engines' readings (a bridge's
 * transfers in flight are read from the journal at each call) see what the children wrote. A Journal (the type the
 * engine's wiring takes), whose appends throw.
 */
import { statSync } from "node:fs";
import { Journal, type JournalAction } from "../state/journal.ts";

export class JournalView extends Journal {
  private current?: { stamp: string; journal: Journal };

  constructor(path: string) {
    super(path, { readOnly: true });
  }

  /** The journal as the file is now (reloaded only when it changed). */
  private latest(): Journal {
    let stamp: string;
    try {
      const st = statSync(this.path);
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch {
      stamp = "missing";
    }
    if (this.current?.stamp !== stamp) this.current = { stamp, journal: new Journal(this.path, { readOnly: true }) };
    return this.current.journal;
  }

  override action(id: string): JournalAction | undefined {
    return this.latest().action(id);
  }

  override actions(kind?: string): JournalAction[] {
    return this.latest().actions(kind);
  }

  override open(kind?: string): JournalAction[] {
    return this.latest().open(kind);
  }
}
