// Networks Quantum Vault runs on. Public data only: the extension and the server both read this list.
// `rpcs` are public endpoints; for chains marked `proxied`, clients use https://qvault.finance/rpc/<key>.
// The order of this list is display order only. Master-key leaves live in js/qvault.mjs (MASTER_LEAF).
export const CHAINS = [
    { id: 56, key: "bsc", name: "BNB Chain", symbol: "BNB", explorer: "https://bscscan.com", coingecko: "binancecoin",
      rpcs: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com", "https://bsc-dataseed1.defibit.io"], minGasGwei: 0.05 },
    { id: 1, key: "eth", name: "Ethereum", symbol: "ETH", explorer: "https://etherscan.io", coingecko: "ethereum", proxied: true,
      rpcs: ["https://ethereum-rpc.publicnode.com"] },
    { id: 8453, key: "base", name: "Base", symbol: "ETH", explorer: "https://basescan.org", coingecko: "ethereum", opStack: true,
      rpcs: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"] },
    { id: 42161, key: "arb", name: "Arbitrum One", symbol: "ETH", explorer: "https://arbiscan.io", coingecko: "ethereum", nitro: true,
      rpcs: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"] },
    { id: 10, key: "op", name: "OP Mainnet", symbol: "ETH", explorer: "https://optimistic.etherscan.io", coingecko: "ethereum", opStack: true,
      rpcs: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"] },
    { id: 137, key: "polygon", name: "Polygon", symbol: "POL", explorer: "https://polygonscan.com", coingecko: "polygon-ecosystem-token",
      rpcs: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"] },
    { id: 43114, key: "avax", name: "Avalanche", symbol: "AVAX", explorer: "https://snowtrace.io", coingecko: "avalanche-2",
      rpcs: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"] },
    { id: 999, key: "hype", name: "HyperEVM", symbol: "HYPE", explorer: "https://hyperevmscan.io", coingecko: "hyperliquid",
      rpcs: ["https://rpc.hyperliquid.xyz/evm"] },
    { id: 143, key: "monad", name: "Monad", symbol: "MON", explorer: "https://monadscan.com", coingecko: "monad",
      rpcs: ["https://rpc.monad.xyz"] },
    { id: 4663, key: "rh", name: "Robinhood Chain", symbol: "ETH", explorer: "https://robin.etherscan.io", coingecko: "ethereum", nitro: true, proxied: true,
      rpcs: [] },
    { id: 99901, key: "elysium", name: "Elysium", symbol: "HYPE", explorer: "https://elysium.kinetiq.xyz/explorer", coingecko: "hyperliquid", nitro: true, proxied: true,
      rpcs: [] },
];
export const chainById = (id) => CHAINS.find((c) => c.id === Number(id)) || null;
export const chainByKey = (key) => CHAINS.find((c) => c.key === key) || null;
export const DEFAULT_CHAIN = 56;
