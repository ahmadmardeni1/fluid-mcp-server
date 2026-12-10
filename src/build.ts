/**
 * Transaction builders. They return unsigned transactions for the user's own wallet to sign.
 * Nothing here holds a key, signs, or broadcasts.
 */
import { createPublicClient, encodeFunctionData, erc20Abi, formatUnits, http, parseAbi, parseUnits, toFunctionSelector, type Address, type Hex, type PublicClient } from "viem";
import { UserError, deployment, evm, isEvmAddress, isSolanaAddress, type Deployment } from "./chains.js";
import { JUP_API, dexPools, jupHeaders, lendingMarkets, round, tokenMatches, vaults, type LendingMarket, type Token, type Vault } from "./data.js";
import { postJson } from "./http.js";
import { evmPosition } from "./positions.js";

const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const isNative = (a: string) => a.toLowerCase() === NATIVE;
const INT256_MIN = -(2n ** 255n);
const MIN_I128 = "-170141183460469231731687303715884105728";
/** same address on every EVM deployment */
const DEX_RESERVES_RESOLVER: Address = "0x05Bd8269A20C472b148246De20E6852091BF16Ff";

const fTokenAbi = parseAbi([
  "function deposit(uint256 assets, address receiver) returns (uint256)",
  "function depositNative(address receiver) payable returns (uint256)",
  "function withdraw(uint256 assets, address receiver, address owner) returns (uint256)",
  "function withdrawNative(uint256 assets, address receiver, address owner) returns (uint256)",
  "function redeem(uint256 shares, address receiver, address owner) returns (uint256)",
  "function redeemNative(uint256 shares, address receiver, address owner) returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function maxWithdraw(address) view returns (uint256)",
]);
const vaultAbi = parseAbi(["function operate(uint256 nftId, int256 newCol, int256 newDebt, address to) payable returns (uint256, int256, int256)"]);
const dexAbi = parseAbi(["function swapIn(bool swap0to1, uint256 amountIn, uint256 amountOutMin, address to) payable returns (uint256)"]);
const resolverAbi = parseAbi(["function estimateSwapIn(address dex, bool swap0to1, uint256 amountIn, uint256 amountOutMin) payable returns (uint256)"]);

export interface Step {
  step: number;
  description: string;
  chainId: number;
  to: Address;
  data: Hex;
  /** wei, decimal string */
  value: string;
}

export interface Built {
  chain: string;
  summary: string;
  from: string;
  steps: Step[];
  simulation: { status: "success" | "failed" | "not simulated"; detail?: string };
  details?: Record<string, unknown>;
  notes: string[];
}

/** Fluid's custom errors all carry one numeric id: turn the raw revert into something readable. */
const FLUID_ERRORS = Object.fromEntries(
  (["SafeTransfer", "Vault", "Liquidity", "Lending", "Dex", "Oracle", "LiquidityCalcs"] as const).map((n) => [toFunctionSelector(`Fluid${n}Error(uint256)`), n]),
);
function revertReason(data: unknown, fallback: string): string {
  if (typeof data === "string" && data.length >= 74) {
    const kind = FLUID_ERRORS[data.slice(0, 10) as Hex];
    if (kind === "SafeTransfer") return "the token transfer from the wallet failed (not enough balance or allowance, or the token blocks this wallet)";
    if (kind) return `Fluid ${kind} error ${BigInt("0x" + data.slice(10, 74))}`;
  }
  return fallback.split("\n")[0]!;
}

const clients = new Map<string, PublicClient>();
function client(d: Deployment): PublicClient {
  let c = clients.get(d.key);
  if (!c) clients.set(d.key, (c = createPublicClient({ transport: http(d.rpc, { timeout: 12_000, retryCount: 1 }) })));
  return c;
}

function addr(a: string, field: string): Address {
  if (!isEvmAddress(a)) throw new UserError(`${field} must be an EVM address (0x + 40 hex characters).`);
  return a as Address;
}

function parse(value: string, t: Token, field: string): bigint {
  let raw: bigint;
  try {
    raw = parseUnits(value.replace(/,/g, "").trim(), t.decimals);
  } catch {
    throw new UserError(`${field} must be a plain number like "1000.5" (in ${t.symbol}, not base units).`);
  }
  if (raw <= 0n) throw new UserError(`${field} must be greater than zero.`);
  return raw;
}

const fmt = (raw: bigint, t: Token) => `${formatUnits(raw, t.decimals)} ${t.symbol}`;

/** Reads that only improve the answer: if the RPC is down the build still works. */
async function soft<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch {
    return undefined;
  }
}

class Tx {
  steps: Step[] = [];
  notes: string[] = [];
  constructor(private d: Deployment & { chainId: number }, private from: Address) {}
  add(description: string, to: Address, data: Hex, value = 0n) {
    this.steps.push({ step: this.steps.length + 1, description, chainId: this.d.chainId, to, data, value: value.toString() });
  }
  /** Adds an approval unless the allowance already covers it. */
  async approve(token: Token, spender: Address, amount: bigint, what: string) {
    if (isNative(token.address)) return;
    const allowance = await soft(() => client(this.d).readContract({ address: token.address as Address, abi: erc20Abi, functionName: "allowance", args: [this.from, spender] }));
    if (allowance !== undefined && allowance >= amount) return;
    if (allowance === undefined) this.notes.push(`Could not read the ${token.symbol} allowance, so an approval is included. Skip step 1 if it is already approved.`);
    this.add(`Approve ${fmt(amount, token)} for ${what}`, token.address as Address, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }));
  }
  async balanceNote(token: Token, needed: bigint) {
    const c = client(this.d);
    const bal = await soft(() => (isNative(token.address) ? c.getBalance({ address: this.from }) : c.readContract({ address: token.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [this.from] })));
    if (bal !== undefined && bal < needed) this.notes.push(`Wallet holds ${fmt(bal, token)}, less than the ${fmt(needed, token)} this needs. It will fail until funded.`);
  }
  async simulate(): Promise<Built["simulation"]> {
    const calls = this.steps.map((s) => ({ to: s.to, data: s.data, value: BigInt(s.value) }));
    try {
      const { results } = await client(this.d).simulateCalls({ account: this.from, calls });
      const bad = results.findIndex((r) => r.status !== "success");
      if (bad < 0) return { status: "success", detail: `All ${calls.length} step(s) pass against the current chain state.` };
      const r = results[bad]!;
      const err = r.error as { shortMessage?: string; message?: string } | undefined;
      return { status: "failed", detail: `Step ${bad + 1} would revert: ${revertReason(r.data, err?.shortMessage ?? err?.message ?? "unknown reason")}` };
    } catch {
      if (calls.length === 1) {
        try {
          await client(this.d).call({ account: this.from, ...calls[0]! });
          return { status: "success", detail: "Passes against the current chain state." };
        } catch (e) {
          const x = e as { shortMessage?: string; message: string; walk?: (f: (c: unknown) => boolean) => { data?: unknown } | null };
          const data = x.walk?.((c) => typeof (c as { data?: unknown }).data === "string")?.data;
          return { status: "failed", detail: `Would revert: ${revertReason(data, x.shortMessage ?? x.message)}` };
        }
      }
      return { status: "not simulated", detail: "This chain's public RPC cannot simulate a sequence of calls. Set RPC_URL_<chainId> to a provider that supports eth_simulateV1." };
    }
  }
  async done(summary: string, details?: Record<string, unknown>): Promise<Built> {
    return {
      chain: this.d.key,
      summary,
      from: this.from,
      steps: this.steps,
      simulation: await this.simulate(),
      ...(details ? { details } : {}),
      notes: [...this.notes, "Unsigned. Send the steps in order from the `from` wallet, and check each one in the wallet before signing."],
    };
  }
}

async function lendingMarket(d: Deployment, asset: string): Promise<LendingMarket> {
  const all = await lendingMarkets(d);
  // by market address, else by asset; where Solana lists an asset in both markets the main one wins
  const hits = all.filter((x) => tokenMatches(x.asset, asset));
  const m = all.find((x) => x.market.toLowerCase() === asset.toLowerCase()) ?? hits.find((x) => (x.solanaMarket ?? "main") === "main") ?? hits[0];
  if (!m) throw new UserError(`No lending market for "${asset}" on ${d.name}. Available: ${all.map((x) => x.asset.symbol).join(", ")}.`);
  return m;
}

/** "ETH" (the chain's coin) pays with the native coin when the market takes it; "WETH" uses the token. */
const wantsNative = (m: LendingMarket, asset: string) => {
  const q = asset.trim().toLowerCase();
  return !!m.acceptsNative && !isEvmAddress(q) && q !== m.asset.symbol.toLowerCase() && q !== (m.asset.aka ?? "").toLowerCase();
};

/* ------------------------------- Solana ------------------------------- */

async function solanaTx(path: string, body: Record<string, unknown>, summary: string, from: string, market: string = "main") {
  if (!isSolanaAddress(from)) throw new UserError("from must be a Solana wallet address.");
  const r = await postJson<{ transaction: string; nftId?: number }>(`${JUP_API}/lend/v1/${path}?market=${market}`, body, jupHeaders);
  return {
    chain: "solana",
    summary,
    from,
    transaction: r.transaction,
    format: "base64 unsigned Solana versioned transaction (built by the Jupiter Lend API)",
    ...(r.nftId !== undefined ? { positionId: String(r.nftId) } : {}),
    notes: ["Unsigned. Deserialize, sign with the `from` wallet and send. It expires with its blockhash, so sign within about a minute."],
  };
}

const noSui = (d: Deployment) => {
  if (d.kind === "sui") throw new UserError("Transactions on Sui are not built here yet. Read tools cover Sui; to transact use the Fluid app.");
};

/* -------------------------------- lend -------------------------------- */

export async function buildLend(a: { chain: string; asset: string; amount: string; from: string; receiver?: string }) {
  const d0 = deployment(a.chain);
  noSui(d0);
  const m = await lendingMarket(d0, a.asset);
  const raw = parse(a.amount, m.asset, "amount");
  if (d0.kind === "solana") return solanaTx("earn/deposit", { asset: m.asset.address, amount: raw.toString(), signer: a.from }, `Lend ${fmt(raw, m.asset)} on Jupiter Lend${m.solanaMarket === "ethena" ? " (Ethena market)" : ""} at ${m.apr.total}% APR`, a.from, m.solanaMarket);

  const d = evm(a.chain);
  const from = addr(a.from, "from"), receiver = a.receiver ? addr(a.receiver, "receiver") : from;
  const tx = new Tx(d, from);
  const native = wantsNative(m, a.asset);
  if (native) {
    await tx.balanceNote({ ...m.asset, address: NATIVE, symbol: a.asset.toUpperCase() }, raw);
    tx.add(`Lend ${formatUnits(raw, m.asset.decimals)} ${a.asset.toUpperCase()} into ${m.symbol}`, m.market as Address, encodeFunctionData({ abi: fTokenAbi, functionName: "depositNative", args: [receiver] }), raw);
  } else {
    await tx.balanceNote(m.asset, raw);
    await tx.approve(m.asset, m.market as Address, raw, m.symbol);
    tx.add(`Lend ${fmt(raw, m.asset)} into ${m.symbol}`, m.market as Address, encodeFunctionData({ abi: fTokenAbi, functionName: "deposit", args: [raw, receiver] }));
  }
  return tx.done(`Lend ${formatUnits(raw, m.asset.decimals)} ${native ? a.asset.toUpperCase() : m.asset.symbol} on ${d.name} at ${m.apr.total}% APR`, { market: m.market, receiptToken: m.symbol, apr: m.apr, receiver });
}

export async function buildWithdraw(a: { chain: string; asset: string; amount: string; from: string; receiver?: string }) {
  const d0 = deployment(a.chain);
  noSui(d0);
  const m = await lendingMarket(d0, a.asset);
  const max = a.amount.trim().toLowerCase() === "max";
  if (d0.kind === "solana") {
    if (max) throw new UserError('On Solana pass the amount to withdraw; read the balance with fluid_positions first.');
    const raw = parse(a.amount, m.asset, "amount");
    return solanaTx("earn/withdraw", { asset: m.asset.address, amount: raw.toString(), signer: a.from }, `Withdraw ${fmt(raw, m.asset)} from Jupiter Lend`, a.from, m.solanaMarket);
  }
  const d = evm(a.chain);
  const from = addr(a.from, "from"), receiver = a.receiver ? addr(a.receiver, "receiver") : from;
  const tx = new Tx(d, from);
  const native = wantsNative(m, a.asset);
  const market = m.market as Address;
  const c = client(d);
  let label: string;
  if (max) {
    const shares = await soft(() => c.readContract({ address: market, abi: fTokenAbi, functionName: "balanceOf", args: [from] }));
    if (shares === undefined) throw new UserError(`Could not read the ${m.symbol} balance from the ${d.name} RPC. Try again, or pass an amount.`);
    if (shares === 0n) throw new UserError(`${from} holds no ${m.symbol} on ${d.name}.`);
    const assets = (await soft(() => c.readContract({ address: market, abi: fTokenAbi, functionName: "convertToAssets", args: [shares] }))) ?? 0n;
    label = `all ${fmt(assets, m.asset)}`;
    tx.add(`Withdraw ${label} from ${m.symbol}`, market, encodeFunctionData({ abi: fTokenAbi, functionName: native ? "redeemNative" : "redeem", args: [shares, receiver, from] }));
  } else {
    const raw = parse(a.amount, m.asset, "amount");
    label = fmt(raw, m.asset);
    const can = await soft(() => c.readContract({ address: market, abi: fTokenAbi, functionName: "maxWithdraw", args: [from] }));
    if (can !== undefined && can < raw) tx.notes.push(`Only ${fmt(can, m.asset)} can be withdrawn by this wallet right now.`);
    tx.add(`Withdraw ${label} from ${m.symbol}`, market, encodeFunctionData({ abi: fTokenAbi, functionName: native ? "withdrawNative" : "withdraw", args: [raw, receiver, from] }));
  }
  return tx.done(`Withdraw ${label} from Fluid lending on ${d.name}`, { market: m.market, receiver, ...(native ? { paidOutAs: a.asset.toUpperCase() } : {}) });
}

/* ------------------------------- vaults ------------------------------- */

export async function findVault(d: Deployment, q: string): Promise<Vault> {
  const all = await vaults(d);
  const s = q.trim().toLowerCase();
  const byAddress = all.find((x) => x.address.toLowerCase() === s);
  if (byAddress) return byAddress;
  const byId = /^\d+$/.test(s) ? all.filter((x) => x.id === Number(s)) : [];
  // Solana's two markets number their vaults separately
  if (byId.length > 1) throw new UserError(`${d.name} has ${byId.length} vaults with id ${s}: ${byId.map((x) => `${x.pair} (${x.solanaMarket} market, ${x.address})`).join("; ")}. Pass the address instead.`);
  if (!byId[0]) throw new UserError(`No vault "${q}" on ${d.name}. Pass a vault id or address from fluid_vaults.`);
  return byId[0];
}

export async function buildVaultOperate(a: { chain: string; vault: string; position_id?: string; deposit?: string; withdraw?: string; borrow?: string; repay?: string; from: string; receiver?: string }) {
  const d0 = deployment(a.chain);
  noSui(d0);
  if (a.deposit && a.withdraw) throw new UserError("Pass deposit or withdraw, not both.");
  if (a.borrow && a.repay) throw new UserError("Pass borrow or repay, not both.");
  if (!a.deposit && !a.withdraw && !a.borrow && !a.repay) throw new UserError("Pass at least one of deposit, withdraw, borrow, repay.");
  const v = await findVault(d0, a.vault);
  if (v.kind !== "normal") throw new UserError(`Vault ${v.id} (${v.pair}) is a ${v.kind} vault. Its positions are DEX shares with slippage limits, which this tool does not build. Use the app: ${d0.app}`);
  const col = v.collateral[0]!, debt = v.debt[0]!;
  const isMax = (s?: string) => s?.trim().toLowerCase() === "max";
  const isNew = !a.position_id || a.position_id === "0";
  if (isNew && (a.withdraw || a.repay)) throw new UserError("withdraw and repay need position_id. List positions with fluid_positions.");
  if (isNew && !a.deposit) throw new UserError("A new position starts with a deposit.");

  const depositRaw = a.deposit ? parse(a.deposit, col, "deposit") : 0n;
  const borrowRaw = a.borrow ? parse(a.borrow, debt, "borrow") : 0n;
  const withdrawRaw = a.withdraw && !isMax(a.withdraw) ? parse(a.withdraw, col, "withdraw") : 0n;
  const repayRaw = a.repay && !isMax(a.repay) ? parse(a.repay, debt, "repay") : 0n;
  const parts = [a.deposit && `deposit ${fmt(depositRaw, col)}`, a.withdraw && `withdraw ${isMax(a.withdraw) ? "all" : formatUnits(withdrawRaw, col.decimals)} ${col.symbol}`, a.borrow && `borrow ${fmt(borrowRaw, debt)}`, a.repay && `repay ${isMax(a.repay) ? "all" : formatUnits(repayRaw, debt.decimals)} ${debt.symbol}`].filter(Boolean).join(", ");
  const summary = `${isNew ? "Open a position" : `Position ${a.position_id}`} in ${v.pair} on ${d0.name}: ${parts}`;

  if (d0.kind === "solana") {
    const colAmount = a.deposit ? depositRaw.toString() : isMax(a.withdraw) ? MIN_I128 : a.withdraw ? (-withdrawRaw).toString() : "0";
    const debtAmount = a.borrow ? borrowRaw.toString() : isMax(a.repay) ? MIN_I128 : a.repay ? (-repayRaw).toString() : "0";
    return solanaTx("borrow/operate", { vaultId: v.id, positionId: isNew ? 0 : Number(a.position_id), signer: a.from, colAmount, debtAmount }, summary, a.from, v.solanaMarket);
  }

  const d = evm(a.chain);
  const from = addr(a.from, "from"), receiver = a.receiver ? addr(a.receiver, "receiver") : from;
  const tx = new Tx(d, from);
  const vaultAddr = v.address as Address;

  // current position, for max repay and the LTV check
  let supplyNow = 0n, debtNow = 0n;
  if (!isNew) {
    const p = await evmPosition(d, a.position_id!);
    if (p.vaultAddress.toLowerCase() !== v.address.toLowerCase()) throw new UserError(`Position ${a.position_id} belongs to vault ${p.vault.id} (${p.vault.pair}), not vault ${v.id}.`);
    if (p.owner.toLowerCase() !== from.toLowerCase() && (a.withdraw || a.borrow)) throw new UserError(`Position ${a.position_id} is owned by ${p.owner}. Only the owner can withdraw or borrow.`);
    supplyNow = BigInt(p.supplyRaw);
    debtNow = BigInt(p.borrowRaw);
  }

  const newCol = a.deposit ? depositRaw : isMax(a.withdraw) ? INT256_MIN : -withdrawRaw;
  const newDebt = a.borrow ? borrowRaw : isMax(a.repay) ? INT256_MIN : -repayRaw;
  let value = 0n;
  if (a.deposit) {
    await tx.balanceNote(col, depositRaw);
    if (isNative(col.address)) value += depositRaw;
    else await tx.approve(col, vaultAddr, depositRaw, `vault ${v.id}`);
  }
  if (a.repay) {
    // interest accrues every block: cover a little more than the debt, the vault only takes what is owed
    const pay = isMax(a.repay) ? debtNow + debtNow / 1000n + 1n : repayRaw;
    await tx.balanceNote(debt, pay);
    if (isNative(debt.address)) value += pay;
    else await tx.approve(debt, vaultAddr, pay, `vault ${v.id}`);
    if (isMax(a.repay)) tx.notes.push(`Repay-all covers ${fmt(pay, debt)} (debt plus 0.1% for interest until it lands). The vault takes only what is owed.`);
  }

  // projected loan-to-value after this action
  const P = BigInt(v.raw.oraclePrice);
  const colAfter = isMax(a.withdraw) ? 0n : supplyNow + (a.deposit ? depositRaw : -withdrawRaw);
  const debtAfter = isMax(a.repay) ? 0n : debtNow + (a.borrow ? borrowRaw : -repayRaw);
  const colInDebt = (colAfter * P) / 10n ** 27n;
  const ltvAfter = debtAfter > 0n && colInDebt > 0n ? Number((debtAfter * 1_000_000n) / colInDebt) / 10_000 : 0;
  if (debtAfter > 0n && (colInDebt === 0n || ltvAfter > v.maxLtv)) throw new UserError(`That leaves the position at ${colInDebt === 0n ? "no collateral" : `${round(ltvAfter, 2)}% LTV`}, above the vault's ${v.maxLtv}% maximum. Borrow less or add collateral.`);
  if (ltvAfter > v.maxLtv - 2 && debtAfter > 0n) tx.notes.push(`Resulting LTV ${round(ltvAfter, 2)}% is within 2 points of the ${v.maxLtv}% maximum. Liquidation starts at ${v.liquidationThreshold}%.`);

  tx.add(summary, vaultAddr, encodeFunctionData({ abi: vaultAbi, functionName: "operate", args: [isNew ? 0n : BigInt(a.position_id!), newCol, newDebt, receiver] }), value);
  return tx.done(summary, {
    vault: { id: v.id, address: v.address, pair: v.pair },
    ltvAfter: round(ltvAfter, 2),
    maxLtv: v.maxLtv,
    liquidationThreshold: v.liquidationThreshold,
    borrowApr: v.borrowApr,
    receiver,
    ...(isNew ? { newPosition: "The position NFT id is in the transaction's logs; fluid_positions shows it afterwards." } : {}),
  });
}

/* -------------------------------- swap -------------------------------- */

export async function buildSwap(a: { chain: string; token_in: string; token_out: string; amount_in: string; slippage_pct?: number; from: string; receiver?: string }) {
  const d = evm(a.chain);
  const from = addr(a.from, "from"), receiver = a.receiver ? addr(a.receiver, "receiver") : from;
  const slippage = a.slippage_pct ?? 0.1;
  if (slippage <= 0 || slippage > 5) throw new UserError("slippage_pct must be between 0 and 5.");
  const pools = (await dexPools(d)).filter((p) => !p.swapsPaused && ((tokenMatches(p.token0, a.token_in) && tokenMatches(p.token1, a.token_out)) || (tokenMatches(p.token1, a.token_in) && tokenMatches(p.token0, a.token_out))));
  if (pools.length === 0) throw new UserError(`No Fluid DEX pool for ${a.token_in} / ${a.token_out} on ${d.name}. See fluid_dex_pools for the pairs that exist.`);
  const c = client(d);
  const quotes = await Promise.all(
    pools.slice(0, 4).map(async (p) => {
      const zeroToOne = tokenMatches(p.token0, a.token_in);
      const tin = zeroToOne ? p.token0 : p.token1, tout = zeroToOne ? p.token1 : p.token0;
      const amountIn = parse(a.amount_in, tin, "amount_in");
      const out = await soft(async () => (await c.simulateContract({ address: DEX_RESERVES_RESOLVER, abi: resolverAbi, functionName: "estimateSwapIn", args: [p.address as Address, zeroToOne, amountIn, 0n] })).result);
      return { p, zeroToOne, tin, tout, amountIn, out: out ?? 0n };
    }),
  );
  const best = quotes.sort((x, y) => (y.out > x.out ? 1 : -1))[0]!;
  if (best.out === 0n) throw new UserError(`Could not get a quote for ${a.amount_in} ${a.token_in} to ${a.token_out} on ${d.name}. The amount may exceed pool liquidity, or the RPC is down.`);
  const minOut = (best.out * BigInt(Math.round((100 - slippage) * 1000))) / 100_000n;
  const tx = new Tx(d, from);
  await tx.balanceNote(best.tin, best.amountIn);
  const native = isNative(best.tin.address);
  if (!native) await tx.approve(best.tin, best.p.address as Address, best.amountIn, `the ${best.p.pair} pool`);
  const summary = `Swap ${fmt(best.amountIn, best.tin)} for about ${fmt(best.out, best.tout)} on Fluid DEX (${d.name})`;
  tx.add(summary, best.p.address as Address, encodeFunctionData({ abi: dexAbi, functionName: "swapIn", args: [best.zeroToOne, best.amountIn, minOut, receiver] }), native ? best.amountIn : 0n);
  const inUsd = Number(formatUnits(best.amountIn, best.tin.decimals)) * best.tin.priceUsd, outUsd = Number(formatUnits(best.out, best.tout.decimals)) * best.tout.priceUsd;
  return tx.done(summary, {
    pool: { id: best.p.id, address: best.p.address, pair: best.p.pair, feePct: best.p.feePct },
    quote: { amountIn: fmt(best.amountIn, best.tin), expectedOut: fmt(best.out, best.tout), minimumOut: fmt(minOut, best.tout), slippagePct: slippage, rate: round(Number(formatUnits(best.out, best.tout.decimals)) / Number(formatUnits(best.amountIn, best.tin.decimals)), 8), valueInUsd: round(inUsd, 2), valueOutUsd: round(outUsd, 2) },
    receiver,
    ...(quotes.length > 1 ? { otherPools: quotes.slice(1).map((q) => ({ pool: q.p.address, expectedOut: fmt(q.out, q.tout) })) } : {}),
  });
}

