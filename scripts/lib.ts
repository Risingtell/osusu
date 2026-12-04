// Shared plumbing for the Osusu scripts: chains, wallets, compiled contracts and the deployment record.
import fs from "node:fs";
import path from "node:path";
import {
  createPublicClient, createWalletClient, defineChain, http, parseAbi,
  type Abi, type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

export const ROOT = path.resolve(import.meta.dirname, "..");

export const lasna = defineChain({
  id: 5318007,
  name: "Reactive Lasna",
  nativeCurrency: { name: "Lasna REACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: [process.env.LASNA_RPC ?? "https://lasna-rpc.rnk.dev/"] } },
  blockExplorers: { default: { name: "Reactscan", url: "https://lasna.reactscan.net" } },
});
export const base = baseSepolia;
// publicnode answers log queries over 50,000 blocks; sepolia.base.org stops at 200 (40 seconds of Base Sepolia).
export const BASE_RPC = process.env.BASE_SEPOLIA_RPC ?? "https://base-sepolia-rpc.publicnode.com";

/** Reactive Network's fixed addresses, from dev.reactive.network (checked on chain 4 Dec 2026). */
export const REACTIVE = {
  system: "0x8888888888888888888888888888888888888888" as Address,
  cronSource: "0x0000000000000000000000000000000000fffFfF" as Address,
  baseCallbackProxy: "0x476F44b11F5C942c58f4c8E3d0300E5710743585" as Address,
  baseFaucet: "0x2afaFD298b23b62760711756088F75B7409f5967" as Address,
  sepoliaFaucet: "0x9b9BB25f1A81078C544C829c5EB7822d747Cf434" as Address,
};
/** Ethereum Sepolia's L1StandardBridge for Base Sepolia (its otherBridge is 0x42…10 on chain 84532). */
export const BASE_SEPOLIA_BRIDGE = "0xfd0Bf71F60660E2f608ed56e1659C450eB113120" as Address;
/** Circle's test USDC on Base Sepolia (6 decimals). */
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address;

export const baseClient = createPublicClient({ chain: base, transport: http(BASE_RPC) }) as PublicClient;
export const lasnaClient = createPublicClient({ chain: lasna, transport: http() }) as PublicClient;

export const ROLES = [
  "deployer", "member-ada", "member-bayo", "member-chidi", "member-dayo", "stranger", "operator",
] as const;
export type Role = (typeof ROLES)[number];

/** A role's key from keys/<role>.json (gitignored). Keys are never printed. */
export function account(role: Role): PrivateKeyAccount {
  const f = path.join(ROOT, "keys", `${role}.json`);
  if (!fs.existsSync(f)) throw new Error(`missing ${f}: create the test wallets first`);
  return privateKeyToAccount(JSON.parse(fs.readFileSync(f, "utf8")).privateKey as Hex);
}

export function wallets(role: Role) {
  const acct = account(role);
  return {
    acct,
    base: createWalletClient({ account: acct, chain: base, transport: http(BASE_RPC) }),
    lasna: createWalletClient({ account: acct, chain: lasna, transport: http() }),
  };
}

/** A contract compiled by `forge build`, or, without a build, its committed ABI in abi/ (enough to read and verify). */
export function artifact(name: "OsusuHub" | "OsusuReactive" | "OsusuTry") {
  const f = path.join(ROOT, "out", `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(f)) {
    const abi = JSON.parse(fs.readFileSync(path.join(ROOT, "abi", `${name}.json`), "utf8")) as Abi;
    return { abi, bytecode: "0x" as Hex };
  }
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
}

export const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export type Deployment = {
  deployer: Address;
  reactive: { chainId: number; address: Address; tx: Hex };
  hub: { chainId: number; address: Address; tx: Hex; block?: number; minAmount: string; circleFee: string };
  tryIt?: { address: Address; tx: Hex; operator: Address; amount: string; roundSeconds: number };
  setHubTx: Hex;
  callbackProxy: Address;
  usdc: Address;
  deployedAt: string;
  circles?: Record<string, number>;
};

export const DEPLOYMENT_FILE = path.join(ROOT, "deployments", "lasna-base-sepolia.json");

export function loadDeployment(): Deployment {
  if (!fs.existsSync(DEPLOYMENT_FILE)) throw new Error("not deployed yet: run npm run deploy");
  return JSON.parse(fs.readFileSync(DEPLOYMENT_FILE, "utf8"));
}

export function saveDeployment(d: Deployment) {
  fs.mkdirSync(path.dirname(DEPLOYMENT_FILE), { recursive: true });
  fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(d, null, 2) + "\n");
}

export const links = {
  baseTx: (h: string) => `https://sepolia.basescan.org/tx/${h}`,
  baseAddr: (a: string) => `https://sepolia.basescan.org/address/${a}`,
  lasnaTx: (h: string) => `https://lasna.reactscan.net/tx/${h}`,
  lasnaAddr: (a: string) => `https://lasna.reactscan.net/address/${a}`,
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const fmt = (wei: bigint, decimals = 18, places = 6) => {
  const s = (Number(wei) / 10 ** decimals).toFixed(places);
  return s.replace(/\.?0+$/, "") || "0";
};

/** getLogs over any span, in pieces small enough for public RPCs. */
export async function logsBetween(client: PublicClient, address: Address, fromBlock: bigint, toBlock?: bigint, step = 9_000n) {
  const end = toBlock ?? (await client.getBlockNumber());
  const out = [];
  for (let from = fromBlock; from <= end; from += step + 1n) {
    const to = from + step > end ? end : from + step;
    out.push(...(await client.getLogs({ address, fromBlock: from, toBlock: to })));
  }
  return out;
}
