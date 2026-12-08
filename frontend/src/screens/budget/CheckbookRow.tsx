// A Transactions row in checkbook mode (ADR-0011). Its own module, so React
// Aria's checkbox stays in the Transactions chunk: TransactionRow.tsx is also
// imported by the quick-add sheet, which is in the initial bundle.
import { CheckboxButton, CheckboxField } from "react-aria-components";
import type { Category, Transaction } from "../../api/types.ts";
import { cx } from "../../components/cx.ts";
import { Icon } from "../../components/Icon.tsx";
import { shortDate } from "../../lib/dates.ts";
import { formatCents } from "../../lib/money.ts";
import { rowTitle, TransactionRow } from "./TransactionRow.tsx";

/** "Settled: Corner Market, $128.50, Fri, Nov 14" (the checkbox's name). */
export function settledLabel(
  t: Transaction,
  categories: readonly Category[],
): string {
  const amount = formatCents(t.amountCents);
  return `Settled: ${rowTitle(t, categories)}, ${
    t.direction === "inflow" ? `${amount} received` : amount
  }, ${shortDate(t.date)}`;
}

/**
 * A Transactions row in checkbook mode: the settled checkbox (its own 44 px
 * control) beside the edit button. Ticked, the whole item is the "+"
 * button's green with white text; the checkbox's checked state says the same
 * without colour.
 */
export function CheckbookRow({
  transaction: t,
  categories,
  today,
  onOpen,
  balanceCents,
  onSettledChange,
}: {
  transaction: Transaction;
  categories: readonly Category[];
  today: string;
  onOpen: (t: Transaction) => void;
  balanceCents: number | null;
  onSettledChange: (t: Transaction, settled: boolean) => void;
}) {
  const settled = t.settled;
  return (
    <div
      className={cx("flex", settled ? "bg-fab text-on-fab" : "text-fg")}
      data-testid="checkbook-row"
      data-settled={settled ? "true" : "false"}
    >
      <CheckboxField
        isSelected={settled}
        onChange={(next) => {
          onSettledChange(t, next);
        }}
        aria-label={settledLabel(t, categories)}
        // A flex box, so the checkbox's target is the row's full height.
        className="flex shrink-0"
      >
        <CheckboxButton
          className={cx(
            // 44 px wide past the left padding: the whole strip is the target.
            "group flex min-h-touch w-13 cursor-pointer items-center justify-center pl-2",
            "data-[focus-visible]:-outline-offset-2",
            settled && "data-[focus-visible]:outline-on-fab",
          )}
          data-testid="settled-checkbox"
        >
          <span
            className={cx(
              "flex size-6 items-center justify-center rounded-sm border-2 transition-transform group-data-[pressed]:scale-90",
              settled
                ? "border-on-fab bg-on-fab text-fab"
                : "border-line-strong bg-surface",
            )}
          >
            {settled ? <Icon name="check" size={18} strokeWidth={3} /> : null}
          </span>
        </CheckboxButton>
      </CheckboxField>
      <div className="min-w-0 flex-1">
        <TransactionRow
          transaction={t}
          categories={categories}
          today={today}
          onOpen={onOpen}
          settled={settled}
          balanceCents={balanceCents}
          besideCheckbox
        />
      </div>
    </div>
  );
}
