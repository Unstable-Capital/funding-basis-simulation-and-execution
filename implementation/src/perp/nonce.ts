/**
 * The process's one Hyperliquid nonce allocator. Hyperliquid keeps nonces per signer (every action it signs, orders,
 * margin and leverage moves, class transfers and withdrawals alike) and refuses one it has seen; HL keys settle a
 * re-submitted payload by that refusal ("a used nonce means it applied", engine/types.ts). That reading holds only
 * when no other action of the same signer can take the same nonce, so every signed Hyperliquid action takes its nonce
 * here: the trader's SDK client (as its nonceManager), the real bridge's withdrawal, the testnet float's class
 * transfers, and the engine's journaled margin and leverage payloads.
 */
const last = new Map<string, number>();

/** The next nonce of `signer`: the time in ms (`now`), or one past the last one handed out when that is not earlier. */
export function nextHlNonce(signer: string, now = Date.now()): number {
  const key = signer.toLowerCase();
  const nonce = Math.max(now, (last.get(key) ?? 0) + 1);
  last.set(key, nonce);
  return nonce;
}

/** nextHlNonce as the SDK's ExchangeClient `nonceManager`, which passes the signer's address. */
export const hlNonceManager = (signer: string) => nextHlNonce(signer);
