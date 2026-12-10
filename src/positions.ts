/** What a wallet holds on Fluid: lending, smart lending and vault (borrow) positions, with risk numbers. */
import { DEPLOYMENTS, UserError, isEvmAddress, isSolanaAddress, isSuiAddress, type Deployment } from "./chains.js";
import { API, JUP_API, SOLANA_MARKETS, SUI_API, amount, human, jupHeaders, lendingMarkets, pct, round, tok, vaultFromRaw, vaults, type Amount, type SolanaMarket, type Vault } from "./data.js";
import { getJson } from "./http.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const list = (r: any): any[] => (Array.isArray(r) ? r : (r?.data ?? []));
const FRESH = { ttl: 5_000 };

export interface LendingPosition {
  chain: string;
  market: string;
  symbol: string;
  balance: Amount;
  apr: number;
  /** same asset sitting idle in the wallet */
  walletBalance?: Amount;
  solanaMarket?: SolanaMarket;
}

export interface SmartLendingPosition {
  chain: string;
  market: string;
  symbol: string;
  balance: Amount[];
  usd: number;
}

export interface VaultPosition {
  chain: string;
  /** NFT id (EVM, Solana) or position object id (Sui): pass it to the build tools */
  positionId: string;
  vault: { id: number; address: string; pair: string; kind: string; solanaMarket?: SolanaMarket };
  collateral: Amount[];
  debt: Amount[];
  collateralUsd: number;
  debtUsd: number;
  supplyApr: number;
  borrowApr: number;
  /** current loan-to-value, % */
  ltv: number;
  maxLtv: number;
  liquidationThreshold: number;
  /** liquidationThreshold / ltv. Below 1 means liquidatable. null without debt. */
  healthFactor: number | null;
  /** collateral price (in the debt token) where liquidation starts. Normal vaults only. */
  liquidationPrice: number | null;
  liquidationPriceIn?: string;
  currentPrice?: number | null;
  /** how far the collateral price can fall before liquidation, % */
  dropToLiquidation: number | null;
  liquidated?: boolean;
}

function sideAmounts(raw: string, v: Vault, side: "collateral" | "debt"): Amount[] {
  const tokens = side === "collateral" ? v.collateral : v.debt;
  const per = side === "collateral" ? v.raw.supplyPerShare : v.raw.borrowPerShare;
  if (!per) return [amount(raw, tokens[0]!)];
  return tokens.map((t, i) => {
    const a = (Number(raw) / 1e18) * (per[i]! / 10 ** t.decimals);
    return { token: t.symbol, amount: Math.abs(a) >= 1000 ? round(a, 2) : round(a, 6), usd: round(a * t.priceUsd, 2) };
  });
}

export function vaultPosition(d: Deployment, v: Vault, positionId: string, supply: string, borrow: string, liquidated = false): VaultPosition {
  const collateral = sideAmounts(supply, v, "collateral");
  const debt = sideAmounts(borrow, v, "debt");
  const s = Number(supply), b = Number(borrow), p = Number(v.raw.oraclePrice);
  // collateral valued in debt units, each deployment with its own oracle scale
  const colInDebt =
    d.kind === "evm" ? (s * p) / 1e27
    : d.kind === "sui" ? (s * p) / 1e17
    : human(s, v.collateral[0]!.decimals) * (p / 1e15) * 10 ** v.debt[0]!.decimals;
  const ltv = b > 0 && colInDebt > 0 ? (b / colInDebt) * 100 : 0;
  const hf = b > 0 && ltv > 0 ? v.liquidationThreshold / ltv : null;
  const normal = v.kind === "normal" && b > 0 && s > 0;
  const liqPrice = normal ? human(b, v.debt[0]!.decimals) / (human(s, v.collateral[0]!.decimals) * (v.liquidationThreshold / 100)) : null;
  return {
    chain: d.key,
    positionId,
    vault: { id: v.id, address: v.address, pair: v.pair, kind: v.kind, ...(v.solanaMarket && v.solanaMarket !== "main" ? { solanaMarket: v.solanaMarket } : {}) },
    collateral,
    debt,
    collateralUsd: round(collateral.reduce((x, a) => x + a.usd, 0), 2),
    debtUsd: round(debt.reduce((x, a) => x + a.usd, 0), 2),
    supplyApr: v.supplyApr,
    borrowApr: v.borrowApr,
    ltv: round(ltv, 2),
    maxLtv: v.maxLtv,
    liquidationThreshold: v.liquidationThreshold,
    healthFactor: hf === null ? null : round(hf, 3),
    liquidationPrice: liqPrice === null ? null : Number(liqPrice.toPrecision(6)),
    ...(liqPrice === null ? {} : { liquidationPriceIn: `${v.debt[0]!.symbol} per ${v.collateral[0]!.symbol}`, currentPrice: v.oraclePrice }),
    dropToLiquidation: hf === null ? null : round((1 - 1 / hf) * 100, 2),
    ...(liquidated ? { liquidated: true } : {}),
  };
}

function lendingPos(d: Deployment, p: any): LendingPosition | null {
  if (BigInt(p.underlyingAssets ?? "0") === 0n) return null;
  const asset = tok(p.token.asset);
  const wallet = BigInt(p.underlyingBalance ?? "0");
  return {
    chain: d.key,
    market: p.token.address ?? p.token.objectId,
    symbol: p.token.uiSymbol ?? p.token.symbol,
    balance: amount(p.underlyingAssets, asset),
    apr: pct(p.token.totalRate),
    ...(wallet > 0n ? { walletBalance: amount(wallet, asset) } : {}),
  };
}

async function evmPositions(d: Deployment, user: string) {
  const [lend, smart, nfts] = await Promise.all([
    getJson<any>(`${API}/v2/lending/${d.chainId}/users/${user}/positions`, FRESH),
    getJson<any>(`${API}/v2/smart-lending/${d.chainId}/users/${user}/positions`, FRESH).catch(() => []),
    getJson<any>(`${API}/v2/${d.chainId}/users/${user}/nfts`, FRESH),
  ]);
  const lending = list(lend).map((p) => lendingPos(d, p)).filter(Boolean) as LendingPosition[];
  const smartLending = list(smart).flatMap((p): SmartLendingPosition[] => {
    if (BigInt(p.underlyingAssetsToken0 ?? "0") === 0n && BigInt(p.underlyingAssetsToken1 ?? "0") === 0n) return [];
    const balance = [amount(p.underlyingAssetsToken0, tok(p.token.tokens.token0)), amount(p.underlyingAssetsToken1, tok(p.token.tokens.token1))];
    return [{ chain: d.key, market: p.token.address, symbol: p.token.symbol, balance, usd: round(balance[0]!.usd + balance[1]!.usd, 2) }];
  });
  const borrowing = list(nfts)
    .filter((n) => BigInt(n.supply ?? "0") > 0n || BigInt(n.borrow ?? "0") > 0n)
    .map((n) => vaultPosition(d, vaultFromRaw(d, n.vault), String(n.id), n.supply, n.borrow, !!n.isLiquidated));
  return { lending, smartLending, borrowing };
}

async function solanaPositions(d: Deployment, user: string) {
  const lending: LendingPosition[] = [], borrowing: VaultPosition[] = [];
  await Promise.all(
    SOLANA_MARKETS.map(async (market) => {
      const q = `users=${user}&market=${market}`, opts = { ...FRESH, headers: jupHeaders };
      const get = (path: string) => getJson<any>(`${JUP_API}/lend/v1/${path}?${q}`, opts);
      // the main market must answer; a second market being down should not hide it
      const [lend, borrow] = await Promise.all(market === "main" ? [get("earn/positions"), get("borrow/positions")] : [get("earn/positions").catch(() => []), get("borrow/positions").catch(() => [])]);
      const tag = market === "main" ? {} : { solanaMarket: market };
      for (const p of list(lend)) {
        const lp = lendingPos(d, p);
        if (lp) lending.push({ ...lp, ...tag });
      }
      for (const n of list(borrow)) {
        if (BigInt(n.supply ?? "0") === 0n && BigInt(n.borrow ?? "0") === 0n) continue;
        borrowing.push(vaultPosition(d, { ...vaultFromRaw(d, n.vault), solanaMarket: market }, String(n.id), n.supply, n.borrow, !!n.isLiquidated));
      }
    }),
  );
  return { lending, smartLending: [] as SmartLendingPosition[], borrowing };
}

async function suiPositions(d: Deployment, user: string) {
  const [lend, pos, vs, markets] = await Promise.all([
    getJson<any>(`${SUI_API}/v1/lending/users/${user}/positions`, FRESH).catch(() => []),
    getJson<any>(`${SUI_API}/v1/borrowing/positions?owner=${user}&perPage=100`, FRESH),
    vaults(d),
    lendingMarkets(d),
  ]);
  const lending = list(lend).flatMap((p): LendingPosition[] => {
    const lp = lendingPos(d, p);
    if (!lp) return [];
    // Sui incentives live outside totalRate; take the rate from the market list
    const m = markets.find((x) => x.market === lp.market);
    return [{ ...lp, apr: m?.apr.total ?? lp.apr }];
  });
  const borrowing = list(pos).flatMap((p): VaultPosition[] => {
    const v = vs.find((x) => x.address === p.vaultObjectId || x.id === Number(p.vaultId));
    if (!v || p.closedAt || (BigInt(p.supply ?? "0") === 0n && BigInt(p.borrow ?? "0") === 0n)) return [];
    return [vaultPosition(d, v, p.positionObjectId ?? String(p.id), p.supply, p.borrow, !!p.isLiquidated)];
  });
  return { lending, smartLending: [] as SmartLendingPosition[], borrowing };
}

export function addressKind(address: string): "evm" | "sui" | "solana" {
  if (isEvmAddress(address)) return "evm";
  if (isSuiAddress(address)) return "sui";
  if (isSolanaAddress(address)) return "solana";
  throw new UserError(`"${address}" is not an EVM (0x + 40 hex), Sui (0x + 64 hex) or Solana (base58) address.`);
}

/** Every Fluid position of a wallet. The address format decides which deployments are checked. */
export async function positionsOf(address: string, only?: Deployment[]) {
  const kind = addressKind(address);
  const deps = (only ?? DEPLOYMENTS).filter((d) => d.kind === kind);
  if (deps.length === 0) throw new UserError(`That is a ${kind} address, which does not exist on ${only!.map((d) => d.name).join(", ")}.`);
  const settled = await Promise.allSettled(deps.map((d) => (d.kind === "evm" ? evmPositions(d, address) : d.kind === "solana" ? solanaPositions(d, address) : suiPositions(d, address))));
  const lending: LendingPosition[] = [], smartLending: SmartLendingPosition[] = [], borrowing: VaultPosition[] = [];
  const unavailable: { chain: string; error: string }[] = [];
  settled.forEach((r, i) => {
    if (r.status === "rejected") return void unavailable.push({ chain: deps[i]!.key, error: (r.reason as Error).message });
    lending.push(...r.value.lending);
    smartLending.push(...r.value.smartLending);
    borrowing.push(...r.value.borrowing);
  });
  const lent = lending.reduce((s, p) => s + p.balance.usd, 0) + smartLending.reduce((s, p) => s + p.usd, 0);
  const collateral = borrowing.reduce((s, p) => s + p.collateralUsd, 0);
  const debt = borrowing.reduce((s, p) => s + p.debtUsd, 0);
  const risky = borrowing.filter((p) => p.healthFactor !== null).sort((a, b) => a.healthFactor! - b.healthFactor!)[0];
  return {
    address,
    checked: deps.map((d) => d.key),
    totals: { lentUsd: round(lent, 2), collateralUsd: round(collateral, 2), debtUsd: round(debt, 2), netUsd: round(lent + collateral - debt, 2), lowestHealthFactor: risky?.healthFactor ?? null },
    lending,
    smartLending,
    borrowing,
    ...(unavailable.length ? { unavailable } : {}),
  };
}

/** One EVM vault position by NFT id. */
export async function evmPosition(d: Deployment, nftId: string) {
  let n: any;
  try {
    n = await getJson<any>(`${API}/v2/${d.chainId}/nfts/${nftId}`, FRESH);
  } catch {
    throw new UserError(`No Fluid position ${nftId} on ${d.name}.`);
  }
  return { owner: n.ownerAddress as string, vaultAddress: n.vault.address as string, supplyRaw: String(n.supply), borrowRaw: String(n.borrow), ...vaultPosition(d, vaultFromRaw(d, n.vault), String(n.id), n.supply, n.borrow, !!n.isLiquidated) };
}
