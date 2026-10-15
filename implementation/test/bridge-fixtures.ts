// Offline fixtures are generated for the caller's disposable account. No network clients are created.
import { concatHex, encodeFunctionData, keccak256, padHex, parseAbi,
  stringToHex, toHex, zeroHash, type Address, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import { bridgeAddresses } from "../src/bridge/addresses.ts";
import { systemTxHash, type SystemTx } from "../src/bridge/hypercore.ts";

const word = (n: bigint | number) => toHex(n, { size: 32 });
const id = () => ("0x" + randomBytes(32).toString("hex")) as Hex;
const addrWord = (address: Address) => padHex(address.toLowerCase() as Hex, { size: 32 });
const u32 = (n: number) => toHex(n, { size: 4 });
const u64 = (n: number) => toHex(n, { size: 8 });
const magic = stringToHex("cctp-forward", { size: 24 });

function mockQuote(name: string, actor: Address) {
  const route = bridgeAddresses("mainnet", name.includes("base") ? "base" : "ethereum");
  const across = route.across!;
  const amount = 100_000_000n, output = 99_980_000n;
  const spot = name.includes("spot");
  const forwarder = addrWord(route.hyperEvm.cctpForwarder);
  const message = spot
    ? concatHex([magic, u32(0), u32(24), actor, u32(2 ** 32 - 1)])
    : concatHex(["0x00", addrWord(actor), word(0)]);
  const data = spot
    ? encodeFunctionData({ abi: parseAbi(["function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)"]), functionName: "depositForBurnWithHook",
        args: [amount, route.hyperEvm.domain, forwarder, route.evm.usdc, forwarder, 10_000n, 1000, message] })
    : encodeFunctionData({ abi: parseAbi(["function deposit(bytes32,bytes32,bytes32,bytes32,uint256,uint256,uint256,bytes32,uint32,uint32,uint32,bytes)"]), functionName: "deposit",
        args: [addrWord(actor), addrWord(across.hyperliquidDepositHandler), addrWord(route.evm.usdc), addrWord(route.hyperEvm.usdc),
          amount, output, BigInt(across.hyperEvmChainId), zeroHash, 1_900_000_000, 1_900_006_000, 0, message] });
  return { inputAmount: String(amount), expectedOutputAmount: String(output), minOutputAmount: String(output - 1n), expectedFillTime: 30,
    steps: { bridge: { provider: spot ? "cctp" : "across" } }, swapTx: { chainId: route.evm.chainId,
      to: spot ? route.evm.tokenMessenger : across.spokePool, value: "0", data }, id: id() };
}

function mockWithdrawal(actor: Address) {
  const route = bridgeAddresses("testnet", "ethereum");
  const nonce = 7, amount = 20_000_000n, fee = 1_200_000n, eventNonce = id();
  const input = encodeFunctionData({ abi: parseAbi(["function coreReceiveWithData(address,bytes32,uint32,uint256,uint64,bytes)"]), functionName: "coreReceiveWithData",
    args: [actor, addrWord(actor), route.evm.domain, amount, BigInt(nonce), "0x"] });
  const hook = concatHex([magic, u32(0), u32(28), actor.toLowerCase() as Hex, u64(nonce)]);
  const message = concatHex([u32(1), u32(route.hyperEvm.domain), u32(route.evm.domain), eventNonce,
    addrWord(route.hyperEvm.tokenMessenger), addrWord(route.evm.tokenMessenger), zeroHash, u32(1000), u32(1000),
    u32(1), addrWord(route.hyperEvm.usdc), addrWord(actor), word(amount), addrWord(route.hyperEvm.coreDepositWallet),
    word(fee), word(fee), word(0), hook]).toLowerCase() as Hex;
  const tx: SystemTx = { chainId: toHex(route.hyperEvm.chainId), from: "0x2000000000000000000000000000000000000000", to: route.hyperEvm.coreDepositWallet,
    nonce: "0x1", gasPrice: "0x1", gas: toHex(21_000), value: "0x0", input, hash: keccak256(input) };
  return { hlNonce: nonce, systemTx: tx, iris: { sourceTxHash: systemTxHash(tx), messages: [{ message, eventNonce,
    attestation: ("0x" + "00".repeat(65)) as Hex, cctpVersion: 2, status: "complete", forwardState: "COMPLETE", forwardTxHash: id() }] as const } };
}

export function mockBridgeFixture(name: "hypercore-withdrawal-testnet.json", actor: Address): ReturnType<typeof mockWithdrawal>;
export function mockBridgeFixture(name: string, actor: Address): ReturnType<typeof mockQuote>;
export function mockBridgeFixture(name: string, actor: Address) {
  return name === "hypercore-withdrawal-testnet.json" ? mockWithdrawal(actor) : mockQuote(name, actor);
}
