/** Internal inherited-IPC entry only; deliberately no Context/config/data-directory imports. */
import { runFiniteSupervisorWorker } from "../soak/finite-supervisor.ts";
try { runFiniteSupervisorWorker(); } catch { process.exitCode = 2; }
