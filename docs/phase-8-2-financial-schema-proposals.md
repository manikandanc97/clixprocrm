# Phase 8.2 financial schema proposals (approval required)

No proposal in this document has been implemented or migrated.

## Durable payment-request idempotency

Source-only duplicate detection cannot distinguish an accidental retry from two legitimate payments with the same amount, date, or reference number. Durable idempotency therefore requires an explicit client-generated request key stored with the payment.

Proposed contract and schema:

- Accept an `Idempotency-Key` header (or an equivalent required DTO field) on `POST /crm/payments/invoice/:invoiceId`.
- Add nullable `idempotencyKey String?` to `Payment` for a compatibility rollout.
- Add `@@unique([tenantId, idempotencyKey])`. PostgreSQL permits multiple `NULL` values, so existing rows remain compatible.
- In the payment transaction, return the existing payment when the same tenant, invoice, acting user, and normalized request payload match the stored key.
- Return `409 Conflict` when a key is reused with a different invoice or payload.
- Persist a request-payload digest with the key if product requirements demand strict payload comparison without retaining sensitive request data.
- Have the web client generate one key per user submission and reuse it only when retrying an uncertain response.

This needs product approval for retry semantics and migration approval for the new column and unique constraint.

## Optional dedicated payment counter

Phase 8.2 now serializes tenant payment-number allocation with a PostgreSQL transaction advisory lock and derives the next sequence from both live payments and immutable payment audit history. This preserves the existing `PAY-YYYY-NNNNNN` format and prevents deleted numbers from being reused without a migration.

For constant-time allocation at very high payment volumes, a future migration could add a tenant-scoped `PaymentCounter` model equivalent to `InvoiceCounter`, initialized to the maximum historical payment sequence before cutover. The existing `@@unique([tenantId, paymentNumber])` constraint must remain the final collision guard. This optimization is not required for correctness and should not be implemented without migration approval and a verified backfill plan.
