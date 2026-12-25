# Provider swap execution readiness

**Reviewed:** 2026-12-25  
**Current state:** quotes/status may be shown; provider order creation remains disabled.

## Route-by-route decision

| Provider | Current integrated adapter blocker | Decision |
| --- | --- | --- |
| LetsExchange | Create returns the order identifier needed by the status endpoint, but the integrated API has no verified client idempotency key or lookup by client reference after a lost create response. | Quote-only |
| SimpleSwap | The integrated create/status flow has no verified client reference for recovering an order when its create response is lost. | Quote-only |
| ChangeNOW | The integrated adapter does not bind both exact selected networks, and no safe recovery path exists if create succeeds but its response is lost. | Quote-only |
| StealthEX | The integrated adapter is ticker-oriented rather than exact-network-bound and lacks a verified recoverable client reference. | Quote-only |
| Changelly | The provider flow does not document a client reference that can locate an exchange when create returns no order identifier. | Quote-only |
| Swapzone | The aggregator adapter has no verified idempotent-create and exact-route lost-response recovery path. | Quote-only |

Re-check vendor documentation and account-specific API capabilities before changing a row to executable. A quote, API key, provider listing, or deposit address is not execution approval.

## Safety behavior

- Every public provider-create route returns a route-specific refusal before provider, database, or wallet-nonce work.
- The user may compare available quotes, but cannot continue from a quote into a provider deposit flow.
- A future create attempt must stay with the provider whose quote the user selected. It must not fall through to another provider after a failure or ambiguous response.
- Existing order status lookup requires the recorded provider and checks only that provider. Saved orders without provider metadata are not searched across vendors.
- An ambiguous submission is represented as `commit_unknown`. The intent state machine requires reconciliation and never automatically retries a provider order.
- Recipient/refund networks must match the quoted output/input networks. The intent journal stores integer amounts, quote expiry, proof hash, owner, provider and order/status events.
- The additive intent-schema migration is **not applied**. Public endpoints do not create provider orders or deposit addresses while no route is qualified.

The intent journal is a preparation layer, not an enabled provider integration. It must be connected to a wallet-authenticated route, database-backed concurrency/restart tests, provider-specific response validation, and verified refund/status handling before any provider is enabled.

## Verification completed

- API tests: **876 passed**, including provider route refusals, intent idempotency/state transitions, exact-provider status behavior and migration journal checks.
- Frontend tests: **234 passed**.
- API and frontend typechecks passed; database package build passed.
- Production frontend build passed.
- The mobile preview showed the selected BTC → BSV route as quote-only, with the reason and no-order/no-deposit warning.
- No live provider order was submitted, no migration or database write was run, and no production route was enabled.
