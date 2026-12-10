# Fluid MCP Server

An [MCP](https://modelcontextprotocol.io) server for [Fluid](https://fluid.io), a unified liquidity layer built by the Instadapp team. It gives any MCP client (Claude, Cursor, your own agent) live lending, borrowing and DEX data across every Fluid deployment, and builds unsigned transactions.

No API key. No private keys. Nothing is ever signed or sent by the server.

## Deployments

| Chain | Key | Read | Build transactions |
|---|---|---|---|
| Ethereum | `ethereum` | yes | lend, withdraw, vault, swap |
| Arbitrum | `arbitrum` | yes | lend, withdraw, vault, swap |
| Base | `base` | yes | lend, withdraw, vault, swap |
| Polygon | `polygon` | yes | lend, withdraw, vault, swap |
| Plasma | `plasma` | yes | lend, withdraw, vault, swap |
| BNB Chain (Venus Flux) | `bnb` | yes | lend, withdraw, vault, swap |
| Solana (Jupiter Lend) | `solana` | yes | lend, withdraw, vault |
| Sui | `sui` | yes | not yet |

Markets are read live from Fluid's APIs, so new assets and vaults show up without a release.

## Use it

Claude Desktop, Cursor and most clients take this config:

```json
{
  "mcpServers": {
    "fluid": { "command": "npx", "args": ["-y", "fluid-mcp-server"] }
  }
}
```

Claude Code:

```bash
claude mcp add fluid -- npx -y fluid-mcp-server
```

As a remote server (streamable HTTP on `/mcp`):

```bash
npx -y fluid-mcp-server --http 3000
```

## Tools

| Tool | What it answers |
|---|---|
| `fluid_deployments` | Where is Fluid live and what does each chain offer? |
| `fluid_overview` | Fluid's TVL per chain, with how much of it is borrowed and how much is idle |
| `fluid_liquidity` | The Liquidity Layer per token: supplied, borrowed, utilization, base rates |
| `fluid_lending_markets` | Lending APRs, size and available liquidity, by asset or chain |
| `fluid_smart_lending` | Pairs that earn lending yield plus trading fees |
| `fluid_vaults` | Borrow markets by collateral, debt or chain: rates, LTV, liquidity |
| `fluid_vault` | One vault in full |
| `fluid_dex_pools` | DEX pools, fees and tradable liquidity (EVM and Solana) |
| `fluid_best_rates` | Best place to lend or borrow an asset across all deployments |
| `fluid_asset` | Everything Fluid offers for one token |
| `fluid_positions` | A wallet's positions with LTV, health factor and liquidation price |
| `fluid_position` | One vault position by NFT id |
| `fluid_build_lend` | Unsigned transaction(s) to lend |
| `fluid_build_withdraw` | Unsigned transaction to withdraw |
| `fluid_build_vault_operate` | Open or manage a vault position: deposit, withdraw, borrow, repay |
| `fluid_build_swap` | Quote and build a swap on Fluid DEX |

Rates are annual percentages. Amounts are whole tokens (`"1000.5"`), never base units. Chains accept keys, ids and common names (`8453`, `bsc`, `jupiter`).

### How TVL is counted

`fluid_overview` reads Fluid's own TVL endpoint. TVL is everything supplied to the Liquidity Layer on every deployment, including both Solana markets (main and Ethena) and Fluid Lite. Borrowed is the part of TVL that is lent out, so it is never added on top. Trackers that net out borrows show the smaller `availableUsd` figure.

Solana runs two separate markets. Rows from the Ethena market carry `solanaMarket: "ethena"`. Vault ids repeat across the two, so reference Ethena vaults by address.

### Things to ask

- What is Fluid's TVL, and how is it split by chain?
- Where does USDC earn the most on Fluid right now?
- What can I borrow against wstETH, and at what LTV?
- Show the positions of `0x...` and how close they are to liquidation.
- Build a transaction to lend 5,000 USDC on Arbitrum from `0x...`.
- Open an ETH / USDC position on Ethereum: deposit 2 ETH, borrow 1,500 USDC.

## Transactions

The `fluid_build_*` tools return transactions for the user's own wallet to sign.

- EVM: an ordered list of steps (`to`, `data`, `value`, `chainId`). A token approval is added only when the current allowance is too low. Every build is simulated against the live chain and the result is reported as `success`, `failed` (with the reason) or `not simulated`.
- Solana: a base64 unsigned versioned transaction from the Jupiter Lend API.
- A borrow that would exceed the vault's max LTV is refused before anything is built.
- Smart collateral and smart debt vaults are read-only here. Their positions are DEX shares and are best managed in the app.

Always check a transaction in the wallet before signing.

## Configuration

All optional.

| Variable | Purpose |
|---|---|
| `RPC_URL_<chainId>` | Your own RPC for the transaction builders (`1`, `42161`, `8453`, `137`, `9745`, `56`). Public RPCs are used by default. |
| `JUPITER_API_KEY` | Use `api.jup.ag` for Solana instead of the keyless endpoint |
| `FLUID_CACHE_MS` | How long market data is cached. Default `30000` |
| `PORT`, `HOST` | HTTP mode port and bind address. Default `3000`, `127.0.0.1` |

## Upgrading from 1.x

2.0 is a rewrite. Tool names changed, so update any prompts or allowlists that mention the old ones.

- Data now comes from Fluid's APIs instead of per-chain resolver calls: faster, and no RPC is needed to read.
- New: Plasma, BNB Chain, Solana and Sui. Smart lending. Wallet positions with risk numbers. Best rates across chains.
- Builders take whole-token amounts, add approvals themselves and simulate. The separate approve, mint, redeem and native variants are folded into `fluid_build_lend`, `fluid_build_withdraw` and `fluid_build_vault_operate`.

## Develop

```bash
git clone https://github.com/ahmadmardeni1/fluid-mcp-server.git
cd fluid-mcp-server
npm install
npm test        # calls every tool against live data, over stdio and HTTP
npm run build
```

MIT
