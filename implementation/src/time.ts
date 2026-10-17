/** Real time's pause: the default `sleep` of every module that waits (a test hands its simulated clock's instead). */
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
