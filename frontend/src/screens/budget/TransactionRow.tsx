// One transaction line. Outflows show plain amounts; inflows show "+" in the
// success colour plus the word "refund" or "income", never colour alone.
//
// Checkbook mode (ADR-0011, Transactions only): `settled` draws the row on
// the "+" button's green and `balanceCents` adds the running balance under
// the amount (CheckbookRow.tsx adds the checkbox).
import type { Category, Transaction } from "../../api/types.ts";
import { cx } from "../../components/cx.ts";
import { Money } from "../../components/Money.tsx";
import { dayLabel } from "../../lib/dates.ts";

export function describeSplits(
  t: Transaction,
  categories: readonly Category[],
): string {
  const names = t.splits.map(
    (s) =>
      categories.find((c) => c.id === s.categoryId)?.name ?? "Unknown category",
  );
  return names.length === 1 ? (names[0] ?? "") : `Split: ${names.join(", ")}`;
}

/** The row's first line: payee, else memo, else its categories. */
export function rowTitle(
  t: Transaction,
  categories: readonly Category[],
): string {
  return t.payee ?? t.memo ?? describeSplits(t, categories);
}

/**
 * Budget left after this transaction, from the server (never computed here,
 * ADR-0004). Overspent is said in words, on a tint that reads the same on a
 * plain or a settled (green) row.
 */
function RunningBalanceText({
  cents,
  settled,
}: {
  cents: number;
  settled: boolean;
}) {
  return cents < 0 ? (
    <span
      className="rounded-sm bg-danger-soft px-1.5 text-xs font-semibold whitespace-nowrap text-danger"
      data-testid="running-balance"
      data-over="true"
    >
      <Money cents={-cents} /> over
    </span>
  ) : (
    <span
      className={cx(
        "text-xs whitespace-nowrap",
        settled ? "text-on-fab" : "text-fg-muted",
      )}
      data-testid="running-balance"
    >
      <Money cents={cents} /> left
    </span>
  );
}

export function TransactionRow({
  transaction: t,
  categories,
  today,
  showDate = false,
  onOpen,
  settled = false,
  balanceCents = null,
  besideCheckbox = false,
}: {
  transaction: Transaction;
  categories: readonly Category[];
  today: string;
  showDate?: boolean;
  onOpen: (t: Transaction) => void;
  /** Checkbook mode: drawn on the settled green (CheckbookRow). */
  settled?: boolean;
  /** Checkbook mode: the running balance after this row, when the server sent one. */
  balanceCents?: number | null;
  /** Checkbook mode: a checkbox sits to the left, so the left padding is smaller. */
  besideCheckbox?: boolean;
}) {
  const inflow = t.direction === "inflow";
  const allIncome = t.splits.every(
    (s) => categories.find((c) => c.id === s.categoryId)?.kind === "income",
  );
  const categoryText = describeSplits(t, categories);
  const title = rowTitle(t, categories);
  const titleIsMemo = t.payee === null && t.memo !== null;
  const detail = [
    (t.payee ?? t.memo) ? categoryText : null,
    inflow ? (allIncome ? "income" : "refund") : null,
    showDate ? dayLabel(t.date, today) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const amount = (
    <Money
      cents={inflow ? t.amountCents : -t.amountCents}
      sign={inflow ? "always" : "never"}
      className={cx(
        "text-base font-semibold",
        balanceCents === null && "ml-auto",
        settled ? "text-on-fab" : inflow ? "text-success" : "text-fg",
      )}
    />
  );
  return (
    <button
      type="button"
      onClick={() => {
        onOpen(t);
      }}
      className={cx(
        "flex min-h-14 w-full flex-wrap items-center gap-x-3 py-2.5 text-left",
        besideCheckbox ? "pr-4 pl-1" : "px-4",
        // The page's green has no darker shade, and the ivory press tint
        // would hide the white text, so a settled row has no press tint. Its
        // focus ring is drawn inside, in the green's white, so it shows on
        // the green and not over a neighbouring row.
        settled
          ? "focus-visible:-outline-offset-4 focus-visible:outline-on-fab"
          : "active:bg-sunken",
        besideCheckbox && !settled && "focus-visible:-outline-offset-4",
      )}
      data-testid="transaction-row"
    >
      {/* Wraps, so whole names are readable; the amount moves below only where
          there's no room beside it. */}
      <span className="flex min-w-0 flex-1 basis-28 flex-col">
        <span
          className={cx(
            "text-base font-medium wrap-anywhere",
            settled ? "text-on-fab" : "text-fg",
            // A memo can be 500 characters; all of it is in the edit sheet.
            titleIsMemo && "line-clamp-3",
          )}
        >
          {title}
        </span>
        {detail ? (
          <span
            className={cx(
              "text-sm wrap-anywhere",
              settled ? "text-on-fab" : "text-fg-muted",
            )}
          >
            {detail}
          </span>
        ) : null}
      </span>
      {balanceCents === null ? (
        amount
      ) : (
        <span className="ml-auto flex flex-col items-end">
          {amount}
          <RunningBalanceText cents={balanceCents} settled={settled} />
        </span>
      )}
    </button>
  );
}
