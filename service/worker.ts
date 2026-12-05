// Osusu's website and its try-it service, as one Cloudflare Worker.
//   GET  /*          the page in web/ (served as static assets)
//   POST /api/try    { "address": "0x…" } -> starts a two-person circle that pays that address first
//   GET  /api/health the try-it float: how many tries it can still pay for
//
// The service holds one key: the operator of OsusuTry, which can only start try-it circles from that contract's own
// float of test USDC. It has no power over the hub or anyone's circle.
import { createPublicClient, createWalletClient, decodeEventLog, getAddress, http, isAddress, parseAbi } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

export interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  OPERATOR_KEY: string; // secret
  TRY_CONTRACT: string;
  USDC: string;
  BASE_RPC?: string;
}

const tryAbi = parseAbi([
  "function start(address visitor) returns (uint256)",
  "function circleOf(address visitor) view returns (uint256)",
  "function AMOUNT() view returns (uint256)",
  "function HUB() view returns (address)",
  "event Started(address indexed visitor, uint256 indexed circleId)",
]);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const hubAbi = parseAbi(["function CIRCLE_FEE() view returns (uint256)"]);

const lastByIp = new Map<string, number>(); // per isolate: a light brake on repeated clicks
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(req);

    const transport = http(env.BASE_RPC ?? "https://base-sepolia-rpc.publicnode.com");
    const client = createPublicClient({ chain: baseSepolia, transport });
    const contract = getAddress(env.TRY_CONTRACT);

    if (url.pathname === "/api/health" && req.method === "GET") {
      const [usdc, amount, eth, hub] = await Promise.all([
        client.readContract({ address: getAddress(env.USDC), abi: erc20, functionName: "balanceOf", args: [contract] }),
        client.readContract({ address: contract, abi: tryAbi, functionName: "AMOUNT" }),
        client.getBalance({ address: contract }),
        client.readContract({ address: contract, abi: tryAbi, functionName: "HUB" }),
      ]);
      const fee = await client.readContract({ address: hub, abi: hubAbi, functionName: "CIRCLE_FEE" });
      // A try pays out 4x AMOUNT up front (two deposits and two payments) and round 2's pot, 2x AMOUNT, comes back to
      // the helper about 5 minutes later. So each try costs 2x AMOUNT, and the last one still needs 4x AMOUNT on hand.
      // Each try also pays the hub's CIRCLE_FEE in ETH, which never comes back.
      const byFee = fee > 0n ? eth / fee : BigInt(Number.MAX_SAFE_INTEGER);
      const byUsdc = usdc >= amount * 4n ? (usdc - amount * 2n) / (amount * 2n) : 0n;
      const min = (a: bigint, b: bigint) => (a < b ? a : b);
      return json({ ok: true, contract, triesLeft: Number(min(byUsdc, byFee)), startableNow: Number(min(usdc / (amount * 4n), byFee)) });
    }

    if (url.pathname !== "/api/try" || req.method !== "POST") return json({ error: "not found" }, 404);

    const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
    const now = Date.now();
    if (now - (lastByIp.get(ip) ?? 0) < 20_000) return json({ error: "one try every 20 seconds, please" }, 429);
    lastByIp.set(ip, now);

    let address: `0x${string}`;
    try {
      const body = (await req.json()) as { address?: unknown };
      if (typeof body.address !== "string" || !isAddress(body.address)) throw new Error();
      address = getAddress(body.address);
    } catch {
      return json({ error: "send { \"address\": \"0x…\" } with a Base Sepolia address" }, 400);
    }

    const existing = await client.readContract({ address: contract, abi: tryAbi, functionName: "circleOf", args: [address] });
    if (existing !== 0n) {
      return json({ error: `this address already has a try-it circle (circle ${existing})`, circleId: Number(existing) }, 409);
    }

    const account = privateKeyToAccount(env.OPERATOR_KEY as `0x${string}`, { nonceManager });
    const wallet = createWalletClient({ account, chain: baseSepolia, transport });
    try {
      const fromBlock = await client.getBlockNumber();
      const hash = await wallet.writeContract({ address: contract, abi: tryAbi, functionName: "start", args: [address] });
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 25_000 });
      if (receipt.status !== "success") return json({ error: "the start transaction reverted", tx: hash }, 502);
      let circleId = 0;
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== contract.toLowerCase()) continue;
        try {
          const e = decodeEventLog({ abi: tryAbi, data: log.data, topics: log.topics });
          if (e.eventName === "Started") circleId = Number(e.args.circleId);
        } catch { /* another event */ }
      }
      return json({ circleId, tx: hash, fromBlock: Number(fromBlock) });
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0];
      return json({ error: `could not start a circle: ${msg}` }, 502);
    }
  },
};
