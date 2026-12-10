/**
 * Every place Fluid is live. EVM deployments share one API (keyed by chain id),
 * Solana runs as Jupiter Lend, Sui has its own API.
 */
export type Kind = "evm" | "solana" | "sui";

export interface Deployment {
  /** stable key used in every tool, e.g. "ethereum" */
  key: string;
  name: string;
  kind: Kind;
  chainId?: number;
  aliases: string[];
  app: string;
  explorer: string;
  /** public RPC, only used by the transaction builders. Override with RPC_URL_<chainId>. */
  rpc?: string;
  note?: string;
}

const env = process.env;

export const DEPLOYMENTS: Deployment[] = [
  { key: "ethereum", name: "Ethereum", kind: "evm", chainId: 1, aliases: ["eth", "mainnet"], app: "https://fluid.io", explorer: "https://etherscan.io", rpc: env.RPC_URL_1 ?? "https://ethereum-rpc.publicnode.com" },
  { key: "arbitrum", name: "Arbitrum", kind: "evm", chainId: 42161, aliases: ["arb", "arbitrum one"], app: "https://fluid.io", explorer: "https://arbiscan.io", rpc: env.RPC_URL_42161 ?? "https://arb1.arbitrum.io/rpc" },
  { key: "base", name: "Base", kind: "evm", chainId: 8453, aliases: [], app: "https://fluid.io", explorer: "https://basescan.org", rpc: env.RPC_URL_8453 ?? "https://mainnet.base.org" },
  { key: "polygon", name: "Polygon", kind: "evm", chainId: 137, aliases: ["matic", "pol"], app: "https://fluid.io", explorer: "https://polygonscan.com", rpc: env.RPC_URL_137 ?? "https://polygon-bor-rpc.publicnode.com" },
  { key: "plasma", name: "Plasma", kind: "evm", chainId: 9745, aliases: ["xpl"], app: "https://fluid.io", explorer: "https://plasmascan.to", rpc: env.RPC_URL_9745 ?? "https://rpc.plasma.to" },
  { key: "bnb", name: "BNB Chain", kind: "evm", chainId: 56, aliases: ["bsc", "bnb chain", "binance", "venus", "venus flux", "flux"], app: "https://flux.venus.io", explorer: "https://bscscan.com", rpc: env.RPC_URL_56 ?? "https://bsc-rpc.publicnode.com", note: "Runs as Venus Flux, powered by Fluid" },
  { key: "solana", name: "Solana", kind: "solana", aliases: ["sol", "jupiter", "jup", "jupiter lend", "jup lend"], app: "https://jup.ag/lend", explorer: "https://solscan.io", note: "Runs as Jupiter Lend, powered by Fluid" },
  { key: "sui", name: "Sui", kind: "sui", aliases: [], app: "https://fluid.io", explorer: "https://suiscan.xyz" },
];

export const DEPLOYMENT_KEYS = DEPLOYMENTS.map((d) => d.key);

export class UserError extends Error {}

/** Accepts a key ("base"), an alias ("bsc", "jupiter") or an EVM chain id ("8453"). */
export function deployment(input: string | number): Deployment {
  const q = String(input).trim().toLowerCase();
  const d = DEPLOYMENTS.find((x) => x.key === q || x.aliases.includes(q) || String(x.chainId) === q || x.name.toLowerCase() === q);
  if (!d) throw new UserError(`Unknown chain "${input}". Use one of: ${DEPLOYMENT_KEYS.join(", ")}.`);
  return d;
}

/** undefined or "all" means every deployment. */
export function deployments(input?: string): Deployment[] {
  if (!input || input.trim().toLowerCase() === "all") return DEPLOYMENTS;
  return input.split(",").map((s) => deployment(s));
}

export function evm(input: string | number): Deployment & { chainId: number; rpc: string } {
  const d = deployment(input);
  if (d.kind !== "evm") throw new UserError(`${d.name} is not an EVM chain. This tool covers: ${DEPLOYMENTS.filter((x) => x.kind === "evm").map((x) => x.key).join(", ")}.`);
  return d as Deployment & { chainId: number; rpc: string };
}

export const isEvmAddress = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
export const isSuiAddress = (a: string) => /^0x[0-9a-fA-F]{64}$/.test(a);
export const isSolanaAddress = (a: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
