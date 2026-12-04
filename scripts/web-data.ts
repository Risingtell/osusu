// Copies the public deployment record and evidence into web/data/ for the page, labels the demo wallets, and points
// wrangler.toml at the deployed try-it contract.
//
//   npm run web
import fs from "node:fs";
import path from "node:path";
import { account, loadDeployment, ROOT } from "./lib.js";

const dep = loadDeployment();
const out = path.join(ROOT, "web", "data");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "deployment.json"), JSON.stringify(dep, null, 2) + "\n");
const ev = path.join(ROOT, "deployments", "evidence.json");
if (fs.existsSync(ev)) fs.copyFileSync(ev, path.join(out, "evidence.json"));
const live = path.join(ROOT, "deployments", "live-circle.json");
if (fs.existsSync(live)) fs.copyFileSync(live, path.join(out, "live-circle.json"));

const names: Record<string, string> = {
  [account("member-ada").address]: "Ada (demo wallet)",
  [account("member-bayo").address]: "Bayo (demo wallet)",
  [account("member-chidi").address]: "Chidi (demo wallet)",
  [account("member-dayo").address]: "Dayo (demo wallet)",
};
if (dep.tryIt) names[dep.tryIt.address] = "Osusu try-it helper";
fs.writeFileSync(path.join(out, "names.json"), JSON.stringify(names, null, 2) + "\n");

if (dep.tryIt) {
  const wt = path.join(ROOT, "wrangler.toml");
  const toml = fs.readFileSync(wt, "utf8").replace(/^TRY_CONTRACT = "0x[0-9a-fA-F]{40}"/m, `TRY_CONTRACT = "${dep.tryIt.address}"`);
  fs.writeFileSync(wt, toml);
}
console.log(`Wrote ${out} and pointed wrangler.toml at ${dep.tryIt?.address ?? "(no try-it contract yet)"}`);
