import { ExchangeClient, type InfoClient } from "@nktkas/hyperliquid";
import { getWalletAddress } from "@nktkas/hyperliquid/signing";
import { decodeFunctionData, formatUnits, getAddress, isAddressEqual, keccak256, parseAbi, stringToHex, toFunctionSelector, toHex, toRlp, type Address, type Hex, type PublicClient } from "viem";
import type { BridgeAddresses } from "./addresses.ts";

/**
 * HyperCore → EVM chain (Base, Ethereum) through CCTP (https://developers.circle.com/cctp/howtos/withdraw-usdc-from-hypercore-to-evm):
 * the HyperCore action sendToEvmWithData has HyperCore call Circle's CoreDepositWallet on HyperEVM (a system
 * transaction), which burns the USDC toward the destination domain. With empty data the burn carries Circle's
 * forwarding hook (our address and the Hyperliquid nonce) and Circle mints on the destination, charging a fixed
 * fee (1.20 USDC to Ethereum, 0.20 to Base); any other data becomes the hookData and we mint ourselves.
 */

/**
 * Hyperliquid's fee per withdrawal, charged on top of the amount: what a withdrawal is planned to cost (measured on
 * mainnet, 2026-10-15: withdrawing 5 USDC took 6 from the account). Not the most it debits: see HL_WITHDRAW_RESERVE_USD.
 */
export const HL_WITHDRAW_FEE_USD = 1;

/**
 * HyperEVM gas Hyperliquid may add to a withdrawal's fee (mainnet ledger, 2026-10-15: a fee of $1.002189 on the
 * account's first withdrawal, $0.001631 on the next; $1 is not charged on every one).
 */
export const HL_WITHDRAW_GAS_MAX_USD = 0.01;

/** The most a withdrawal debits from perps on top of its amount, what a withdrawal leaves free for it: fee and gas. */
export const HL_WITHDRAW_RESERVE_USD = HL_WITHDRAW_FEE_USD + HL_WITHDRAW_GAS_MAX_USD;

/** The most withdrawing `usd` takes from the perps balance: the amount plus HL_WITHDRAW_RESERVE_USD. */
export const withdrawalDebitUsd = (usd: number) => usd + HL_WITHDRAW_RESERVE_USD;

/** `usd` rounded down to whole cents (a float a hair under a cent counts as it). */
export const floorCents = (usd: number) => Math.floor(usd * 100 + 1e-6) / 100;

/** The largest withdrawal `withdrawable` USDC of perps pays for with its reserve on top, in whole cents (0 if none). */
export const maxWithdrawalUsd = (withdrawable: number) => Math.max(0, floorCents(withdrawable - HL_WITHDRAW_RESERVE_USD));

/**
 * Spot USDC a standard Hyperliquid account moves to perps before withdrawing `usd` (withdrawals leave from perps,
 * which must hold withdrawalDebitUsd): what perps lack, in whole cents rounded up, as far as spot goes. None for a
 * unified account, which withdraws from its one balance.
 */
export function spotToPerpsUsd(usd: number, hl: { abstraction: string; withdrawable: number; spotUsdc: number }): number {
  if (hl.abstraction === "unifiedAccount") return 0;
  const lacking = Math.ceil((withdrawalDebitUsd(usd) - hl.withdrawable) * 100 - 1e-6) / 100;
  return Math.max(0, Math.min(lacking, floorCents(hl.spotUsdc)));
}

/**
 * What a withdrawal costs end to end (HyperCore → the EVM chain): Hyperliquid's fee, debited on top of the amount,
 * plus `mintFeeUsd`, taken out of it (Circle's forwarding fee, 0.20 USDC to Base; or the bridge's fee cap standing in
 * for it).
 */
export const withdrawalCostUsd = (mintFeeUsd: number) => mintFeeUsd + HL_WITHDRAW_FEE_USD;

/** Gas for the destination call, as in Circle's example. */
const WITHDRAW_GAS_LIMIT = 200_000;
/** Non-empty hook data: opts out of Circle's forwarding, so we call receiveMessage on the EVM chain ourselves. */
export const SELF_MINT_HOOK: Hex = stringToHex("lfa-self-mint");

/**
 * Withdrawals move money out of the account, which an API wallet cannot sign: refuse anything but the
 * account's own key before sending.
 */
export async function checkOwnKey(exchange: ExchangeClient, account: Address): Promise<void> {
  const config = exchange.config_;
  if (!("wallet" in config)) throw new Error("HyperCore withdrawals need a single-wallet exchange client");
  const signer = getAddress(await getWalletAddress(config.wallet));
  if (!isAddressEqual(signer, account)) throw new Error(`HyperCore withdrawals must be signed by the account's own key: signer ${signer} is not ${account}`);
}

export interface WithdrawParams {
  /** USDC base units (6 decimals). */
  amount: bigint;
  /** EVM address the USDC is minted to. */
  recipient: Address;
  /** CCTP domain of the destination (0 = Ethereum, 6 = Base; the same on their Sepolia testnets). */
  destinationDomain: number;
  /** "0x" for Circle's forwarded mint, {@link SELF_MINT_HOOK} to mint ourselves. */
  data: Hex;
  /**
   * The action's nonce (ms timestamp), chosen by the caller and journaled before sending, so a restart can look
   * the withdrawal up instead of sending it again.
   */
  nonce: number;
}

/** Send sendToEvmWithData from the perps balance with the caller's nonce. Throws if Hyperliquid rejects it. */
export async function sendWithdrawal(exchange: ExchangeClient, p: WithdrawParams): Promise<void> {
  const client = new ExchangeClient({ ...exchange.config_, nonceManager: () => p.nonce });
  await client.sendToEvmWithData({
    token: "USDC",
    amount: formatUnits(p.amount, 6),
    sourceDex: "", // perps
    destinationRecipient: p.recipient,
    addressEncoding: "hex",
    destinationChainId: p.destinationDomain,
    gasLimit: WITHDRAW_GAS_LIMIT,
    data: p.data,
  });
}

/**
 * Whether Hyperliquid accepted the withdrawal: its ledger then has an entry with the action's nonce (a "send" of
 * the amount to the USDC system address, plus HL_WITHDRAW_FEE_USD).
 */
export async function withdrawalInLedger(info: InfoClient, account: Address, nonce: number): Promise<boolean> {
  const updates = await info.userNonFundingLedgerUpdates({ user: account, startTime: nonce - 60_000 });
  return updates.some((u) => "nonce" in u.delta && u.delta.nonce === nonce);
}

export const coreDepositRouteAbi = parseAbi([
  "function paused() view returns (bool)",
  "function calculateCrossChainWithdrawalFee(bool shouldForward, uint32 destinationChainId) view returns (uint256)",
  "function isDexForwardingDisabled() view returns (bool)",
  "function enabledDestinationDexes(uint32 dex) view returns (bool)",
]);

export const coreDepositWalletAbi = parseAbi([
  // Called by HyperCore (a system transaction) for sendToEvmWithData; burns toward the destination domain.
  "function coreReceiveWithData(address from, bytes32 destinationRecipient, uint32 destinationChainId, uint256 amount, uint64 nonce, bytes data)",
]);
const CORE_RECEIVE_WITH_DATA = toFunctionSelector(coreDepositWalletAbi[0]);

/** A HyperEVM system transaction as eth_getSystemTxsByBlockNumber returns it. */
export interface SystemTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  nonce: Hex;
  gasPrice: Hex;
  gas: Hex;
  value: Hex;
  input: Hex;
  chainId: Hex;
}

/**
 * Hash of a HyperEVM system transaction as Circle's Iris (and HyperEVM indexers) know it: the legacy transaction
 * "signed" with v = chainId × 2 + 36, r = 1, s = the system sender. Hyperliquid's public RPC reports another hash
 * (r = s = 0) and serves no receipts or logs for system transactions, so this is how a withdrawal's burn is
 * matched to its Iris message. The offline tests use a synthetic withdrawal.
 */
export function systemTxHash(tx: SystemTx): Hex {
  const n = (h: Hex): Hex => (BigInt(h) === 0n ? "0x" : toHex(BigInt(h)));
  return keccak256(toRlp([n(tx.nonce), n(tx.gasPrice), n(tx.gas), tx.to ?? "0x", n(tx.value), tx.input, toHex(BigInt(tx.chainId) * 2n + 36n), "0x01", tx.from]));
}

export interface HyperEvmBurn {
  /** The burn's transaction hash as Iris indexes it ({@link systemTxHash}). */
  txHash: Hex;
  blockNumber: bigint;
  amount: bigint;
}

/**
 * Look for a withdrawal's burn on HyperEVM: the system transaction in which HyperCore calls the CoreDepositWallet's
 * coreReceiveWithData for `account` with the withdrawal's Hyperliquid nonce (an exact match), in blocks from
 * `fromBlock` up to the head, at most `maxBlocks` of them (one RPC call per block; the burn usually lands a few
 * blocks after the withdrawal). Returns the burn if found, and the next block to scan otherwise.
 */
export async function findWithdrawalBurn(
  hyperEvm: PublicClient,
  a: BridgeAddresses,
  p: { fromBlock: bigint; account: Address; nonce: number; maxBlocks?: bigint },
): Promise<{ burn: HyperEvmBurn | null; next: bigint }> {
  const head = await hyperEvm.getBlockNumber();
  const last = p.fromBlock + (p.maxBlocks ?? 100n) - 1n;
  const request = hyperEvm.request as unknown as (args: { method: string; params: unknown[] }) => Promise<SystemTx[] | null>;
  let block = p.fromBlock;
  for (; block <= head && block <= last; block++) {
    const txs = (await request({ method: "eth_getSystemTxsByBlockNumber", params: [toHex(block)] })) ?? [];
    for (const tx of txs) {
      if (!tx.to || !isAddressEqual(tx.to, a.hyperEvm.coreDepositWallet) || !tx.input.startsWith(CORE_RECEIVE_WITH_DATA)) continue;
      const [from, , , amount, nonce] = decodeFunctionData({ abi: coreDepositWalletAbi, data: tx.input }).args;
      if (isAddressEqual(from, p.account) && nonce === BigInt(p.nonce)) return { burn: { txHash: systemTxHash(tx), blockNumber: block, amount }, next: block + 1n };
    }
  }
  return { burn: null, next: block };
}
