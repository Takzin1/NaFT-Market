# contracts/

**Intentionally empty.** P81 deploys no smart contract and contains no on-chain code.

The settlement rail is simulated (SIM-USDC and SIM-JPYC in the internal ledger). The testnet adapter (`adapters/stablecoin/testnet.mjs`) has gates only: approval, allowlist and chain ID. It has no RPC client, signing code or contract binding, and its allowlist is empty.

Before anything is added here, the following must hold:

- an explicit, separate approval for testnet work;
- issuer-verified contract addresses, chain IDs and decimals, recorded in the allowlist with source URL and date;
- the conditions in [LEGAL_AND_COMPLIANCE_BOUNDARIES](../docs/LEGAL_AND_COMPLIANCE_BOUNDARIES.md).

Any contract would be a settlement or escrow interface. A contract for minting environmental-asset tokens is out of scope.
