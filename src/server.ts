import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildLend, buildSwap, buildVaultOperate, buildWithdraw, findVault } from "./build.js";
import { DEPLOYMENTS, DEPLOYMENT_KEYS, UserError, deployment, deployments, evm } from "./chains.js";
import { across, dexPools, lendingMarkets, liquidityTokens, round, smartLending, tokenMatches, tvl, vaults, type LendingMarket, type Vault } from "./data.js";
import { UpstreamError } from "./http.js";
import { evmPosition, positionsOf } from "./positions.js";

export const VERSION = "2.1.0";

const CHAINS = DEPLOYMENT_KEYS.join(", ");
const chainOpt = z.string().optional().describe(`Deployment to read: ${CHAINS}. Chain ids and names like "bsc" or "jupiter" work too. Leave out for all of them.`);
const chainReq = z.string().describe(`Deployment: ${CHAINS} (or an EVM chain id).`);
const limitOpt = z.number().int().min(1).max(200).optional().describe("Max rows to return (default 25).");

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(data, null, 1) }] });

/** Expected problems come back as readable tool errors, not protocol failures. */
async function run(fn: () => Promise<unknown>): Promise<Result> {
  try {
    return ok(await fn());
  } catch (e) {
    const known = e instanceof UserError || e instanceof UpstreamError;
    return { isError: true, content: [{ type: "text", text: known ? (e as Error).message : `Unexpected error: ${(e as Error).message}` }] };
  }
}

const READ = { readOnlyHint: true, openWorldHint: true } as const;
const usd = (n: number) => round(n, 0);
const sum = <T>(a: T[], f: (x: T) => number) => a.reduce((s, x) => s + f(x), 0);
const flag = <T>(u: T[]) => (u.length ? { unavailable: u } : {});

const ethena = (x: { solanaMarket?: string }) => (x.solanaMarket === "ethena" ? { solanaMarket: "ethena" } : {});
const lendRow = (m: LendingMarket) => ({
  chain: m.chain,
  ...ethena(m),
  asset: m.asset.symbol,
  apr: m.apr.total,
  ...(m.apr.rewards > 0 ? { baseApr: m.apr.base, rewardsApr: m.apr.rewards } : {}),
  suppliedUsd: usd(m.supplied.usd),
  withdrawableNowUsd: usd(m.withdrawableNow.usd),
  market: m.market,
});

const rewardNote = (v: Vault) => (v.rewards.length ? { rewards: v.rewards.map((r) => `${r.side} +${r.apr}% in ${r.token}${r.source ? ` (${r.source})` : ""}`) } : {});
const vaultRow = (v: Vault) => ({
  chain: v.chain,
  ...ethena(v),
  id: v.id,
  pair: v.pair,
  ...(v.kind !== "normal" ? { kind: v.kind } : {}),
  supplyApr: v.supplyApr,
  borrowApr: v.borrowApr,
  ...rewardNote(v),
  maxLtv: v.maxLtv,
  liquidationThreshold: v.liquidationThreshold,
  collateralUsd: usd(v.totalCollateralUsd),
  debtUsd: usd(v.totalDebtUsd),
  borrowableNowUsd: usd(v.borrowableNowUsd),
  address: v.address,
});

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "fluid", version: VERSION },
    {
      instructions: [
        "Live data and transaction building for Fluid, a unified liquidity layer built by the Instadapp team.",
        `Deployments: ${DEPLOYMENTS.map((d) => d.key + (d.note ? ` (${d.note.toLowerCase()})` : "")).join(", ")}.`,
        "All rates are annual percentages. Amounts are in whole tokens, never base units.",
        "Start with fluid_best_rates or fluid_lending_markets / fluid_vaults to find a market, fluid_positions for a wallet.",
        "For TVL use fluid_overview: TVL is everything supplied, and borrowed is a part of it, never added on top.",
        "Solana has two markets, main and Ethena; rows from the Ethena market say so, and its vaults are best referenced by address.",
        "fluid_build_* tools return unsigned transactions for the user's own wallet. Nothing is signed or sent by this server.",
      ].join(" "),
    },
  );

  /* ------------------------------ discovery ------------------------------ */

  server.registerTool(
    "fluid_deployments",
    { title: "Fluid deployments", description: "List every chain Fluid is live on, with what each one offers (lending markets, vaults, DEX pools) and its size.", inputSchema: {}, annotations: READ },
    () =>
      run(async () => ({
        deployments: await Promise.all(
          DEPLOYMENTS.map(async (d) => {
            const [l, v, p] = await Promise.allSettled([lendingMarkets(d), vaults(d), dexPools(d)]);
            const val = <T>(r: PromiseSettledResult<T[]>) => (r.status === "fulfilled" ? r.value : []);
            return {
              chain: d.key,
              name: d.name,
              ...(d.chainId ? { chainId: d.chainId } : {}),
              ...(d.note ? { note: d.note } : {}),
              app: d.app,
              lendingMarkets: val(l).length,
              vaults: val(v).length,
              dexPools: val(p).length,
              lendableAssets: [...new Set(val(l).map((m) => m.asset.symbol))],
              ...(d.kind === "solana" ? { markets: ["main", "ethena"] } : {}),
              transactions: d.kind === "evm" ? "lend, withdraw, vault, swap" : d.kind === "solana" ? "lend, withdraw, vault" : "read only",
              ...([l, v, p].some((r) => r.status === "rejected") ? { warning: "Some data for this deployment is unavailable right now." } : {}),
            };
          }),
        ),
      })),
  );

  server.registerTool(
    "fluid_overview",
    {
      title: "Fluid TVL by deployment",
      description: "Fluid's TVL from Fluid's own TVL endpoint: everything supplied across all deployments (both Solana markets and Fluid Lite included), with how much of it is borrowed and how much is idle, per deployment. Borrowed is part of TVL, not added to it.",
      inputSchema: { chain: chainOpt },
      annotations: READ,
    },
    ({ chain }) =>
      run(async () => {
        const t = await tvl();
        const only = chain ? deployments(chain).map((d) => d.key) : null;
        const rows = t.byDeployment.filter((r) => !only || only.includes(r.chain)).map((r) => ({ ...r, utilizationPct: r.tvlUsd ? round((r.borrowedUsd / r.tvlUsd) * 100, 1) : 0 }));
        const total = only ? { tvlUsd: sum(rows, (r) => r.tvlUsd), borrowedUsd: sum(rows, (r) => r.borrowedUsd), availableUsd: sum(rows, (r) => r.availableUsd) } : { tvlUsd: t.tvlUsd, borrowedUsd: t.borrowedUsd, availableUsd: t.availableUsd };
        return {
          total: { ...total, utilizationPct: total.tvlUsd ? round((total.borrowedUsd / total.tvlUsd) * 100, 1) : 0 },
          byDeployment: rows,
          definition: "tvlUsd = total supplied (borrowed + available). Trackers that net out borrows, like DefiLlama's default TVL, show availableUsd.",
          source: t.source,
          ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
        };
      }),
  );

  server.registerTool(
    "fluid_liquidity",
    {
      title: "Liquidity Layer by token",
      description: "What the Liquidity Layer holds per token: total supplied and borrowed by every protocol on top of it (lending, vaults, DEX), utilization, and the base supply and borrow rates. This is the level TVL is counted at.",
      inputSchema: { chain: chainOpt, token: z.string().optional().describe('Token symbol or address, e.g. "USDC".'), limit: limitOpt },
      annotations: READ,
    },
    ({ chain, token, limit }) =>
      run(async () => {
        const g = await across(deployments(chain), liquidityTokens);
        const rows = g.items.filter((t) => !token || tokenMatches({ symbol: t.token, address: t.address, decimals: 0, priceUsd: 0 }, token)).sort((a, b) => b.supplied.usd - a.supplied.usd);
        return {
          count: rows.length,
          total: { suppliedUsd: usd(sum(rows, (r) => r.supplied.usd)), borrowedUsd: usd(sum(rows, (r) => r.borrowed.usd)) },
          tokens: rows.slice(0, limit ?? 25).map((t) => ({ chain: t.chain, ...ethena(t), token: t.token, suppliedUsd: usd(t.supplied.usd), borrowedUsd: usd(t.borrowed.usd), utilizationPct: t.utilization, supplyApr: t.supplyApr, borrowApr: t.borrowApr, supplied: t.supplied.amount, borrowed: t.borrowed.amount, address: t.address })),
          ...flag(g.unavailable),
        };
      }),
  );

  /* ------------------------------- lending ------------------------------- */

  server.registerTool(
    "fluid_lending_markets",
    {
      title: "Lending markets",
      description: "Markets where you lend a single asset and earn yield, across all deployments. Returns APR (with rewards split out), total supplied and what can be withdrawn right now.",
      inputSchema: {
        chain: chainOpt,
        asset: z.string().optional().describe('Asset symbol or address, e.g. "USDC". Several: "USDC,USDT".'),
        min_supplied_usd: z.number().optional().describe("Hide markets smaller than this."),
        limit: limitOpt,
      },
      annotations: READ,
    },
    ({ chain, asset, min_supplied_usd, limit }) =>
      run(async () => {
        const g = await across(deployments(chain), lendingMarkets);
        const rows = g.items.filter((m) => (!asset || tokenMatches(m.asset, asset)) && m.supplied.usd >= (min_supplied_usd ?? 0)).sort((a, b) => b.supplied.usd - a.supplied.usd);
        return { count: rows.length, markets: rows.slice(0, limit ?? 25).map(lendRow), ...flag(g.unavailable) };
      }),
  );

  server.registerTool(
    "fluid_smart_lending",
    {
      title: "Smart lending markets",
      description: "Smart lending: lend a pair of assets that also serves as DEX liquidity, earning lending yield plus trading fees. EVM deployments.",
      inputSchema: { chain: chainOpt, token: z.string().optional().describe("Only pairs containing this token."), limit: limitOpt },
      annotations: READ,
    },
    ({ chain, token, limit }) =>
      run(async () => {
        const g = await across(deployments(chain), smartLending);
        const rows = g.items.filter((s) => !token || s.tokens.some((t) => tokenMatches(t, token)));
        return {
          count: rows.length,
          markets: rows.slice(0, limit ?? 25).map((s) => ({ chain: s.chain, pair: s.pair, apr: s.apr.total, lendingApr: s.apr.lending, tradingApr: s.apr.trading, suppliedUsd: usd(s.suppliedUsd), supplied: s.supplied, market: s.address, dex: s.dex })),
          ...flag(g.unavailable),
        };
      }),
  );

  /* -------------------------------- vaults ------------------------------- */

  server.registerTool(
    "fluid_vaults",
    {
      title: "Vaults (borrow markets)",
      description: "Vaults where you post collateral and borrow against it. Filter by collateral, debt asset or chain. Returns rates, max LTV, liquidation threshold, size and what can be borrowed right now. Smart vaults use a DEX pair as collateral and/or debt.",
      inputSchema: {
        chain: chainOpt,
        collateral: z.string().optional().describe('Collateral symbol or address, e.g. "wstETH" or "ETH,WBTC".'),
        debt: z.string().optional().describe('Debt symbol or address, e.g. "USDC".'),
        kind: z.enum(["normal", "smart", "all"]).optional().describe("normal = one collateral token, one debt token (default all)."),
        min_collateral_usd: z.number().optional().describe("Hide vaults with less collateral than this (default 10000, set 0 to see all)."),
        sort: z.enum(["size", "borrow_apr", "supply_apr", "max_ltv"]).optional().describe("Default size."),
        limit: limitOpt,
      },
      annotations: READ,
    },
    ({ chain, collateral, debt, kind, min_collateral_usd, sort, limit }) =>
      run(async () => {
        const g = await across(deployments(chain), vaults);
        const rows = g.items.filter(
          (v) =>
            (!collateral || v.collateral.some((t) => tokenMatches(t, collateral))) &&
            (!debt || v.debt.some((t) => tokenMatches(t, debt))) &&
            (!kind || kind === "all" || (kind === "normal") === (v.kind === "normal")) &&
            v.totalCollateralUsd >= (min_collateral_usd ?? 10_000),
        );
        const by = { size: (a: Vault, b: Vault) => b.totalCollateralUsd - a.totalCollateralUsd, borrow_apr: (a: Vault, b: Vault) => a.borrowApr - b.borrowApr, supply_apr: (a: Vault, b: Vault) => b.supplyApr - a.supplyApr, max_ltv: (a: Vault, b: Vault) => b.maxLtv - a.maxLtv };
        rows.sort(by[sort ?? "size"]);
        return { count: rows.length, vaults: rows.slice(0, limit ?? 25).map(vaultRow), ...flag(g.unavailable) };
      }),
  );

  server.registerTool(
    "fluid_vault",
    {
      title: "Vault details",
      description: "Everything about one vault: tokens with prices, rates and rewards, risk parameters, totals, available liquidity, oracle price and the DEX pools behind smart sides.",
      inputSchema: { chain: chainReq, vault: z.string().describe("Vault id or address, from fluid_vaults.") },
      annotations: READ,
    },
    ({ chain, vault }) =>
      run(async () => {
        const d = deployment(chain);
        const { raw: _raw, ...v } = await findVault(d, vault);
        return { ...v, app: d.app };
      }),
  );

  /* --------------------------------- DEX --------------------------------- */

  server.registerTool(
    "fluid_dex_pools",
    {
      title: "DEX pools",
      description: "Fluid DEX pools on EVM deployments and Solana (Jupiter Lend AMM): pair, fee, tradable liquidity, and whether the pool runs on smart collateral, smart debt or both.",
      inputSchema: { chain: chainOpt, token: z.string().optional().describe("Only pools containing this token."), limit: limitOpt },
      annotations: READ,
    },
    ({ chain, token, limit }) =>
      run(async () => {
        const g = await across(deployments(chain).filter((d) => d.kind !== "sui"), dexPools);
        const rows = g.items.filter((p) => !token || tokenMatches(p.token0, token) || tokenMatches(p.token1, token));
        return {
          count: rows.length,
          pools: rows.slice(0, limit ?? 25).map((p) => ({
            chain: p.chain,
            id: p.id,
            pair: p.pair,
            feePct: p.feePct,
            liquidityUsd: usd(p.liquidityUsd),
            smartCollateral: p.smartCollateral,
            smartDebt: p.smartDebt,
            ...(p.apr.trading ? { tradingApr: p.apr.trading } : {}),
            ...(p.swapsPaused ? { swapsPaused: true } : {}),
            address: p.address,
          })),
          ...flag(g.unavailable),
        };
      }),
  );

  /* ----------------------------- cross-market ---------------------------- */

  server.registerTool(
    "fluid_best_rates",
    {
      title: "Best rates for an asset",
      description: "Rank every Fluid deployment for one asset: where lending it pays most, and where borrowing it costs least (optionally against a given collateral).",
      inputSchema: {
        asset: z.string().describe('Asset symbol, e.g. "USDC", "ETH", "USDT".'),
        side: z.enum(["lend", "borrow", "both"]).optional().describe("Default both."),
        collateral: z.string().optional().describe("For borrow: only vaults taking this collateral."),
        min_available_usd: z.number().optional().describe("Ignore markets with less liquidity available than this (default 10000)."),
        limit: limitOpt,
      },
      annotations: READ,
    },
    ({ asset, side, collateral, min_available_usd, limit }) =>
      run(async () => {
        const min = min_available_usd ?? 10_000, n = limit ?? 10, want = side ?? "both";
        const out: Record<string, unknown> = { asset };
        const un: { chain: string; error: string }[] = [];
        if (want !== "borrow") {
          const g = await across(DEPLOYMENTS, lendingMarkets);
          un.push(...g.unavailable);
          out.lend = g.items.filter((m) => tokenMatches(m.asset, asset) && m.supplied.usd >= min).sort((a, b) => b.apr.total - a.apr.total).slice(0, n).map(lendRow);
        }
        if (want !== "lend") {
          const g = await across(DEPLOYMENTS, vaults);
          g.unavailable.forEach((u) => un.some((x) => x.chain === u.chain) || un.push(u));
          const net = (v: Vault) => v.borrowApr - sum(v.rewards.filter((r) => r.side === "borrow"), (r) => r.apr);
          out.borrow = g.items
            .filter((v) => v.debt.some((t) => tokenMatches(t, asset)) && (!collateral || v.collateral.some((t) => tokenMatches(t, collateral))) && v.borrowableNowUsd >= min)
            .sort((a, b) => net(a) - net(b))
            .slice(0, n)
            .map(vaultRow);
        }
        if ((out.lend as unknown[] | undefined)?.length === 0 && (out.borrow as unknown[] | undefined ?? []).length === 0) out.note = `Nothing found for "${asset}". Check the symbol with fluid_asset.`;
        return { ...out, ...flag(un) };
      }),
  );

  server.registerTool(
    "fluid_asset",
    {
      title: "Where an asset is supported",
      description: "Everything Fluid offers for one token across all deployments: lending markets, vaults that take it as collateral, vaults that lend it out, and DEX pools.",
      inputSchema: { asset: z.string().describe('Token symbol or address, e.g. "wstETH".') },
      annotations: READ,
    },
    ({ asset }) =>
      run(async () => {
        const [l, v, p] = await Promise.all([across(DEPLOYMENTS, lendingMarkets), across(DEPLOYMENTS, vaults), across(DEPLOYMENTS, dexPools)]);
        const lend = l.items.filter((m) => tokenMatches(m.asset, asset));
        const asCol = v.items.filter((x) => x.collateral.some((t) => tokenMatches(t, asset)));
        const asDebt = v.items.filter((x) => x.debt.some((t) => tokenMatches(t, asset)));
        const pools = p.items.filter((x) => tokenMatches(x.token0, asset) || tokenMatches(x.token1, asset));
        const found = [
          ...lend.map((m) => [m.chain, m.asset] as const),
          ...asCol.flatMap((x) => x.collateral.map((t) => [x.chain, t] as const)),
          ...asDebt.flatMap((x) => x.debt.map((t) => [x.chain, t] as const)),
          ...pools.flatMap((x) => [[x.chain, x.token0] as const, [x.chain, x.token1] as const]),
        ].filter(([, t]) => tokenMatches(t, asset));
        const chains = [...new Set([...lend, ...asCol, ...asDebt, ...pools].map((x) => x.chain))];
        if (chains.length === 0) throw new UserError(`"${asset}" is not listed on any Fluid deployment. Symbols are case-insensitive; try the token address.`);
        const top = (xs: Vault[]) => xs.sort((a, b) => b.totalCollateralUsd - a.totalCollateralUsd).slice(0, 8).map(vaultRow);
        return {
          asset: found[0]?.[1].symbol ?? asset,
          priceUsd: found[0]?.[1].priceUsd,
          chains,
          addresses: Object.fromEntries(chains.map((c) => [c, found.find(([fc]) => fc === c)?.[1].address])),
          lending: lend.map(lendRow),
          asCollateral: { vaults: asCol.length, top: top(asCol) },
          asDebt: { vaults: asDebt.length, top: top(asDebt) },
          dexPools: pools.slice(0, 8).map((x) => ({ chain: x.chain, pair: x.pair, feePct: x.feePct, liquidityUsd: usd(x.liquidityUsd), address: x.address })),
          ...flag([...l.unavailable, ...v.unavailable].filter((u, i, a) => a.findIndex((x) => x.chain === u.chain) === i)),
        };
      }),
  );

  /* ------------------------------- positions ----------------------------- */

  server.registerTool(
    "fluid_positions",
    {
      title: "Wallet positions",
      description: "All Fluid positions of a wallet: lending, smart lending and vault positions with collateral, debt, LTV, health factor and liquidation price. An EVM address is checked on every EVM deployment, a Solana address on Jupiter Lend, a Sui address on Sui.",
      inputSchema: { address: z.string().describe("Wallet address (EVM, Solana or Sui)."), chain: chainOpt },
      annotations: READ,
    },
    ({ address, chain }) => run(() => positionsOf(address.trim(), chain ? deployments(chain) : undefined)),
  );

  server.registerTool(
    "fluid_position",
    {
      title: "One vault position",
      description: "A single vault position on an EVM deployment by its NFT id: owner, collateral, debt, LTV, health factor and liquidation price.",
      inputSchema: { chain: chainReq, position_id: z.string().regex(/^\d+$/).describe("Position NFT id.") },
      annotations: READ,
    },
    ({ chain, position_id }) =>
      run(async () => {
        const { supplyRaw: _s, borrowRaw: _b, vaultAddress: _v, ...p } = await evmPosition(evm(chain), position_id);
        return p;
      }),
  );

  /* ------------------------------ transactions --------------------------- */

  const from = z.string().describe("Wallet that will sign and send the transaction.");
  const receiver = z.string().optional().describe("Who receives the result. Defaults to `from`.");

  server.registerTool(
    "fluid_build_lend",
    {
      title: "Build: lend",
      description: 'Build the unsigned transaction(s) to lend an asset on Fluid (EVM chains and Solana). Adds a token approval only when needed and simulates the result. Returns transactions to sign; sends nothing.',
      inputSchema: { chain: chainReq, asset: z.string().describe('Asset symbol or address. "ETH" pays with native ETH, "WETH" with the token.'), amount: z.string().describe('Amount in whole tokens, e.g. "1000.5".'), from, receiver },
      annotations: READ,
    },
    (a) => run(() => buildLend(a)),
  );

  server.registerTool(
    "fluid_build_withdraw",
    {
      title: "Build: withdraw from lending",
      description: 'Build the unsigned transaction to withdraw from a Fluid lending market (EVM chains and Solana). Returns a transaction to sign; sends nothing.',
      inputSchema: { chain: chainReq, asset: z.string().describe("Asset symbol or address."), amount: z.string().describe('Amount in whole tokens, or "max" for the full balance (EVM).'), from, receiver },
      annotations: READ,
    },
    (a) => run(() => buildWithdraw(a)),
  );

  server.registerTool(
    "fluid_build_vault_operate",
    {
      title: "Build: open or manage a vault position",
      description: "Build the unsigned transaction(s) to open a vault position or change one: deposit or withdraw collateral, borrow or repay, in one step. Normal vaults on EVM chains and Solana. Refuses anything that would exceed the vault's max LTV. Returns transactions to sign; sends nothing.",
      inputSchema: {
        chain: chainReq,
        vault: z.string().describe("Vault id or address, from fluid_vaults."),
        position_id: z.string().optional().describe("Existing position id from fluid_positions. Leave out to open a new position."),
        deposit: z.string().optional().describe("Collateral to add, in whole tokens."),
        withdraw: z.string().optional().describe('Collateral to take out, in whole tokens, or "max".'),
        borrow: z.string().optional().describe("Debt to take, in whole tokens."),
        repay: z.string().optional().describe('Debt to pay back, in whole tokens, or "max".'),
        from,
        receiver,
      },
      annotations: READ,
    },
    (a) => run(() => buildVaultOperate(a)),
  );

  server.registerTool(
    "fluid_build_swap",
    {
      title: "Build: swap on Fluid DEX",
      description: "Quote and build an unsigned swap on Fluid DEX (EVM chains). Picks the pool with the best output, sets a minimum received from the slippage limit, and simulates. Returns transactions to sign; sends nothing.",
      inputSchema: {
        chain: chainReq,
        token_in: z.string().describe("Token to sell, symbol or address."),
        token_out: z.string().describe("Token to buy, symbol or address."),
        amount_in: z.string().describe("Amount to sell, in whole tokens."),
        slippage_pct: z.number().optional().describe("Max slippage in percent (default 0.1)."),
        from,
        receiver,
      },
      annotations: READ,
    },
    (a) => run(() => buildSwap(a)),
  );

  return server;
}
