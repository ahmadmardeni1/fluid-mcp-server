/**
 * Reads Fluid's public data APIs and turns three different response shapes
 * (EVM, Solana / Jupiter Lend, Sui) into one model. All rates are annual, in percent.
 */
import { DEPLOYMENTS, type Deployment } from "./chains.js";
import { getJson } from "./http.js";

const env = process.env;
export const API = env.FLUID_API_URL ?? "https://api.fluid.instadapp.io";
export const SUI_API = env.FLUID_SUI_API_URL ?? "https://api.sui.fluid.io";
export const SOLANA_API = env.FLUID_SOLANA_API_URL ?? "https://api.solana.fluid.io";
/** Solana runs two separate markets, each with its own liquidity layer. */
export const SOLANA_MARKETS = ["main", "ethena"] as const;
export type SolanaMarket = (typeof SOLANA_MARKETS)[number];
export const JUP_API = env.JUPITER_API_URL ?? (env.JUPITER_API_KEY ? "https://api.jup.ag" : "https://lite-api.jup.ag");
export const jupHeaders: Record<string, string> = env.JUPITER_API_KEY ? { "x-api-key": env.JUPITER_API_KEY } : {};

/* ------------------------------- model ------------------------------- */

export interface Token {
  symbol: string;
  /** on-chain symbol when it differs from the display one (WSOL for SOL) */
  aka?: string;
  name?: string;
  address: string;
  decimals: number;
  priceUsd: number;
  /** native yield of the token itself (wstETH, weETH ...), on top of Fluid rates */
  stakingApr?: number;
}

export interface Amount {
  token: string;
  amount: number;
  usd: number;
}

export interface LendingMarket {
  chain: string;
  /** the fToken (EVM), jlToken (Solana) or lending object (Sui) */
  market: string;
  symbol: string;
  asset: Token;
  apr: { base: number; rewards: number; total: number };
  supplied: Amount;
  /** what can leave the market right now */
  withdrawableNow: Amount;
  /** market also takes the chain's native coin directly */
  acceptsNative?: boolean;
  /** Solana only: which market this belongs to */
  solanaMarket?: SolanaMarket;
}

export type VaultKind = "normal" | "smart collateral" | "smart debt" | "smart collateral + smart debt";

export interface Reward {
  side: "supply" | "borrow";
  token: string;
  apr: number;
  source?: string;
  claimUrl?: string;
  endsAt?: string;
}

export interface Vault {
  chain: string;
  id: number;
  address: string;
  kind: VaultKind;
  /** "collateral / debt" */
  pair: string;
  collateral: Token[];
  debt: Token[];
  /** what the collateral earns */
  supplyApr: number;
  /** what the debt costs */
  borrowApr: number;
  rewards: Reward[];
  maxLtv: number;
  liquidationThreshold: number;
  liquidationMaxLimit: number;
  liquidationPenalty: number;
  totalCollateral: Amount[];
  totalDebt: Amount[];
  totalCollateralUsd: number;
  totalDebtUsd: number;
  borrowableNow: Amount[];
  borrowableNowUsd: number;
  withdrawableNowUsd: number;
  minBorrowUsd: number;
  positions: number;
  /** debt per 1 collateral, as the vault's oracle sees it. null for smart vaults (priced per share). */
  oraclePrice: number | null;
  oracle?: string;
  /** DEX pools behind the smart side(s) */
  dex?: { collateral?: string; debt?: string };
  /** Solana only: which market this belongs to. Vault ids repeat across markets, addresses do not. */
  solanaMarket?: SolanaMarket;
  /** untouched upstream numbers needed for position maths */
  raw: { oraclePrice: string; supplyPerShare?: [number, number]; borrowPerShare?: [number, number] };
}

export interface DexPool {
  chain: string;
  id: number;
  address: string;
  pair: string;
  token0: Token;
  token1: Token;
  feePct: number;
  smartCollateral: boolean;
  smartDebt: boolean;
  /** reserves a swap can trade against */
  liquidity: { collateral: Amount[]; debt: Amount[] };
  liquidityUsd: number;
  apr: { trading: number; supply: number; borrow: number };
  swapsPaused: boolean;
  pegged?: boolean;
}

export interface SmartLending {
  chain: string;
  address: string;
  symbol: string;
  pair: string;
  tokens: Token[];
  apr: { lending: number; trading: number; total: number };
  supplied: Amount[];
  suppliedUsd: number;
  dex: string;
}

/* ------------------------------ helpers ------------------------------ */

export const round = (n: number, dp = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** dp) / 10 ** dp : 0);
/** Fluid rates and factors: 100 = 1% */
export const pct = (v: unknown) => round(Number(v ?? 0) / 100, 4);
const num = (n: number) => (Math.abs(n) >= 1000 ? round(n, 2) : round(n, 6));
export const human = (raw: unknown, decimals: number) => Number(raw ?? 0) / 10 ** decimals;
export const amount = (raw: unknown, t: Token): Amount => {
  const a = human(raw, t.decimals);
  return { token: t.symbol, amount: num(a), usd: round(a * t.priceUsd, 2) };
};
const sumUsd = (a: Amount[]) => round(a.reduce((s, x) => s + x.usd, 0), 2);

/* eslint-disable @typescript-eslint/no-explicit-any */
export function tok(t: any): Token {
  const symbol = t.uiSymbol ?? t.symbol;
  return {
    symbol,
    ...(t.symbol && t.symbol !== symbol ? { aka: t.symbol } : {}),
    name: t.name,
    address: t.address,
    decimals: Number(t.decimals),
    priceUsd: Number(Number(t.price ?? 0).toPrecision(8)),
    ...(t.stakingApr ? { stakingApr: pct(t.stakingApr) } : {}),
  };
}

const SAME: Record<string, string[]> = { eth: ["weth"], weth: ["eth"], sol: ["wsol"], wsol: ["sol"], bnb: ["wbnb"], wbnb: ["bnb"], pol: ["wpol", "matic", "wmatic"], xpl: ["wxpl"], sui: ["wsui"] };

/** Symbol, wrapped/native twin, or address. Comma-separated queries match any. */
export function tokenMatches(t: Token, query: string): boolean {
  return query.split(",").some((part) => {
    const q = part.trim().toLowerCase();
    if (!q) return false;
    const names = [t.symbol, t.aka].filter(Boolean).map((s) => s!.toLowerCase());
    return names.includes(q) || t.address.toLowerCase() === q || (SAME[q] ?? []).some((s) => names.includes(s));
  });
}

const list = (r: any): any[] => (Array.isArray(r) ? r : (r?.data ?? []));

/* ------------------------------ lending ------------------------------ */

function lendingFrom(d: Deployment, t: any): LendingMarket {
  const asset = tok(t.asset);
  // Sui lists incentive programs next to the base rate instead of inside totalRate
  const extra = d.kind === "sui" ? (t.rewards ?? []).filter((r: any) => r.type === "supply").reduce((s: number, r: any) => s + pct(r.rate), 0) : 0;
  const total = round(pct(t.totalRate) + extra, 4);
  const base = pct(t.supplyRate);
  const wd = BigInt(t.liquiditySupplyData?.withdrawable ?? "0");
  const ta = BigInt(t.totalAssets ?? "0");
  return {
    chain: d.key,
    market: t.address ?? t.objectId,
    symbol: t.uiSymbol ?? t.symbol,
    asset,
    apr: { base, rewards: round(total - base, 4), total },
    supplied: amount(ta, asset),
    withdrawableNow: amount(wd < ta ? wd : ta, asset),
    ...(t.isNativeUnderlying ? { acceptsNative: true } : {}),
  };
}

/**
 * Solana data for one market. Fluid's own API first; the Jupiter Lend API serves the same
 * lending and vault data and is the fallback.
 */
async function solana(market: SolanaMarket, what: "lending/tokens" | "borrowing/vaults" | "dexes" | "liquidity/tokens"): Promise<any[]> {
  try {
    return list(await getJson(`${SOLANA_API}/v1/${market}/${what}`));
  } catch (e) {
    const jup = what === "lending/tokens" ? "earn/tokens" : what === "borrowing/vaults" ? "borrow/vaults" : null;
    if (!jup) throw e;
    return list(await getJson(`${JUP_API}/lend/v1/${jup}?market=${market}`, { headers: jupHeaders }));
  }
}

/** Both Solana markets, each row tagged with its market. One market failing does not hide the other. */
async function solanaAll<T extends { solanaMarket?: SolanaMarket }>(what: Parameters<typeof solana>[1], map: (raw: any) => T): Promise<T[]> {
  const got = await Promise.allSettled(SOLANA_MARKETS.map((m) => solana(m, what)));
  if (got[0]!.status === "rejected") throw got[0]!.reason;
  return got.flatMap((r, i) => (r.status === "fulfilled" ? r.value.map((x) => ({ ...map(x), solanaMarket: SOLANA_MARKETS[i]! })) : []));
}

export async function lendingMarkets(d: Deployment): Promise<LendingMarket[]> {
  const out =
    d.kind === "evm" ? list(await getJson(`${API}/v2/lending/${d.chainId}/tokens`)).map((t) => lendingFrom(d, t))
    : d.kind === "solana" ? await solanaAll("lending/tokens", (t) => lendingFrom(d, t))
    : list(await getJson(`${SUI_API}/v1/lending/tokens`)).map((t) => lendingFrom(d, t));
  return out.sort((a, b) => b.supplied.usd - a.supplied.usd);
}

/* ------------------------------- vaults ------------------------------ */

const ZERO = "0x0000000000000000000000000000000000000000";
const KINDS: Record<string, VaultKind> = { "1": "normal", "2": "smart collateral", "3": "smart debt", "4": "smart collateral + smart debt" };

function rewardsFrom(r: any[] | undefined): Reward[] {
  return (r ?? []).map((x) => ({
    side: x.type === "borrow" ? "borrow" : "supply",
    token: x.token?.symbol ?? "?",
    apr: pct(x.rate),
    ...(x.metadata?.source ? { source: x.metadata.source } : {}),
    ...(x.metadata?.claimUrl ? { claimUrl: x.metadata.claimUrl } : {}),
    ...(x.endTime ? { endsAt: new Date(Number(x.endTime)).toISOString().slice(0, 10) } : {}),
  }));
}

/** One side of an EVM vault: a single token, or DEX shares that unwrap into two. */
function evmSide(total: string, tokens: Token[], dexData: any, smart: boolean): { amounts: (raw: string) => Amount[]; perShare?: [number, number]; weights: number[] } {
  if (!smart) return { amounts: (raw) => [amount(raw, tokens[0]!)], weights: [1] };
  const per: [number, number] = [Number(dexData.token0PerShare), Number(dexData.token1PerShare)];
  const value = tokens.map((t, i) => (per[i]! / 10 ** t.decimals) * t.priceUsd);
  const all = value[0]! + value[1]! || 1;
  return {
    perShare: per,
    weights: value.map((v) => v / all),
    amounts: (raw) =>
      tokens.map((t, i) => {
        const a = (Number(raw) / 1e18) * (per[i]! / 10 ** t.decimals);
        return { token: t.symbol, amount: num(a), usd: round(a * t.priceUsd, 2) };
      }),
  };
}

function evmVault(d: Deployment, v: any): Vault {
  const smartCol = v.type === "2" || v.type === "4";
  const smartDebt = v.type === "3" || v.type === "4";
  const collateral = [v.supplyToken.token0, smartCol ? v.supplyToken.token1 : null].filter(Boolean).map(tok);
  const debt = [v.borrowToken.token0, smartDebt ? v.borrowToken.token1 : null].filter(Boolean).map(tok);
  const col = evmSide(v.totalSupply, collateral, v.supplyDexData, smartCol);
  const deb = evmSide(v.totalBorrow, debt, v.borrowDexData, smartDebt);
  const blend = (r: any, w: number[]) => pct(r.liquidity.token0) * w[0]! + pct(r.liquidity.token1) * (w[1] ?? 0);
  const supplyApr = smartCol ? blend(v.supplyRate, col.weights) + pct(v.supplyRate.dex?.trading) : pct(v.supplyRate.vault.rate);
  // trading fees earned by smart debt reduce what the debt costs
  const borrowApr = smartDebt ? blend(v.borrowRate, deb.weights) - pct(v.borrowRate.dex?.trading) : pct(v.borrowRate.vault.rate);
  const totalCollateral = col.amounts(v.totalSupply);
  const totalDebt = deb.amounts(v.totalBorrow);
  const borrowableNow = deb.amounts(v.borrowable);
  const c0 = collateral[0]!, d0 = debt[0]!;
  return {
    chain: d.key,
    id: Number(v.id),
    address: v.address,
    kind: KINDS[v.type] ?? "normal",
    pair: `${collateral.map((t) => t.symbol).join("-")} / ${debt.map((t) => t.symbol).join("-")}`,
    collateral,
    debt,
    supplyApr: round(supplyApr, 2),
    borrowApr: round(borrowApr, 2),
    rewards: rewardsFrom(v.rewards),
    maxLtv: pct(v.collateralFactor),
    liquidationThreshold: pct(v.liquidationThreshold),
    liquidationMaxLimit: pct(v.liquidationMaxLimit),
    liquidationPenalty: pct(v.liquidationPenalty),
    totalCollateral,
    totalDebt,
    totalCollateralUsd: sumUsd(totalCollateral),
    totalDebtUsd: sumUsd(totalDebt),
    borrowableNow,
    borrowableNowUsd: sumUsd(borrowableNow),
    withdrawableNowUsd: sumUsd(col.amounts(v.withdrawable)),
    minBorrowUsd: sumUsd(deb.amounts(v.minimumBorrowing)),
    positions: Number(v.totalPositions ?? 0),
    oraclePrice: smartCol || smartDebt ? null : Number(((Number(v.oraclePriceOperate) / 1e27) * 10 ** (c0.decimals - d0.decimals)).toPrecision(8)),
    oracle: v.oracle,
    ...(smartCol || smartDebt
      ? { dex: { ...(smartCol && v.supplyDexData.address !== ZERO ? { collateral: v.supplyDexData.address } : {}), ...(smartDebt && v.borrowDexData.address !== ZERO ? { debt: v.borrowDexData.address } : {}) } }
      : {}),
    raw: { oraclePrice: String(v.oraclePriceOperate), supplyPerShare: col.perShare, borrowPerShare: deb.perShare },
  };
}

/** Solana and Sui vaults: one collateral token, one debt token, factors in 0.1% steps. */
function simpleVault(d: Deployment, v: any): Vault {
  const c = tok(v.supplyToken), b = tok(v.borrowToken);
  const rawPrice = String(d.kind === "sui" ? v.oracle?.operatePrice ?? "0" : v.oraclePriceOperate ?? "0");
  // Jupiter Lend quotes the human price x 1e15; Sui quotes base units x 1e17
  const oraclePrice = d.kind === "sui" ? (Number(rawPrice) / 1e17) * 10 ** (c.decimals - b.decimals) : Number(rawPrice) / 1e15;
  const totalCollateral = [amount(v.totalSupply, c)], totalDebt = [amount(v.totalBorrow, b)], borrowableNow = [amount(v.borrowable, b)];
  return {
    chain: d.key,
    id: Number(v.id),
    address: v.address ?? v.objectId,
    kind: "normal",
    pair: `${c.symbol} / ${b.symbol}`,
    collateral: [c],
    debt: [b],
    supplyApr: pct(v.supplyRate),
    borrowApr: pct(v.borrowRate),
    rewards: rewardsFrom(v.rewards),
    maxLtv: round(Number(v.collateralFactor) / 10, 2),
    liquidationThreshold: round(Number(v.liquidationThreshold) / 10, 2),
    liquidationMaxLimit: round(Number(v.liquidationMaxLimit) / 10, 2),
    liquidationPenalty: round(Number(v.liquidationPenalty) / 100, 2),
    totalCollateral,
    totalDebt,
    totalCollateralUsd: sumUsd(totalCollateral),
    totalDebtUsd: sumUsd(totalDebt),
    borrowableNow,
    borrowableNowUsd: sumUsd(borrowableNow),
    withdrawableNowUsd: amount(v.withdrawable, c).usd,
    minBorrowUsd: amount(v.minimumBorrowing, b).usd,
    positions: Number(v.totalPositions ?? 0),
    oraclePrice: Number(oraclePrice.toPrecision(8)),
    oracle: typeof v.oracle === "string" ? v.oracle : v.oracle?.objectId,
    raw: { oraclePrice: rawPrice },
  };
}

export async function vaults(d: Deployment): Promise<Vault[]> {
  const out =
    d.kind === "evm" ? list(await getJson(`${API}/v2/${d.chainId}/vaults`)).map((v) => evmVault(d, v))
    : d.kind === "solana" ? await solanaAll("borrowing/vaults", (v) => simpleVault(d, v))
    : list(await getJson(`${SUI_API}/v1/borrowing/vaults`)).map((v) => simpleVault(d, v));
  return out.sort((a, b) => b.totalCollateralUsd - a.totalCollateralUsd);
}

export const vaultFromRaw = (d: Deployment, v: any): Vault => (d.kind === "evm" ? evmVault(d, v) : simpleVault(d, v));

/* --------------------------- DEX, smart lending -------------------------- */

export async function dexPools(d: Deployment): Promise<DexPool[]> {
  if (d.kind === "sui") return [];
  const raw = d.kind === "solana" ? await solana("main", "dexes") : list(await getJson(`${API}/v2/${d.chainId}/dexes`));
  // EVM reserves are in token units; the Solana DEX keeps every reserve at 9 decimals
  const res = (r: unknown, t: Token) => amount(r, d.kind === "solana" ? { ...t, decimals: 9 } : t);
  return raw
    .map((p): DexPool => {
      const t0 = tok(p.token0), t1 = tok(p.token1);
      const collateral = p.collateral?.isSmartCollateralEnabled ? [res(p.collateral.token0RealReserves, t0), res(p.collateral.token1RealReserves, t1)] : [];
      const debt = p.debt?.isSmartDebtEnabled ? [res(p.debt.token0RealReserves, t0), res(p.debt.token1RealReserves, t1)] : [];
      return {
        chain: d.key,
        id: Number(p.id),
        address: p.address,
        pair: `${t0.symbol}-${t1.symbol}`,
        token0: t0,
        token1: t1,
        feePct: round(Number(p.configs?.fee ?? 0) / 10_000, 4),
        smartCollateral: !!p.collateral?.isSmartCollateralEnabled,
        smartDebt: !!p.debt?.isSmartDebtEnabled,
        liquidity: { collateral, debt },
        liquidityUsd: round(sumUsd(collateral) + sumUsd(debt), 2),
        apr: { trading: pct(p.apy?.tradingApy), supply: pct(p.apy?.supplyApy), borrow: pct(p.apy?.borrowApy) },
        swapsPaused: !!p.state?.isSwapAndArbitragePaused,
        ...(p.metadata?.pegged !== undefined ? { pegged: !!p.metadata.pegged } : {}),
      };
    })
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd);
}

export async function smartLending(d: Deployment): Promise<SmartLending[]> {
  if (d.kind !== "evm") return [];
  const raw = list(await getJson(`${API}/v2/smart-lending/${d.chainId}/tokens`));
  return raw
    .map((s): SmartLending => {
      const tokens = [tok(s.tokens.token0), tok(s.tokens.token1)];
      const supplied = [amount(s.totalUnderlyingAssetsToken0, tokens[0]!), amount(s.totalUnderlyingAssetsToken1, tokens[1]!)];
      const usd = sumUsd(supplied) || 1;
      const lending = round((pct(s.rate?.liquidity?.token0) * supplied[0]!.usd + pct(s.rate?.liquidity?.token1) * supplied[1]!.usd) / usd, 2);
      const trading = pct(s.rate?.dex?.trading);
      return {
        chain: d.key,
        address: s.address,
        symbol: s.symbol,
        pair: tokens.map((t) => t.symbol).join("-"),
        tokens,
        apr: { lending, trading, total: round(Math.max(lending + trading, pct(s.rate?.lending?.rate)), 2) },
        supplied,
        suppliedUsd: sumUsd(supplied),
        dex: s.dex?.address,
      };
    })
    .sort((a, b) => b.suppliedUsd - a.suppliedUsd);
}

/* --------------------------- liquidity layer, TVL --------------------------- */

export interface LiquidityToken {
  chain: string;
  solanaMarket?: SolanaMarket;
  token: string;
  address: string;
  priceUsd: number;
  supplied: Amount;
  borrowed: Amount;
  /** share of the supply that is lent out, % */
  utilization: number;
  supplyApr: number;
  borrowApr: number;
}

/** What the Liquidity Layer holds per token: everything supplied and borrowed by every protocol on top of it. */
export async function liquidityTokens(d: Deployment): Promise<LiquidityToken[]> {
  const from = (t: any): LiquidityToken => {
    const k = tok(t);
    const supplied = amount(t.totalSupply, k), borrowed = amount(t.totalBorrow, k);
    return { chain: d.key, token: k.symbol, address: k.address, priceUsd: k.priceUsd, supplied, borrowed, utilization: supplied.usd > 0 ? round((borrowed.usd / supplied.usd) * 100, 2) : 0, supplyApr: pct(t.supplyRate), borrowApr: pct(t.borrowRate) };
  };
  const out =
    d.kind === "evm" ? list(await getJson(`${API}/v2/liquidity/${d.chainId}/tokens`)).map(from)
    : d.kind === "solana" ? await solanaAll("liquidity/tokens", from)
    : list(await getJson(`${SUI_API}/v1/liquidity/tokens`)).map(from);
  return out.sort((a, b) => b.supplied.usd - a.supplied.usd);
}

export interface TvlRow {
  chain: string;
  /** everything supplied: lent out or idle */
  tvlUsd: number;
  /** the part of it that is lent out */
  borrowedUsd: number;
  availableUsd: number;
  /** Ethereum: Fluid Lite vaults, included in tvlUsd */
  liteUsd?: number;
  /** Solana: split by market */
  markets?: { market: string; tvlUsd: number; borrowedUsd: number }[];
}

/**
 * Fluid's TVL from Fluid's own TVL endpoint: total supplied to the Liquidity Layer on every
 * deployment, plus Lite. Borrowed is a part of that number, not added on top.
 */
export async function tvl(): Promise<{ tvlUsd: number; borrowedUsd: number; availableUsd: number; byDeployment: TvlRow[]; updatedAt?: string; source: string }> {
  const n = (v: unknown) => Math.round(Number(v ?? 0));
  try {
    const t = await getJson<any>(`${API}/tvl`);
    const evm = t.networks.evm.protocols, lite = new Map<string, any>((evm.lite?.chains ?? []).map((c: any) => [String(c.chainId), c]));
    const rows: TvlRow[] = (evm.fluid?.chains ?? []).map((c: any) => {
      const key = DEPLOYMENTS.find((x) => String(x.chainId) === String(c.chainId))?.key ?? `chain ${c.chainId}`;
      const l = lite.get(String(c.chainId));
      return { chain: key, tvlUsd: n(c.tvlUsd) + n(l?.tvlUsd), borrowedUsd: n(c.borrowUsd) + n(l?.borrowUsd), availableUsd: n(c.availableUsd) + n(l?.availableUsd), ...(l ? { liteUsd: n(l.tvlUsd) } : {}) };
    });
    const sol = t.networks.solana, sui = t.networks.sui;
    if (sol) rows.push({ chain: "solana", tvlUsd: n(sol.totalTvlUsd), borrowedUsd: n(sol.totalBorrowUsd), availableUsd: n(sol.totalAvailableUsd), markets: (sol.markets ?? []).map((m: any) => ({ market: m.market, tvlUsd: n(m.tvlUsd), borrowedUsd: n(m.borrowUsd) })) });
    if (sui) rows.push({ chain: "sui", tvlUsd: n(sui.totalTvlUsd), borrowedUsd: n(sui.totalBorrowUsd), availableUsd: n(sui.totalAvailableUsd) });
    return { tvlUsd: n(t.totalTvlUsd), borrowedUsd: n(t.totalBorrowUsd), availableUsd: n(t.totalAvailableUsd), byDeployment: rows.sort((a, b) => b.tvlUsd - a.tvlUsd), updatedAt: t.updatedAt, source: "Fluid TVL API (api.fluid.instadapp.io/tvl)" };
  } catch {
    // same numbers rebuilt from the Liquidity Layer of each deployment; Lite is not in there
    const g = await across(DEPLOYMENTS, liquidityTokens);
    const rows: TvlRow[] = DEPLOYMENTS.filter((d) => !g.unavailable.some((u) => u.chain === d.key)).map((d) => {
      const mine = g.items.filter((x) => x.chain === d.key);
      const s = mine.reduce((a, x) => a + x.supplied.usd, 0), b = mine.reduce((a, x) => a + x.borrowed.usd, 0);
      return { chain: d.key, tvlUsd: n(s), borrowedUsd: n(b), availableUsd: n(s - b) };
    });
    const s = rows.reduce((a, r) => a + r.tvlUsd, 0), b = rows.reduce((a, r) => a + r.borrowedUsd, 0);
    return { tvlUsd: s, borrowedUsd: b, availableUsd: s - b, byDeployment: rows.sort((a, b2) => b2.tvlUsd - a.tvlUsd), source: `Liquidity Layer totals per deployment. Fluid Lite is not included${g.unavailable.length ? `, and ${g.unavailable.map((u) => u.chain).join(", ")} could not be read` : ""}.` };
  }
}

/* ---------------------- across deployments, fault tolerant ---------------------- */

export interface Gathered<T> {
  items: T[];
  /** deployments that could not be read right now */
  unavailable: { chain: string; error: string }[];
}

export async function across<T>(deps: Deployment[], fn: (d: Deployment) => Promise<T[]>): Promise<Gathered<T>> {
  const settled = await Promise.allSettled(deps.map(fn));
  const items: T[] = [];
  const unavailable: Gathered<T>["unavailable"] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") items.push(...r.value);
    else unavailable.push({ chain: deps[i]!.key, error: (r.reason as Error).message });
  });
  return { items, unavailable };
}

export const ALL = DEPLOYMENTS;
