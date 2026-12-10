# Security policy

Quantum Vault holds user funds, so security reports get priority over everything else.

## Status

The contracts have **not been audited yet**. They have a Foundry test suite and fork tests against BNB Smart
Chain, but until an independent audit is published, keep the amounts you store small.

## Reporting a vulnerability

Please report privately. Do not open a public issue for a security problem.

- GitHub: **Security → Report a vulnerability** on this repository
- Email: postmaster@qvault.finance (subject starting with `SECURITY`)

Include what is affected (contract, extension, site or bot), the steps to reproduce, and the impact you
expect. We will acknowledge the report within 72 hours and keep you updated until it is fixed. We are happy to
credit you in the release notes if you wish.

## Scope

In scope:

- `src/` contracts and the deployed instances listed in the README
- the WOTS signer (`js/qvault.mjs`) and the browser worker (`web/worker.mjs`)
- the browser extension (`extension/src/`)
- the relayer and API (`web/server.mjs`, `bot/`)

Out of scope:

- the security of BNB Smart Chain itself, which still uses ECDSA for ordinary accounts and validators
- loss caused by a user disclosing their 24 words
- denial of service against the public relayer (vaults can always be used through any RPC and the user's own
  gas wallet)

## Design notes for reviewers

- A vault has no owner, admin or upgrade path. The only authorisation is a WOTS signature verified against the
  Merkle root stored in the vault.
- Each one-time key is consumed as soon as its signature verifies, even if the calls revert or the action has
  expired. Signers must never sign two different actions with the same leaf; `KeyState` in `js/qvault.mjs`
  enforces this on the client.
- The last leaf of a tree (1023) can only rotate to a new tree, so a vault cannot lock itself out.
- The relayer cannot alter an action: every field, including the relayer fee and the call gas, is part of the
  signed digest, which also binds the chain id and the vault address.
