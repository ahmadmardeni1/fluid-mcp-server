/**
 * End-to-end check against live data: starts the server the way a client would (stdio, then HTTP),
 * calls every tool, and compares a few numbers with Fluid's API directly.
 *   npm test
 */
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const WHALE = "0xF977814e90dA44bFA03b6295A0616a897441aceC"; // exchange wallet holding ETH and USDC, only used as a simulation sender
const env = process.env as Record<string, string>;
let passed = 0;
const failures: string[] = [];

function check(name: string, cond: unknown, detail = "") {
  if (cond) passed++;
  else failures.push(`${name}${detail ? `: ${detail}` : ""}`);
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${!cond && detail ? `  (${detail})` : ""}`);
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ error: boolean; data: any; text: string }> {
  const r: any = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { error: !!r.isError, data, text };
}

async function suite(c: Client, label: string) {
  console.log(`\n${label}`);
  const tools = (await c.listTools()).tools;
  check("16 tools listed", tools.length === 16, String(tools.length));
  check("every tool has a description and schema", tools.every((t) => t.description && t.inputSchema));

  const dep = await call(c, "fluid_deployments");
  const keys = dep.data.deployments.map((d: any) => d.chain);
  check("8 deployments", keys.length === 8, keys.join(","));
  check("every deployment has lending markets", dep.data.deployments.every((d: any) => d.lendingMarkets > 0), JSON.stringify(dep.data.deployments.map((d: any) => [d.chain, d.lendingMarkets])));

  const ov = await call(c, "fluid_overview");
  const ref: any = await fetch("https://api.fluid.instadapp.io/tvl").then((r) => r.json());
  const T = ov.data.total;
  check("TVL equals Fluid's own TVL figure", Math.abs(T.tvlUsd / Number(ref.totalTvlUsd) - 1) < 0.01 && Math.abs(T.borrowedUsd / Number(ref.totalBorrowUsd) - 1) < 0.01, `${T.tvlUsd} vs ${ref.totalTvlUsd}`);
  check("TVL = borrowed + available, borrowed not added on top", Math.abs(T.tvlUsd - T.borrowedUsd - T.availableUsd) < 5 && T.borrowedUsd < T.tvlUsd, JSON.stringify(T));
  check("deployment rows sum to the total", Math.abs(ov.data.byDeployment.reduce((s: number, r: any) => s + r.tvlUsd, 0) / T.tvlUsd - 1) < 0.001);
  const solRow = ov.data.byDeployment.find((r: any) => r.chain === "solana"), ethRow = ov.data.byDeployment.find((r: any) => r.chain === "ethereum");
  check("TVL includes the Solana Ethena market and Fluid Lite", solRow.markets.some((m: any) => m.market === "ethena" && m.tvlUsd > 0) && ethRow.liteUsd > 0, JSON.stringify([solRow.markets, ethRow.liteUsd]));
  const liq = await call(c, "fluid_liquidity", { limit: 200 });
  const liqSum = liq.data.total.suppliedUsd, noLite = T.tvlUsd - (ethRow.liteUsd ?? 0);
  check("Liquidity Layer tokens add up to TVL without Lite", Math.abs(liqSum / noLite - 1) < 0.02, `${liqSum} vs ${noLite}`);
  const eth2 = await call(c, "fluid_vaults", { chain: "solana", collateral: "USDe" });
  check("Solana Ethena vaults listed and labelled", eth2.data.vaults.length > 0 && eth2.data.vaults.every((v: any) => v.solanaMarket === "ethena"));
  const clash = await call(c, "fluid_vault", { chain: "solana", vault: "5" });
  check("a vault id that exists in both Solana markets asks for the address", clash.error && /address/.test(clash.text), clash.text.slice(0, 120));
  const solPools = await call(c, "fluid_dex_pools", { chain: "solana" });
  check("Solana DEX pools listed", solPools.data.count > 0 && solPools.data.pools[0].liquidityUsd > 1000 && solPools.data.pools[0].liquidityUsd < 1e9, JSON.stringify(solPools.data.pools[0]));
  const ePy = await call(c, "fluid_build_lend", { chain: "solana", asset: "PYUSD", amount: "1", from: "C699VSgiCEuw8gcRTPveBrctaAa5CgZiKjAxLgyXutUW" });
  check("solana Ethena market: lend builds", !ePy.error && /Ethena/.test(ePy.data.summary) && ePy.data.transaction.length > 200, ePy.text.slice(0, 160));

  const lend = await call(c, "fluid_lending_markets", { asset: "USDC" });
  const eth = lend.data.markets.find((m: any) => m.chain === "ethereum");
  const direct: any = await fetch("https://api.fluid.instadapp.io/v2/lending/1/tokens").then((r) => r.json());
  const fusdc = direct.data.find((t: any) => t.symbol === "fUSDC");
  check("USDC lending on several chains", new Set(lend.data.markets.map((m: any) => m.chain)).size >= 5);
  check("Ethereum USDC rate matches Fluid's API", Math.abs(eth.apr - Number(fusdc.totalRate) / 100) < 0.05, `${eth.apr} vs ${Number(fusdc.totalRate) / 100}`);
  check("Ethereum USDC size matches Fluid's API", Math.abs(eth.suppliedUsd / ((Number(fusdc.totalAssets) / 1e6) * Number(fusdc.asset.price)) - 1) < 0.01);

  const vs = await call(c, "fluid_vaults", { collateral: "ETH", debt: "USDC", kind: "normal", chain: "ethereum" });
  const v0 = vs.data.vaults[0];
  check("ETH / USDC vault found", v0?.pair === "ETH / USDC" && v0.maxLtv > 50 && v0.liquidationThreshold > v0.maxLtv, JSON.stringify(v0));
  const smart = await call(c, "fluid_vaults", { kind: "smart", limit: 3 });
  check("smart vaults listed", smart.data.vaults.length > 0 && smart.data.vaults.every((v: any) => v.kind?.startsWith("smart")));
  for (const chain of ["solana", "sui", "bnb", "plasma"]) {
    const r = await call(c, "fluid_vaults", { chain, limit: 1, min_collateral_usd: 0 });
    const v = r.data.vaults[0];
    check(`${chain} vaults readable, sane risk numbers`, v && v.maxLtv > 20 && v.maxLtv < 100 && v.liquidationThreshold >= v.maxLtv, JSON.stringify(v));
  }

  const detail = await call(c, "fluid_vault", { chain: "ethereum", vault: String(v0.id) });
  const usdPrice = detail.data.collateral[0].priceUsd / detail.data.debt[0].priceUsd;
  check("vault oracle price agrees with USD prices", Math.abs(detail.data.oraclePrice / usdPrice - 1) < 0.03, `${detail.data.oraclePrice} vs ${usdPrice}`);
  for (const chain of ["solana", "sui"]) {
    const d = (await call(c, "fluid_vault", { chain, vault: "1" })).data;
    const p = d.collateral[0].priceUsd / d.debt[0].priceUsd;
    check(`${chain} oracle price scale is right`, Math.abs(d.oraclePrice / p - 1) < 0.03, `${d.oraclePrice} vs ${p}`);
  }

  const pools = await call(c, "fluid_dex_pools", { chain: "ethereum", token: "USDC" });
  check("DEX pools with USDC", pools.data.pools.length > 0 && pools.data.pools[0].liquidityUsd > 0);
  const sl = await call(c, "fluid_smart_lending", {});
  check("smart lending markets", sl.data.count > 0);

  const best = await call(c, "fluid_best_rates", { asset: "USDC" });
  check("best rates: lend sorted high to low", best.data.lend.length > 1 && best.data.lend[0].apr >= best.data.lend[1].apr);
  check("best rates: borrow sorted low to high", best.data.borrow.length > 1 && best.data.borrow[0].borrowApr <= best.data.borrow[1].borrowApr + 5);
  const asset = await call(c, "fluid_asset", { asset: "wsteth" });
  check("asset lookup is case-insensitive", asset.data.asset === "wstETH" && asset.data.chains.includes("ethereum") && asset.data.asCollateral.vaults > 0);

  // a live vault position, picked from the newest NFTs
  const nfts: any[] = [];
  for (let id = 20280; id > 20250 && nfts.length === 0; id--) {
    const n: any = await fetch(`https://api.fluid.instadapp.io/v2/1/nfts/${id}`).then((r) => r.json()).catch(() => null);
    if (n?.vault?.type === "1" && BigInt(n.borrow) > 0n) nfts.push(n);
  }
  const n = nfts[0];
  const pos = await call(c, "fluid_position", { chain: "ethereum", position_id: n.id });
  check("single position has risk numbers", pos.data.owner === n.ownerAddress && pos.data.ltv > 0 && pos.data.healthFactor > 0.9, pos.text.slice(0, 200));
  const all = await call(c, "fluid_positions", { address: n.ownerAddress });
  check("wallet positions include it", all.data.borrowing.some((p: any) => p.positionId === String(n.id)) && all.data.checked.length === 6);
  const sui: any = await fetch("https://api.sui.fluid.io/v1/borrowing/positions?perPage=5").then((r) => r.json());
  const sp = sui.data.find((p: any) => !p.closedAt && BigInt(p.borrow) > 0n);
  if (sp) {
    const r = await call(c, "fluid_positions", { address: sp.owner });
    const mine = r.data.borrowing.find((p: any) => p.positionId === sp.positionObjectId);
    check("Sui position health matches Fluid's API", mine && Math.abs(mine.healthFactor / Number(sp.healthFactor) - 1) < 0.03, `${mine?.healthFactor} vs ${sp.healthFactor}`);
  }

  // builders: simulated from a funded wallet, nothing is signed
  const bl = await call(c, "fluid_build_lend", { chain: "ethereum", asset: "USDC", amount: "100", from: WHALE });
  check("lend: approve + deposit, simulation passes", bl.data.steps.length === 2 && bl.data.steps[1].data.startsWith("0x6e553f65") && bl.data.simulation.status === "success", bl.text.slice(0, 300));
  const bn = await call(c, "fluid_build_lend", { chain: "ethereum", asset: "ETH", amount: "0.05", from: WHALE });
  check("lend native ETH: one payable step", bn.data.steps.length === 1 && bn.data.steps[0].value === "50000000000000000" && bn.data.simulation.status === "success");
  const bo = await call(c, "fluid_build_vault_operate", { chain: "ethereum", vault: String(v0.id), deposit: "0.1", borrow: "50", from: WHALE });
  check("open ETH / USDC position, simulation passes", bo.data.simulation.status === "success" && bo.data.details.ltvAfter > 0 && bo.data.details.ltvAfter < bo.data.details.maxLtv, bo.text.slice(0, 300));
  const tooMuch = await call(c, "fluid_build_vault_operate", { chain: "ethereum", vault: String(v0.id), deposit: "1", borrow: "5000000", from: WHALE });
  check("borrowing past max LTV is refused", tooMuch.error && /maximum/.test(tooMuch.text), tooMuch.text);
  const sw = await call(c, "fluid_build_swap", { chain: "ethereum", token_in: "ETH", token_out: "wstETH", amount_in: "0.05", from: WHALE });
  check("swap ETH to wstETH quoted and simulated", sw.data.simulation.status === "success" && sw.data.details.quote.rate > 0.5 && sw.data.details.quote.rate < 1, sw.text.slice(0, 300));
  const usdc = await call(c, "fluid_build_swap", { chain: "ethereum", token_in: "USDC", token_out: "USDT", amount_in: "100", from: WHALE });
  check("swap USDC to USDT near par", Math.abs(usdc.data.details.quote.rate - 1) < 0.01 && usdc.data.simulation.status === "success", usdc.text.slice(0, 300));
  for (const [chain, a] of [["arbitrum", "USDC"], ["base", "USDC"], ["polygon", "USDT"], ["plasma", "USDT0"], ["bnb", "USDT"]] as const) {
    const r = await call(c, "fluid_build_lend", { chain, asset: a, amount: "1", from: WHALE });
    check(`${chain}: lend builds`, !r.error && r.data.steps.at(-1).data.startsWith("0x6e553f65") && ["success", "failed", "not simulated"].includes(r.data.simulation.status), r.text.slice(0, 200));
  }
  const sol = await call(c, "fluid_build_lend", { chain: "solana", asset: "USDC", amount: "1", from: "C699VSgiCEuw8gcRTPveBrctaAa5CgZiKjAxLgyXutUW" });
  check("solana: lend returns a base64 transaction", !sol.error && sol.data.transaction.length > 200, sol.text.slice(0, 200));

  // refusals read like sentences
  const bad = [
    await call(c, "fluid_lending_markets", { chain: "tron" }),
    await call(c, "fluid_positions", { address: "hello" }),
    await call(c, "fluid_build_lend", { chain: "sui", asset: "USDC", amount: "1", from: WHALE }),
    await call(c, "fluid_build_lend", { chain: "ethereum", asset: "DOGE", amount: "1", from: WHALE }),
    await call(c, "fluid_build_lend", { chain: "ethereum", asset: "USDC", amount: "-5", from: WHALE }),
    await call(c, "fluid_build_vault_operate", { chain: "ethereum", vault: "44", deposit: "1", from: WHALE }),
  ];
  check("bad input returns clear errors", bad.every((b) => b.error && b.text.length > 20 && !b.text.startsWith("Unexpected")), bad.map((b) => b.text.slice(0, 60)).join(" | "));
}

// --dist tests the build, --cmd "<command>" tests any install (e.g. --cmd "npx -y fluid-mcp-server")
const custom = process.argv.indexOf("--cmd");
const cmd = custom > 0 ? process.argv[custom + 1]!.split(" ") : process.argv.includes("--dist") ? ["node", "dist/index.js"] : ["npx", "tsx", "src/index.ts"];

const stdio = new Client({ name: "smoke", version: "1" });
await stdio.connect(new StdioClientTransport({ command: cmd[0]!, args: cmd.slice(1), env, stderr: "ignore" }));
await suite(stdio, `stdio (${cmd.join(" ")})`);
await stdio.close();

const port = 39000 + Math.floor(Math.random() * 900);
const child = spawn(cmd[0]!, [...cmd.slice(1), "--http", String(port)], { env, stdio: "ignore" });
try {
  for (let i = 0; i < 60; i++) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false)) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  console.log("\nhttp");
  const http = new Client({ name: "smoke-http", version: "1" });
  await http.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  check("http: tools listed", (await http.listTools()).tools.length === 16);
  const r = await call(http, "fluid_best_rates", { asset: "ETH", side: "lend" });
  check("http: tool call works", !r.error && r.data.lend.length > 0);
  await http.close();
  check("http: GET is refused cleanly", (await fetch(`http://127.0.0.1:${port}/mcp`)).status === 405);
  check("http: junk body is refused cleanly", (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", body: "{nope" })).status === 400);
} finally {
  child.kill();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((f) => ` - ${f}`).join("\n"));
  process.exit(1);
}
