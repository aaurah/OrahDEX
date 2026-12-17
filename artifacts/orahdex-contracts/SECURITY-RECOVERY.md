# Settlement security and recovery boundaries

## What this code change does

- The generic `OrahDEXEscrow` source now binds a payout recipient when the deposit is created and exposes `release(orderId)` without a recipient argument. ERC-20 deposits and payouts must transfer the exact amount.
- The EVM `OrahDEXHTLC` source uses fixed recipients, sender-only refunds after its deadline, exact ERC-20 amount checks, and native-coin calls that support contract wallets.
- The legacy generic escrow UI and relayer release path are disabled. Existing Sepolia deposits remain readable so matching can stop safely; new legacy locks are blocked. The orderbook escrow is a separate contract and is not changed here.
- BSV HTLC source scripts require a recipient signature plus the secret to claim, or a sender signature after CLTV to refund. New BSV and EVM-to-BSV intent creation, claiming, and automated refunds are paused until signing and funding proofs are verified.
- `OrahCrossChainHook` rejects new sends and receives. It has no public unauthenticated receive function. `OrahAccount` session keys now require an exact target and selector and enforce a per-call native-value cap.

## Existing deployed instances

These changes only update source and application code. They do not alter immutable contracts or any funds. No chain deployment, migration, transaction, or balance recovery was performed, and this work did not independently verify contract bytecode or deposit state.

The configured Sepolia generic escrow address remains available for read-only deposit checks and depositor cancellation. Other addresses in manifests are not proof of a live deployment. The legacy deployed generic escrow can still accept direct calls and its old relayer `release(orderId, recipient)` implementation cannot be patched by this source update. The API no longer submits those releases, and the app blocks new generic locks.

If a user has an existing generic escrow deposit, they should verify the exact deployed contract, deposit, and order ID on the chain before using the depositor wallet's `cancel(bytes32)` function. That function returns the deposit to its recorded depositor. Do not call the legacy relayer release function. Do not assume a manifest address is deployed or that a different contract at the same address has the updated source.

Existing BSV P2SH outputs created by old scripts cannot be changed. Those scripts did not require recipient or sender signatures, so the platform has stopped automated claims and refunds rather than present a bearer spend as safe. Preserve the funding transaction, output index, amount, redeem script, and intent record for independent recovery review. This code does not promise that an old output can be recovered securely.

The cross-chain hook has no deployment state verified here. Its source-level kill switch is not a migration of any previously deployed instance. Existing orderbook contracts and other chain deployments were not independently inspected or modified.
