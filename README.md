# Quantum Vault

Quantum-resistant smart-contract wallet for BNB Smart Chain and ten more EVM networks.

A Quantum Vault is a contract wallet that moves funds only when it receives a valid **hash-based one-time
signature** (Winternitz OTS over keccak256). There is no ECDSA key anywhere in its authorisation, so the
attack that breaks ordinary wallets on a large quantum computer (Shor's algorithm against secp256k1) does not
apply. Hash-based signatures are the same family as the NIST-standardised SPHINCS+ and XMSS.

- Website: https://qvault.finance
- Telegram bot: [@qvault_bsc_bot](https://t.me/qvault_bsc_bot)
- Browser extension: Chrome, Edge, Brave, Opera and Firefox (see [qvault.finance/extension](https://qvault.finance/extension))

> **Status:** live on BNB Smart Chain, **not audited yet**. Keep amounts small. See [SECURITY.md](SECURITY.md).

<p align="center">
  <img src="web/img/ext-home.png" width="260" alt="Extension: vault overview">
  <img src="web/img/ext-send.png" width="260" alt="Extension: send">
</p>

## How it works

1. **Keys.** A 32-byte seed (shown to the user as 24 words) deterministically derives 1,024 WOTS key pairs.
   Their public keys are hashed into a Merkle tree of height 10. Only the 32-byte root and a public seed go
   on chain.
2. **Vault.** `QVaultFactory` deploys each vault as an EIP-1167 clone at a CREATE2 address that depends only on
   the root and public seed. The same 24 words therefore always restore the same address, on any device.
3. **Actions.** To act, the client signs an `Action` (a batch of calls, or a key rotation) with the next unused
   one-time key and attaches the Merkle proof for that key. The digest binds the chain id, the vault address
   and every field of the action, including the relayer fee and the gas the batch must receive.
4. **Relaying.** `execute()` is permissionless. Anyone can submit a signed action and is repaid `relayerFee` by
   the vault. The relayer cannot change what was signed; it can only submit it or not.
5. **Rotation.** Each key signs once. Before a tree runs out, a `ROTATE` action switches the vault to a fresh
   tree derived from the same seed. The last leaf of every tree is reserved for rotation, so a vault can never
   lock itself out.

| Parameter | Value |
|---|---|
| Signature scheme | WOTS, w = 16, keccak256, 67 chains (64 message + 3 checksum digits) |
| Keys per tree | 1,024 (1,023 for actions, 1 reserved for rotation) |
| Signature + proof | 67 × 32 bytes + 10 × 32 bytes |
| Classical / quantum security | 256-bit / 128-bit (Grover), from keccak256 preimage resistance |

The full scheme is specified at the top of [`src/WOTS.sol`](src/WOTS.sol). [`js/qvault.mjs`](js/qvault.mjs)
implements the signer and matches the contract byte for byte.

## Multichain vaults

The website and the browser extension (from 0.2.0) create vaults that have **one address on every supported network**:
BNB Smart Chain, Ethereum, Base, Arbitrum One, OP Mainnet, Polygon, Avalanche C-Chain, HyperEVM, Monad,
Robinhood Chain and Elysium ([`js/chains.mjs`](js/chains.mjs)).

A one-time key must never sign on two networks, so each network gets its own key tree:

1. **Master tree.** The address commits to a master WOTS tree derived from the seed. `QVaultMultichainFactory`
   is deployed through the deterministic CREATE2 deployer with identical bytecode everywhere, so `predict()`
   returns the same vault address on every network.
2. **Activation.** The first time a vault is used on a network, one master key signs the root of that
   network's tree. Each network has a fixed master leaf, so no master key is ever used twice. The factory then
   deploys the vault with the per-network tree, and the cost is charged to that first action.
3. **Per-network trees.** After activation the vault works exactly like a BNB Smart Chain vault, with its own
   1,024 one-time keys and rotation.

A vault can also be activated ahead of its first send, from the website or the extension; the vault pays the
one-time fee from its balance on that network.

The derivation (`masterSeed`, `chainSeed` and the master-leaf table in [`js/qvault.mjs`](js/qvault.mjs)) is
fixed; the table only grows when a network is added. Vaults created earlier (extension 0.1.x, or the website
before multichain support) remain single-network vaults on BNB Smart Chain and keep working there.

## Deployments

BNB Smart Chain (chain id 56):

| Contract | Address |
|---|---|
| QVaultFactory | [`0xB3b10C681d3a188eDBd6b8104D865d730958AAd5`](https://bscscan.com/address/0xB3b10C681d3a188eDBd6b8104D865d730958AAd5) |
| QVault (implementation) | [`0xC34a3ed4B0b2451c508A1531896c8f63C990ddbB`](https://bscscan.com/address/0xC34a3ed4B0b2451c508A1531896c8f63C990ddbB) |

Both are verified on [Sourcify](https://sourcify.dev) (exact match). The factory has no owner and charges no
creation fee. Standard-JSON inputs for BscScan verification are in [`verify/`](verify/).

Multichain vaults use the same addresses on all 11 networks (transactions in
[`deployments/QVaultMultichainFactory.json`](deployments/QVaultMultichainFactory.json)):

| Contract | Address |
|---|---|
| QVaultMultichainFactory | `0xF17a7875F0F64DC77986C7d49046B4F8D43759B3` |
| QVault (implementation) | `0xB04C5E22AE88D60756c8b3f65CBc9874473EE8F5` |

## Repository layout

| Path | Contents |
|---|---|
| `src/` | Solidity contracts: `WOTS.sol` (verification library), `QVault.sol`, `QVaultFactory.sol`, `QVaultMultichainFactory.sol` |
| `test/` | Foundry tests, including a Solidity reference signer |
| `js/qvault.mjs` | JavaScript signer: seed, key tree, signatures, one-time-key bookkeeping (`KeyState`), multichain keys |
| `js/chains.mjs` | Supported networks and their public RPC endpoints |
| `web/` | Website and API server. Keys are created and used only in the browser (`worker.mjs`) |
| `extension/` | Browser extension (Manifest V3) for Chromium browsers and Firefox |
| `bot/` | Relayer engine, trade routing (PancakeSwap V2, four.meme, Flap) and the Telegram bot |
| `mainnet/` | Factory deployment script and the environment template |
| `deployments/` | Addresses and transactions of the live deployments |
| `verify/` | BscScan verification inputs |

## Custody model

- **Website and extension: non-custodial.** The 24 words are generated and used only on the user's device.
  The server receives public data (the key-tree root) and finished signatures, deploys vaults and relays
  actions. The extension can also work without the server: it reads the chain from public RPCs and submits
  signed actions from the user's own small gas wallet, which the vault refunds.
- **Telegram bot: custodial by choice.** One-tap trading needs an always-online signer. A user who imports
  their words into the bot lets it keep them, encrypted with AES-256-GCM, until they send `/forget`. Users are
  advised to trade from a separate, smaller vault.

## Development

Requirements: [Foundry](https://book.getfoundry.sh) and Node.js 20 or newer.

```sh
git clone --recurse-submodules https://github.com/qvaultbsc/QVAULT.git
cd QVAULT
npm ci
forge build
forge test
```

Fork tests run the contracts and the JavaScript signer against a fork of BNB Smart Chain (they start `anvil`
and need an RPC that serves recent state):

```sh
BSC_RPC=https://your-bsc-rpc node js/fork.mjs
BSC_RPC=https://your-bsc-rpc node bot/test/engine-fork.mjs
```

### Running the server

Local mode uses a private fork with a faucet; no real funds are involved:

```sh
anvil --fork-url https://bsc-dataseed.bnbchain.org --chain-id 56 --port 18546 --base-fee 0 &
node web/server.mjs        # http://127.0.0.1:8790
```

Mainnet mode:

```sh
cp mainnet/.env.example mainnet/.env && chmod 600 mainnet/.env   # then fill it in
QV_MODE=mainnet node web/server.mjs
# or: pm2 start deploy/ecosystem.config.cjs
```

Serve it behind a TLS reverse proxy (Caddy, nginx) and list the proxy's address in `QV_TRUSTED_PROXIES` so
rate limits see the real client IP.

### Building the extension

```sh
node extension/build.mjs   # extension/dist/quantum-vault-{chromium,firefox}-<version>.zip
```

## License

[MIT](LICENSE)
