# Verifying Quantum Vault on BscScan

Both contracts are already verified on Sourcify (exact match):
- QVaultFactory 0xB3b10C681d3a188eDBd6b8104D865d730958AAd5
- QVault (vault code) 0xC34a3ed4B0b2451c508A1531896c8f63C990ddbB

BscScan needs its own verification. Without an API key, upload these files in the browser:

## 1. Vault code (QVault)
1. Open https://bscscan.com/verifyContract?a=0xC34a3ed4B0b2451c508A1531896c8f63C990ddbB
2. Compiler type: **Solidity (Standard-Json-Input)** · Compiler version: **v0.8.28** · License: **MIT**
3. Upload `QVault.standard-input.json`
4. Constructor arguments: leave empty → Verify and Publish

## 2. Factory (QVaultFactory)
1. Open https://bscscan.com/verifyContract?a=0xB3b10C681d3a188eDBd6b8104D865d730958AAd5
2. Same settings as above, upload `QVaultFactory.standard-input.json`
3. Constructor arguments (ABI-encoded), from `constructor-args.txt`:
   0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005a8d91729dcbbe553b4a9592c280dcbbca578339
4. Verify and Publish

Every user vault is an EIP-1167 clone of the vault code, so once QVault is verified, BscScan shows each vault
as a proxy of verified code ("More options → Is this a proxy?" links them if it doesn't happen by itself).
