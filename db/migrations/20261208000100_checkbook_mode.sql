-- Checkbook mode (ADR-0011, data-model.md "budgets", "transactions" and
-- "Versioning"): a per-budget switch and a per-transaction settled marker.
--
-- Expand-only: both columns have safe defaults (false / NULL), so the previous
-- release keeps working against this schema (it never selects or writes them).
--
-- The single exception to the versioning rule: an UPDATE of `transactions`
-- that changes only `settled_at` does not bump `version`. Every other update,
-- including one that changes nothing at all, still bumps it exactly as before.
-- The trigger's WHEN clause compares the whole row without `settled_at`, so a
-- column added later is covered automatically (it counts as content).
--
-- Rollback: the down section restores the unconditional trigger and drops
-- both columns. That discards every settled mark and checkbook switch; take a
-- backup first if they matter (they are not financial data and can be
-- re-entered).

-- migrate:up

ALTER TABLE budgets
  ADD COLUMN checkbook_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE transactions
  ADD COLUMN settled_at timestamptz;

DROP TRIGGER transactions_bump_version ON transactions;
CREATE TRIGGER transactions_bump_version BEFORE UPDATE ON transactions
  FOR EACH ROW
  WHEN (
    OLD.settled_at IS NOT DISTINCT FROM NEW.settled_at
    OR (to_jsonb(OLD) - 'settled_at') IS DISTINCT FROM (to_jsonb(NEW) - 'settled_at')
  )
  EXECUTE FUNCTION bump_version();

-- migrate:down

DROP TRIGGER transactions_bump_version ON transactions;
CREATE TRIGGER transactions_bump_version BEFORE UPDATE ON transactions
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE transactions DROP COLUMN settled_at;
ALTER TABLE budgets DROP COLUMN checkbook_enabled;
