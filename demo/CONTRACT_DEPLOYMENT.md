# Vouch Contract Deployment

Escrow lock contract deployed on the CKB testnet (Pudge network). No private keys are included in this document.

## Artifact

- Binary: `contracts/target/riscv64imac-unknown-none-elf/release/vouch-escrow-lock`
- Size: 83,352 bytes
- SHA-256: `0d3f580108485f220912d144c7b0b27870f697351ddc8b4f2b65626bcd725c93`
- Tagged commit build of the v2 artifact with plain-CKB release support.

## Deployment transaction

- Deployment transaction hash: `0xed8fd69d6e15d415740fc273a51174a3719ffd1e8b73c1121735d2fd0fe97260`
- Network: CKB testnet (Pudge)
- Redeploy of the v2 artifact with plain-CKB release support.

Explorer link:

- https://pudge.explorer.nervos.org/transaction/0xed8fd69d6e15d415740fc273a51174a3719ffd1e8b73c1121735d2fd0fe97260

## Configured values

| Value | Value |
|---|---|
| `ESCROW_SCRIPT_CODE_HASH` | `0x427a22c92728ef7c84b159a08a775e62cc21c7fb3d92ca0c3fa1d9cdc2ac543c` (type-id) |
| `ESCROW_CELL_DEP_TX_HASH` | `0xed8fd69d6e15d415740fc273a51174a3719ffd1e8b73c1121735d2fd0fe97260` |
| `ESCROW_CELL_DEP_INDEX` | `0` |
| `ESCROW_PLATFORM_LOCK_HASH` | `0x25298138b59459c9b0b2a086ca1f80e54e7d9b9f` |
| `ESCROW_SCRIPT_HASH_TYPE` | `type` |

## RUSD type script and cell dep

- RUSD type script code hash: `0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a`
- RUSD cell dep transaction hash: `0xed7d65b9ad3d99657e37c4285d585fea8a5fcaf58165d54dacf90243f911548b`

## Notes

- The deployer is a testnet-only account. Its private key is held in the local ckb-cli keystore and is not committed.
- The deployed script is immutable. Redeployment requires a new type id.
- The platform signer key is kept outside the repository and the app container.