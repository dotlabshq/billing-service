# billing-service

The **usage-based billing core** capability service (ADR-010). Foldbase-backed,
org-scoped (tenant = org id). Membership via org-service; subscriptions reference a
customer, resolved + validated against customers-service.

- **Client / CLI**: [`@baseworks/billing`](./clients/ts) (npm).
- **Runtime**: Hono + `@baseworks/sdk` over the shared foldbase.

## Model

Three domains, all per-org, all with unique codes:

- **Metrics** — billable meters (`aggregation`: `count | sum | max`, a `unit`).
- **Plans** — a `currency`, a `monthly` interval, a `baseAmountCents`, and a list of
  per-metric **charges** (`unitAmountCents`, integer cents). Charges reference metric
  codes that must exist.
- **Subscriptions** — bind a customer to a plan. Snapshot `planCode` + `currency` and
  a **billing period** (`currentPeriodStart → currentPeriodEnd`, one calendar month).
  Status `active → canceled`.
- **Usage** — append-only metering (ADR-011). Each event is its own stream keyed by
  `sha256(subscriptionId:transactionId)`, so re-sending a `transactionId` is an
  idempotent no-op — no live counter, no single-writer. **Rating** aggregates usage
  per (subscription, metric, period) using the metric's aggregation and rates it
  against the plan's charges.
- **Period close** — `POST /v1/close` walks due active subscriptions; for each period
  with no close marker yet it rates → creates + finalizes an invoice (invoice-service)
  → records a **`PeriodClosed`** marker (deterministic stream = `sha256(close:sub:period)`)
  → advances the subscription's period. **Idempotent + resumable** (re-runnable → one
  invoice per subscription-period) and guarded by an optional **Redis lock**.

Money is **integer cents** everywhere.

## REST surface

`Authorization: Bearer <identity-jwt>` + `X-Org-Id: <org>`.

| Method | Path | |
|---|---|---|
| `GET/POST` | `/metrics` | list / create |
| `GET/PATCH/DELETE` | `/metrics/:ref` | one metric |
| `GET/POST` | `/plans` | list / create |
| `GET/PATCH/DELETE` | `/plans/:ref` | one plan |
| `GET` | `/subscriptions` | list (`?status`) |
| `GET` | `/subscriptions/:ref` | one subscription |
| `POST` | `/subscriptions` | subscribe a customer to a plan (resolves the customer) |
| `POST` | `/subscriptions/:ref/cancel` | cancel |
| `GET` | `/subscriptions/:ref/rating` | rate the period (`?period`) — base + usage, no invoice |
| `GET` | `/usage` | list usage (`?subscription`, `?period`) |
| `POST` | `/usage` | record a usage event (idempotent by `transactionId`) |
| `POST` | `/close` | close due periods → invoices (`{subscriptionId?, force?, asOf?, dueAt?}`) |

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3). The
org id is also the storage tenant, so taking the header verbatim would give one
organization two sets of plans and two sets of close markers — and a close
marker that cannot be found is a second invoice.

The PDP answers with the scope it resolved, and that canonical id is what this
service stores against.
Resolution is `requireOrg` from `@baseworks/org/hono`, the same middleware the
other services use. A service token (`type: service`) is a plane caller: no
membership is asked and it must name the org by its id.

## Who may do what

| | viewer | member | admin / owner | service token |
|---|---|---|---|---|
| Read anything | ✓ | ✓ | ✓ | ✓ |
| Subscribe, cancel, record usage | | ✓ | ✓ | ✓ |
| Metrics and plans (create, change, archive) | | | ✓ | |
| Close periods (`POST /close`) | | | ✓ | |

The price list and turning a period into invoices are the seller's own
decisions, taken by a person who administers the org. Subscribing and metering
are the day-to-day writes an integration makes on the seller's behalf.
Refused calls answer `403 forbidden`.

## Env

`FOLDBASE_SERVICE_URL`, `ORG_SERVICE_URL`, `CUSTOMERS_SERVICE_URL`,
`INVOICE_SERVICE_URL`, `JWT_SECRET`, `PORT` (default 3000). Optional `KV_CACHE_URL`
(`redis://…`) enables the period-close lock — absent, close still runs (marker
idempotency holds), just without the extra guard.

## Run

Runs inside the local plane ([`infra/local`](../../infra/local)). Image via justfile:
`just build-docker <tag>` → `ghcr.io/dotlabshq/billing-service:<tag>`.
