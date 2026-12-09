# ADR-0011: Checkbook mode: settled ticks and the running balance
- Status: accepted (owner, 2026-12-08)
- Date: 2026-12-08
- Areas affected: data, backend, frontend, tests
- Inputs: owner rulings in mvp-planning/10 "Checkbook feature (2026-12-08)". Builds on ADR-0004 (summary formulas) and ADR-0006 (roles).

## Context
The owner wants a per-budget "checkbook" view of the Transactions screen: a checkbox per transaction to mark it settled (posted at the bank), green settled rows, and a running balance of what is left. Other screens are unchanged. The client never recomputes totals (ADR-0004), lists are newest-first and cursor-paged, and every edit is guarded by `version`.

## Decision
1. **Toggle.** `budgets.checkbook_enabled` (default false), exposed as required `Budget.checkbookEnabled`. Set through the existing `updateBudget` (`BudgetUpdate.checkbookEnabled`), which is already owner-only: a member gets 403 `FORBIDDEN`. Members read it on every `Budget`. Toggling is an ordinary budget update (needs and bumps the budget `version`).
2. **Settled marker.** `transactions.settled_at timestamptz NULL`, exposed as required `Transaction.settled` (`settled_at IS NOT NULL`). Same pattern as `categories.archived_at`. No `settled_by_user_id` (no screen shows it). Classified **Internal**: it reveals when a member reconciled, not amounts, payees or names. Not added to the CSV export (no owner ask; the export columns stay stable).
   - Kept when checkbook mode is switched off and back on.
   - Kept by edits: `replaceTransaction` never writes it, so changing an amount does not unsettle.
   - New transactions start unsettled. Quick-add is unchanged.
3. **Setting it.** `PUT /budgets/{budgetId}/transactions/{transactionId}/settled` with `{ "settled": boolean }`, `x-budget-role: member`, CSRF, no re-auth, no `Idempotency-Key`, returns the `Transaction`.
   - **Absolute, not a toggle,** so retries over a flaky network are harmless. Re-settling keeps the first `settled_at`.
   - **No `version`, no bump.** `settled` is orthogonal to the content the edit sheet changes, and the request states its target state, so there is no lost update to guard against. Two members ticking at once: last write wins, which is the intended meaning. Bumping `version` would make a co-member's open edit sheet fail with `VERSION_CONFLICT` for a change it never touches, which J4's "never overwrite silently" rule does not need. `updated_at` and `updated_by_user_id` stay unchanged, because they describe content edits. The `transactions` version trigger skips updates that change only `settled_at`. This is the single exception to the data-model versioning convention.
   - **Allowed while checkbook mode is off.** The state persists across toggles anyway, and refusing would need a new error code and would fail a member's tick that raced the owner switching it off. The UI shows checkboxes only when the mode is on.
4. **Running balance = budget left.** For month M:
   - `P` = sum of expense-category plan entries for M (archived categories included). This equals `totals.expense.plannedCents`, because the summary lists every category that has a plan entry.
   - `net(t)` = expense-category split amounts of t; positive for outflow, negative for inflow (refunds raise the balance). Income-category splits count 0, so an income row shows the previous balance unchanged.
   - `balance(t) = P − Σ net(u)` over non-deleted transactions u in M with `(u.date, u.id) ≤ (t.date, t.id)`, which is chronological order and the exact reverse of the list order.
   - The newest transaction's balance equals `totals.expense.remainingCents` (ADR-0004: planned − Σ(out − in) over expense categories, all of which are listed when they have activity).
5. **Where it is returned.** `TransactionPage.runningBalances` is required and nullable. It is an array of `{ transactionId, balanceCents }`, one entry per item in the same order, exactly when **the budget has checkbook mode on, `month` is given and `categoryId` is not**. Otherwise it is null, and the server does not compute it. It is computed over the whole month in one statement before the cursor and limit apply, so the first item of page 2 is as correct as page 1. Settling does not change any balance, so the client patches the ticked row without refetching the list.
6. No reconciliation summary (settled vs unsettled totals). Overview, Categories and quick-add are unchanged.

## Alternatives considered
- **Bank balance from an opening balance** (a true checkbook register): rejected by the owner for now. It needs a new stored opening amount and an "account" concept the app does not have.
- **`balanceCents` on `Transaction`:** `Transaction` is also returned by get, create, replace and settle, where a running balance has no meaning. It would be optional there, which is an illegal state the schema could not rule out.
- **A list-item wrapper (`{ transaction, balanceCents }`):** clean, but it breaks every current consumer of `TransactionPage.items` for a feature that is off by default.
- **A map keyed by transaction ID:** no ordering invariant, but object-valued `additionalProperties` maps are used nowhere else in the contract and are weaker in both generators. The parallel array keeps `additionalProperties: false` everywhere, and contract tests check the alignment.
- **Settled through `replaceTransaction`** (with `version`): it would make every tick a full replace carrying splits, and a tick would conflict with any concurrent edit.
- **`PATCH` on the transaction:** a partial-update path that would invite further fields outside the version rule. The sub-resource keeps the exception to one column.
- **Client-side balance from the summary and loaded pages:** violates ADR-0004, and is wrong when only some pages are loaded.
- **Storing a balance column:** every edit, delete or plan change would have to rewrite later rows. Computing on read is cheap at this scale (the month-summary EXPLAIN bounds apply).

## Consequences
- **data:** a migration adding both columns, the version-trigger exception, a DAL `setTransactionSettled`, and the running balance in the list query (EXPLAIN-checked). No new index.
- **backend:** an `updateBudget` field, one new route, `runningBalances` on the list. Contract codegen must be regenerated.
- **frontend:**
  - an owner toggle in Members & settings (read-only for members)
  - a checkbox and green settled styling on Transactions rows
  - a balance column when `runningBalances` is non-null
- **tests:**
  - a consumer test that the last balance equals the summary's `totals.expense.remainingCents`
  - page-boundary correctness
  - the null conditions
  - that settle neither takes nor bumps `version`
  - the permission matrix row
- Accessibility: settled state must not rely on colour alone; the checkbox carries it.
