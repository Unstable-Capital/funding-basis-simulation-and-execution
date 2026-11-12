/** Private historical route verifier. Returned facts grant no current balance, replay or dispatch authority. */
import { decodeAbiParameters, decodeEventLog, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi,
  parseAbi, parseTransaction, slice, toHex, zeroAddress, type Address, type Hex, type TransactionSerialized } from "viem";
import { bridgeAddresses } from "../bridge/addresses.ts";
import { addressToBytes32, bytes32ToAddress, checkBurnCall, checkHyperCoreBurnMessage, checkWithdrawalMessage, decodeMessage,
  FINALITY, messageTransmitterV2Abi, tokenMessengerV2Abi, type CctpMessage } from "../bridge/cctp.ts";
import { coreDepositWalletAbi, SELF_MINT_HOOK, systemTxHash, type SystemTx } from "../bridge/hypercore.ts";
import type { LegacyHistorySnapshot } from "./finite-legacy-history.ts";
import { byteHash } from "./finite-storage-io.ts";
import { RetirementReads } from "./legacy-retirement-io.ts";

const a = bridgeAddresses("mainnet", "base"), SYSTEM = "0x2000000000000000000000000000000000000000", WRITER = "0x3333333333333333333333333333333333333333";
const check = (ok: unknown): void => { if (!ok) throw Error("finite-legacy-retirement: route-unproved"); };
const object = (v: any): Record<string, any> => { check(v && typeof v === "object" && !Array.isArray(v)); return v; };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const hex = (v: any, maximum = 131074): Hex => { check(typeof v === "string" && v.length <= maximum && /^0x(?:[0-9a-f]{2})*$/i.test(v)); return v.toLowerCase(); };
const hash = (v: any): Hex => { const x = hex(v, 66); check(x.length === 66); return x; };
const address = (v: any): Address => { const x = hex(v, 42); check(x.length === 42); return x; };
const quantity = (v: any): bigint => { check(typeof v === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(v)); return BigInt(v); };
const uint = (v: any): bigint => { check(typeof v === "string" && /^(0|[1-9][0-9]{0,77})$/.test(v)); const n = BigInt(v); check(n < 2n ** 256n); return n; };
const walletAbi = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 amount)",
  "event SendAsset(address indexed coreRecipient, uint64 coreAmount, uint32 destinationDex)",
  "event NewCoreAccountFeeApplied(address indexed coreRecipient, uint64 newCoreAccountFee, uint256 evmDepositAmount, uint64 coreSentAmount)"]);
const writerAbi = parseAbi(["event RawAction(address indexed user, bytes data)"]);
const actionTypes = [{ type: "address" }, { type: "address" }, { type: "uint32" }, { type: "uint32" }, { type: "uint64" }, { type: "uint64" }] as const;
export interface RetirementBlock { chainId: 8453 | 999; number: string; hash: Hex; timestampSeconds: string; readId: number; heightReadId?: number }
export interface RetirementCheckpoint extends RetirementBlock { closingReadId: number }
type Bridge = LegacyHistorySnapshot["bridges"][number];
interface Receipt { block: RetirementBlock; receiptReadId: number; value: Record<string, any>; logs: Record<string, any>[] }
export interface RetirementRoute {
  file: string; id: string; rowRange: [number, number]; originalRowsSha256: string;
  direction: "toHyperCore" | "fromHyperCore"; sourceHash: Hex; destinationHash: Hex; messageNonce: Hex;
  amountUnits: string; maxFeeUnits: string; feeExecutedUnits: string;
  source: { block: RetirementBlock; readIds: number[]; signedKeyRefs?: LegacyHistorySnapshot["evmKeys"][number]["refs"]; exactSystemCall?: SystemTx };
  iris: { readId: number; messageSha256: string; attestationSha256: string };
  destination: { block: RetirementBlock; receiptReadId: number; messageReceivedLogIndex: string };
  nonceObservation: { kind: "canonical-block-state.v1"; chainId: 8453; readId: number; requestedBlockHash: Hex; requireCanonical: true; value: 1 } |
    { kind: "latest-state-cross-check.v1"; chainId: 999; readId: number; requestedBlockTag: "latest"; value: 1 };
  depositAction?: { transferLogIndices: [string, string]; rawActionLogIndex: string; sendAssetLogIndex: string;
    recipient: Address; subAccount: Address; sourceDex: 4294967295; destinationDex: 0; token: "0"; amountUnits: string; processingBlock: RetirementBlock };
  historicalStatus: "canonical-message-received-supported-route";
}
export async function retirementHeader(reads: RetirementReads, chainId: 8453 | 999, selector: string, byHash = false) {
  try {
    let heightReadId: number | undefined;
    if (chainId === 999 && selector === "latest" && !byHash) {
      const height = await reads.rpc(999, "eth_blockNumber", []); selector = toHex(quantity(height.value)); heightReadId = height.readId;
    }
    const r = await reads.rpc(chainId, byHash ? "eth_getBlockByHash" : "eth_getBlockByNumber", [selector, false]), h = object(r.value);
    const number = quantity(h.number), timestamp = quantity(h.timestamp), bh = hash(h.hash);
    check(timestamp * 1000n <= BigInt(Date.now()) && timestamp > 0n && Array.isArray(h.transactions) && h.transactions.length <= 100000);
    const transactions: Hex[] = h.transactions.map(hash); check(new Set(transactions).size === transactions.length);
    if (byHash) check(bh === hash(selector)); else if (selector !== "latest") check(number === quantity(selector));
    return { block: { chainId, number: String(number), hash: bh, timestampSeconds: String(timestamp), readId: r.readId, ...(heightReadId !== undefined && { heightReadId }) } as RetirementBlock, transactions };
  } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
}
const equivalent = (a: RetirementBlock, b: RetirementBlock) => a.chainId === b.chainId && a.number === b.number && a.hash === b.hash && a.timestampSeconds === b.timestampSeconds;
async function canonical(reads: RetirementReads, block: RetirementBlock, txHash?: Hex) {
  try {
    const h = await retirementHeader(reads, block.chainId, toHex(BigInt(block.number)));
    check(equivalent(h.block, block) && (!txHash || h.transactions.filter(x => x === txHash).length === 1)); return h.block.readId;
  } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
}
async function receipt(reads: RetirementReads, chainId: 8453 | 999, txHash: Hex): Promise<Receipt> {
  try {
    const r = await reads.rpc(chainId, "eth_getTransactionReceipt", [txHash]), v = object(r.value);
    check(hash(v.transactionHash) === txHash && quantity(v.status) === 1n && Array.isArray(v.logs) && v.logs.length <= 10000);
    const h = await retirementHeader(reads, chainId, hash(v.blockHash), true);
    check(BigInt(h.block.number) === quantity(v.blockNumber) && h.transactions.filter(x => x === txHash).length === 1);
    const index = quantity(v.transactionIndex); check(index < BigInt(h.transactions.length) && h.transactions[Number(index)] === txHash);
    let previous = -1n;
    const logs = v.logs.map((raw: unknown) => { const l = object(raw), li = quantity(l.logIndex);
      check(l.removed === false && hash(l.transactionHash) === txHash && hash(l.blockHash) === h.block.hash && quantity(l.blockNumber) === BigInt(h.block.number) &&
        quantity(l.transactionIndex) === index && li > previous && Array.isArray(l.topics) && l.topics.length <= 4);
      previous = li; return { ...l, address: address(l.address), data: hex(l.data), topics: l.topics.map(hash), logIndex: String(li) }; });
    await canonical(reads, h.block, txHash); return { block: h.block, receiptReadId: r.readId, value: v, logs };
  } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
}
function events(receipt: Receipt, issuer: Address, abi: any, name: string) {
  const topic = encodeEventTopics({ abi, eventName: name })[0];
  return receipt.logs.filter(l => l.address === issuer.toLowerCase() && l.topics[0] === topic).map(l => ({ index: l.logIndex as string,
    args: decodeEventLog({ abi, eventName: name, data: l.data, topics: l.topics as any, strict: true }).args as any }));
}
function one<T>(values: T[]): T { check(values.length === 1); return values[0]!; }
function depositAction(r: Receipt, owner: Address, net: bigint): NonNullable<RetirementRoute["depositAction"]> {
  const wallet = a.hyperEvm.coreDepositWallet.toLowerCase(), forwarder = a.hyperEvm.cctpForwarder.toLowerCase();
  const transfers = events(r, a.hyperEvm.usdc, erc20Abi, "Transfer").filter(e => e.args.to.toLowerCase() === wallet || e.args.from.toLowerCase() === wallet);
  const into = one(transfers); check(into.args.from.toLowerCase() === forwarder && into.args.to.toLowerCase() === wallet && into.args.value === net);
  const system = one(events(r, a.hyperEvm.coreDepositWallet, walletAbi, "Transfer"));
  check(system.args.from.toLowerCase() === wallet && system.args.to.toLowerCase() === SYSTEM && system.args.amount === net);
  check(events(r, a.hyperEvm.coreDepositWallet, walletAbi, "NewCoreAccountFeeApplied").length === 0);
  const sent = one(events(r, a.hyperEvm.coreDepositWallet, walletAbi, "SendAsset"));
  const raw = one(events(r, WRITER, writerAbi, "RawAction").filter(e => e.args.user.toLowerCase() === wallet));
  const data = hex(raw.args.data); check(data.startsWith("0x0100000d") && data.length === 2 + 8 + 6 * 64);
  const fields = decodeAbiParameters(actionTypes, slice(data, 4));
  check(encodeAbiParameters(actionTypes, fields) === slice(data, 4));
  const [destination, subAccount, sourceDex, destinationDex, token, amount] = fields;
  check(destination.toLowerCase() === owner && subAccount === zeroAddress && sourceDex === 4294967295 && destinationDex === 0 && token === 0n && amount === net * 100n &&
    sent.args.coreRecipient.toLowerCase() === owner && sent.args.coreAmount === amount && sent.args.destinationDex === 0);
  check(BigInt(into.index) < BigInt(system.index) && BigInt(system.index) < BigInt(raw.index) && BigInt(raw.index) < BigInt(sent.index));
  return { transferLogIndices: [into.index, system.index], rawActionLogIndex: raw.index, sendAssetLogIndex: sent.index,
    recipient: destination.toLowerCase() as Address, subAccount, sourceDex: 4294967295, destinationDex: 0, token: "0", amountUnits: String(amount), processingBlock: r.block };
}
function fields(bridge: Bridge): Record<string, any> { return Object.assign({}, ...bridge.rows.map(row => row.data)); }
function systemMatches(values: any, block: RetirementBlock, sourceHash: Hex, owner: Address, amount: bigint, expectedNonce: bigint): SystemTx[] {
  check(Array.isArray(values) && values.length <= 2000);
    const matches: SystemTx[] = [];
    for (const raw of values) { const v = object(raw); const tx: SystemTx = { hash: hash(v.hash), from: address(v.from), to: v.to === null ? null : address(v.to),
      nonce: toHex(quantity(v.nonce)), gasPrice: toHex(quantity(v.gasPrice)), gas: toHex(quantity(v.gas)), value: toHex(quantity(v.value)), input: hex(v.input), chainId: toHex(quantity(v.chainId)) };
      if (systemTxHash(tx).toLowerCase() !== sourceHash) continue;
      check(quantity(tx.chainId) === 999n && tx.from === SYSTEM && tx.to === a.hyperEvm.coreDepositWallet.toLowerCase() && quantity(tx.value) === 0n &&
        (v.blockHash === undefined || hash(v.blockHash) === block.hash) && (v.blockNumber === undefined || quantity(v.blockNumber) === BigInt(block.number)));
      const decoded = decodeFunctionData({ abi: coreDepositWalletAbi, data: tx.input }), [account, recipient, domain, units, nonce, data] = decoded.args;
      check(account.toLowerCase() === owner && bytes32ToAddress(recipient).toLowerCase() === owner && domain === 6 && units === amount && nonce === expectedNonce && data === "0x" &&
        encodeFunctionData({ abi: coreDepositWalletAbi, functionName: "coreReceiveWithData", args: decoded.args }) === tx.input);
      matches.push(tx);
    }
  return matches;
}
async function systemSource(reads: RetirementReads, d: Record<string, any>, owner: Address, sourceHash: Hex, amount: bigint) {
  try {
    check(Number.isSafeInteger(d.hlNonce) && d.hlNonce > 0 && d.withdrawMint === "forwarded");
    const from = uint(d.hyperEvmFromBlock), head = await retirementHeader(reads, 999, "latest"), max = from + 99n;
    check(from <= BigInt(head.block.number));
    for (let n = from; n <= max && n <= BigInt(head.block.number); n++) {
      const header = await retirementHeader(reads, 999, toHex(n)), r = await reads.rpc(999, "eth_getSystemTxsByBlockHash", [header.block.hash]);
      const matches = systemMatches(r.value, header.block, sourceHash, owner, amount, BigInt(d.hlNonce));
      if (!matches.length) continue;
      const exactSystemCall = one(matches); const last = await canonical(reads, header.block);
      return { block: header.block, readIds: [head.block.readId, header.block.readId, r.readId, last], exactSystemCall };
    }
    throw Error("finite-legacy-retirement: route-unproved");
  } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
}
async function baseSource(reads: RetirementReads, bridge: Bridge, d: Record<string, any>, history: LegacyHistorySnapshot, owner: Address, sourceHash: Hex, amount: bigint, fee: bigint) {
  try {
    const key = one(history.evmKeys.filter(k => k.hash.toLowerCase() === sourceHash && k.refs.some(r => r.file === bridge.file && r.actionId === bridge.id)));
    const slots = bridge.rows.flatMap(row => [row.data.tx, row.data.txLaneKey]).filter((x: any) => x && x.hash?.toLowerCase() === sourceHash) as { raw: TransactionSerialized }[];
    check(slots.length > 0 && slots.every(x => x.raw === slots[0]!.raw));
    const tx = parseTransaction(slots[0]!.raw);
    check(tx.chainId === 8453 && tx.nonce === key.nonce && tx.to?.toLowerCase() === a.evm.tokenMessenger.toLowerCase() && (tx.value ?? 0n) === 0n && tx.data);
    checkBurnCall(a, { to: tx.to!, data: tx.data!, description: "retained historical burn" }, { recipient: owner, amount, maxFee: fee, speed: "fast" });
    const decoded = decodeFunctionData({ abi: tokenMessengerV2Abi, data: tx.data! });
    check(encodeFunctionData({ abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook", args: decoded.args }) === tx.data);
    const r = await receipt(reads, 8453, sourceHash); check(address(r.value.from) === owner && address(r.value.to) === tx.to!.toLowerCase());
    const e = one(events(r, a.evm.tokenMessenger, tokenMessengerV2Abi, "DepositForBurn")).args;
    check(e.burnToken.toLowerCase() === a.evm.usdc.toLowerCase() && e.amount === amount && e.depositor.toLowerCase() === owner &&
      e.mintRecipient === addressToBytes32(a.hyperEvm.cctpForwarder) && e.destinationDomain === 19 && e.destinationTokenMessenger === addressToBytes32(a.hyperEvm.tokenMessenger) &&
      e.destinationCaller === addressToBytes32(a.hyperEvm.cctpForwarder) && e.maxFee === fee && e.minFinalityThreshold === FINALITY.fast && e.hookData === decoded.args[7]);
    return { block: r.block, readIds: [r.receiptReadId, r.block.readId], signedKeyRefs: key.refs };
  } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
}
function messageChecks(m: CctpMessage, d: Record<string, any>, owner: Address, deposit: boolean, amount: bigint, fee: bigint) {
  check(m.version === 1 && m.body.version === 1 && m.nonce !== `0x${"00".repeat(32)}` && m.body.feeExecuted <= m.body.maxFee && m.body.maxFee < amount &&
    m.minFinalityThreshold === (deposit ? FINALITY.fast : FINALITY.standard) && [FINALITY.fast, FINALITY.standard].includes(m.finalityThresholdExecuted as 1000 | 2000) && m.finalityThresholdExecuted >= m.minFinalityThreshold &&
    bytes32ToAddress(m.sender).toLowerCase() === (deposit ? a.evm.tokenMessenger : a.hyperEvm.tokenMessenger).toLowerCase() &&
    bytes32ToAddress(m.recipient).toLowerCase() === (deposit ? a.hyperEvm.tokenMessenger : a.evm.tokenMessenger).toLowerCase());
  if (deposit) { checkHyperCoreBurnMessage(a, m, { recipient: owner, amount, maxFee: fee }); check(bytes32ToAddress(m.body.messageSender).toLowerCase() === owner); }
  else { checkWithdrawalMessage(a, m, { recipient: owner, amount }); check(m.body.maxFee <= fee && bytes32ToAddress(m.destinationCaller) === zeroAddress && m.body.hookData !== "0x" && m.body.hookData !== SELF_MINT_HOOK); }
  if (d.messageNonce !== undefined) check(hash(d.messageNonce) === m.nonce);
  if (d.feeExecuted !== undefined) check(uint(d.feeExecuted) === m.body.feeExecuted);
  if (d.burnAmount !== undefined) check(uint(d.burnAmount) === amount);
}
/** A slot covers one entire sequential route, including every semantic validation. Phases never overlap. */
async function orderedRoutes<T, R>(reads: RetirementReads, values: readonly T[], work: (v: T) => Promise<R>): Promise<R[]> {
  let next = 0; const results: R[] = new Array(values.length);
  const worker = async () => {
    try {
      for (;;) { reads.current(); const index = next++; if (index >= values.length) return;
        const result = await work(values[index]!); reads.current(); results[index] = result; }
    } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(4, values.length) }, worker));
  reads.current(); check(settled.every(r => r.status === "fulfilled")); return results;
}
export async function collectRetirementRoutes(reads: RetirementReads, history: LegacyHistorySnapshot) {
  try {
    const actionable = history.bridges.filter(b => b.hasActionableMaterial); check(actionable.length <= 64);
    for (const chain of [8453, 999] as const) check(quantity((await reads.rpc(chain, "eth_chainId", [])).value) === BigInt(chain));
    const owner = history.identity.evmAccount, sourceHashes = new Set<string>(), messageIds = new Set<string>();
    const drafts = await orderedRoutes(reads, actionable, async (b): Promise<Omit<RetirementRoute, "nonceObservation">> => {
      try {
      const d = fields(b), deposit = d.direction === "toHyperCore", amount = uint(d.amount), fee = uint(d.fee), sourceHash = hash(d.sourceTx);
      check(amount > 0n && fee < amount && !sourceHashes.has(`${deposit}:${sourceHash}`)); sourceHashes.add(`${deposit}:${sourceHash}`);
      const source = deposit ? await baseSource(reads, b, d, history, owner, sourceHash, amount, fee) : await systemSource(reads, d, owner, sourceHash, amount);
      const iris = await reads.iris(deposit ? 6 : 19, sourceHash); check(Array.isArray(iris.value.messages)); const record = object(one(iris.value.messages));
      const message = hex(record.message), attestation = hex(record.attestation); check(record.status === "complete" && attestation !== "0x");
      const m = decodeMessage(message); messageChecks(m, d, owner, deposit, amount, fee);
      if (record.eventNonce !== undefined && record.eventNonce !== null) check(hash(record.eventNonce) === m.nonce);
      if (d.message !== undefined) check(hex(d.message) === message);
      if (d.attestation !== undefined) check(hex(d.attestation) === attestation);
      const messageId = `${m.destinationDomain}:${m.nonce}`; check(!messageIds.has(messageId)); messageIds.add(messageId);
      const destinationHash = hash(record.forwardTxHash); check(d.destinationTx === undefined || hash(d.destinationTx) === destinationHash);
      const destination = await receipt(reads, deposit ? 999 : 8453, destinationHash);
      check(BigInt(destination.block.timestampSeconds) >= BigInt(source.block.timestampSeconds));
      const received = one(events(destination, deposit ? a.hyperEvm.messageTransmitter : a.evm.messageTransmitter, messageTransmitterV2Abi, "MessageReceived")
        .filter(e => e.args.nonce.toLowerCase() === m.nonce));
      check(received.args.sourceDomain === m.sourceDomain && received.args.sender === m.sender && received.args.finalityThresholdExecuted === m.finalityThresholdExecuted && received.args.messageBody === slice(message, 148));
      const action = deposit ? depositAction(destination, owner, amount - m.body.feeExecuted) : undefined;
      if (action) check(received.args.caller.toLowerCase() === a.hyperEvm.cctpForwarder.toLowerCase() && BigInt(received.index) < BigInt(action.transferLogIndices[0]));
      return { file: b.file, id: b.id, rowRange: [b.rows[0]!.seq, b.rows.at(-1)!.seq], originalRowsSha256: byteHash(JSON.stringify(b.rows)),
        direction: deposit ? "toHyperCore" : "fromHyperCore", sourceHash, destinationHash, messageNonce: m.nonce, amountUnits: String(amount), maxFeeUnits: String(m.body.maxFee), feeExecutedUnits: String(m.body.feeExecuted),
        source, iris: { readId: iris.readId, messageSha256: byteHash(message), attestationSha256: byteHash(attestation) },
        destination: { block: destination.block, receiptReadId: destination.receiptReadId, messageReceivedLogIndex: received.index },
        ...(action && { depositAction: action }),
        historicalStatus: "canonical-message-received-supported-route" };
      } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
    });
    // Select both checkpoints before the final canonical pass. No later head can retroactively authorize that pass.
    const base = (await retirementHeader(reads, 8453, "latest")).block, hyperEvm = (await retirementHeader(reads, 999, "latest")).block;
    const routes = await orderedRoutes(reads, drafts, async (route): Promise<RetirementRoute> => {
      try {
      for (const block of [route.source.block, route.destination.block]) check(BigInt(block.number) <= BigInt((block.chainId === 8453 ? base : hyperEvm).number));
      const cp = route.destination.block.chainId === 8453 ? base : hyperEvm;
      const used = await reads.rpc(cp.chainId, "eth_call", [{ to: cp.chainId === 8453 ? a.evm.messageTransmitter : a.hyperEvm.messageTransmitter,
        data: encodeFunctionData({ abi: messageTransmitterV2Abi, functionName: "usedNonces", args: [route.messageNonce] }) }, cp.chainId === 8453 ? { blockHash: cp.hash, requireCanonical: true } : "latest"]);
      check(hex(used.value, 66) === toHex(1n, { size: 32 }));
      const nonceObservation: RetirementRoute["nonceObservation"] = cp.chainId === 8453 ?
        { kind: "canonical-block-state.v1", chainId: 8453, readId: used.readId, requestedBlockHash: cp.hash, requireCanonical: true, value: 1 } :
        { kind: "latest-state-cross-check.v1", chainId: 999, readId: used.readId, requestedBlockTag: "latest", value: 1 };
      await canonical(reads, route.source.block, route.direction === "toHyperCore" ? route.sourceHash : undefined);
      if (route.source.exactSystemCall) {
        const s = await reads.rpc(999, "eth_getSystemTxsByBlockHash", [route.source.block.hash]);
        const original = route.source.exactSystemCall;
        const nonce = decodeFunctionData({ abi: coreDepositWalletAbi, data: original.input }).args[4];
        const tx = one(systemMatches(s.value, route.source.block, route.sourceHash, owner, BigInt(route.amountUnits), nonce));
        check(same(tx, original));
      }
      await canonical(reads, route.destination.block, route.destinationHash);
      return { ...route, nonceObservation };
      } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
    });
    const baseClose = await canonical(reads, base), hyperClose = await canonical(reads, hyperEvm);
    for (const chain of [8453, 999] as const) check(quantity((await reads.rpc(chain, "eth_chainId", [])).value) === BigInt(chain));
    return { routes, checkpoints: { base: { ...base, closingReadId: baseClose } as RetirementCheckpoint, hyperEvm: { ...hyperEvm, closingReadId: hyperClose } as RetirementCheckpoint },
      inertBridges: history.bridges.filter(b => !b.hasActionableMaterial).map(b => ({ file: b.file, id: b.id, rowRange: [b.rows[0]!.seq, b.rows.at(-1)!.seq], originalRowsSha256: byteHash(JSON.stringify(b.rows)) })) };
  } catch { reads.fail(); throw Error("finite-legacy-retirement: route-unproved"); }
}
