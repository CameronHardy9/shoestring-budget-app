// Checkbook mode (ADR-0011, api.openapi.yaml setTransactionSettled,
// TransactionPage.runningBalances, Budget.checkbookEnabled; data-model.md
// "Derived values → Running balance"), against the real backend and Postgres.
//   - The running balance is checked against an independent model written
//     here from the ADR, and its newest value against the month summary
//     (ADR-0004), on a month with every awkward case.
//   - Balances do not depend on paging; they are present exactly when the
//     ADR says, and null (present, not omitted) otherwise.
//   - The settled tick: member allowed, versionless (no version, updatedAt or
//     updatedByUserId change), absolute (repeats are harmless, the first
//     settled time is kept), allowed with the mode off, 404 for deleted or
//     other budgets' transactions, kept across edits and toggles.
// Failures here belong to backend-engineer (routes, mappers) or data-engineer
// (the running-balance statement, the version trigger), as each message says.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BudgetScope } from "@shoestring/db";
import {
  archiveCategory,
  createCategory,
  createTransaction,
  setPlan,
} from "../support/factories.ts";
import type { TxSpec } from "../support/factories.ts";
import { codeOf } from "../support/http.ts";
import type { ApiClient, ApiResponse, Query } from "../support/http.ts";
import { advanceClock, MINUTE, now } from "../support/hooks.ts";
import { adminQuery } from "../support/db-locks.ts";
import { dal } from "../support/dal.ts";
import type { World } from "../support/world.ts";
import { seedWorld } from "../support/world.ts";

interface Tx {
  id: string;
  date: string;
  settled: boolean;
  version: number;
  updatedAt: string;
  updatedByUserId: string | null;
  createdByUserId: string | null;
  amountCents: number;
  payee: string | null;
  splits: { categoryId: string; amountCents: number }[];
}
interface Balance {
  transactionId: string;
  balanceCents: number;
}
interface Page {
  items: Tx[];
  nextCursor: string | null;
  runningBalances: Balance[] | null;
}
interface Budget {
  id: string;
  checkbookEnabled: boolean;
  version: number;
}
interface MonthSummary {
  totals: { expense: { plannedCents: number; remainingCents: number } };
}

const MONTH = "2026-11";
const DATA_OWNER = "(owner: data-engineer, running-balance statement)";
const API_OWNER = "(owner: backend-engineer)";

function ok<T>(res: ApiResponse<T>, status = 200): T {
  expect(res.status, `${res.describe} ${res.text.slice(0, 300)}`).toBe(status);
  return res.body;
}

async function enableCheckbook(scope: BudgetScope): Promise<void> {
  const b = await dal().budgets.getBudget(scope);
  await dal().budgets.updateBudget(scope, {
    checkbookEnabled: true,
    version: b.version,
  });
}

const txPath = (w: World, id: string) =>
  `/budgets/${w.budget.id}/transactions/${id}`;
const settle = (c: ApiClient, w: World, id: string, settled: boolean) =>
  c.put<Tx>(`${txPath(w, id)}/settled`, { settled });
const list = (c: ApiClient, w: World, query: Query) =>
  c.get<Page>(`/budgets/${w.budget.id}/transactions`, {
    query,
  });

interface Spec extends TxSpec {
  /** Category names per split (resolved to IDs by month()). */
  parts: [string, number][];
}

/**
 * November 2026 with every case the ADR names, plus an oracle for it:
 *   - plans: Groceries 500.00, Dining 200.00, Salary 4000.00 (starter) and an
 *     ARCHIVED expense category "Old hobby" with a 30.00 plan entry;
 *   - a Dining refund (50.00) bigger than the month's Dining spending (10.00);
 *   - an outflow split across an expense and an income category (only the
 *     expense part counts), and an inflow split the same way;
 *   - an income-only row, whose balance is the previous row's;
 *   - unplanned spending in a category with no plan entry (counts, P doesn't);
 *   - several rows on one date (order by id), a soft-deleted row and an
 *     October row (both excluded), and the world's own Groceries 12.34 today.
 * Returns the model's balance per transaction ID.
 */
async function month(w: World): Promise<{
  expected: Map<string, number>;
  chronological: string[];
  planned: number;
}> {
  const s = w.budget.scope;
  const cats: Record<string, { id: string; kind: "expense" | "income" }> = {
    Groceries: { id: w.budget.categories.Groceries!, kind: "expense" },
    Dining: { id: w.budget.categories.Dining!, kind: "expense" },
    Salary: { id: w.budget.categories.Salary!, kind: "income" },
    "Old hobby": { id: await createCategory(s, "Old hobby"), kind: "expense" },
    Unplanned: { id: await createCategory(s, "Unplanned"), kind: "expense" },
  };
  await setPlan(s, MONTH, cats["Old hobby"]!.id, 3_000);

  const specs: Spec[] = [
    { date: "2026-11-01", parts: [["Old hobby", 2_000]], payee: "Paint" },
    { date: "2026-11-02", parts: [["Dining", 1_000]], payee: "Cafe" },
    {
      date: "2026-11-03",
      direction: "inflow",
      parts: [["Dining", 5_000]],
      payee: "Cafe refund",
    },
    {
      date: "2026-11-03",
      parts: [
        ["Groceries", 6_000],
        ["Salary", 4_000],
      ],
      payee: "Split out",
    },
    {
      date: "2026-11-03",
      direction: "inflow",
      parts: [["Salary", 380_000]],
      payee: "Payroll",
    },
    {
      date: "2026-11-05",
      direction: "inflow",
      parts: [
        ["Groceries", 700],
        ["Salary", 300],
      ],
      payee: "Split in",
    },
    { date: "2026-11-06", parts: [["Unplanned", 80_000]], payee: "Big buy" },
    { date: "2026-11-30", parts: [["Groceries", 2_500]], payee: "Month end" },
  ];
  const created: { id: string; date: string; net: number }[] = [
    // The world's transaction: Groceries 12.34 outflow, today (2026-11-16).
    { id: w.tx.id, date: w.tx.date, net: 1_234 },
  ];
  for (const spec of specs) {
    const splits = spec.parts.map(([name, amountCents]) => ({
      categoryId: cats[name]!.id,
      amountCents,
    }));
    const t = await createTransaction(s, { ...spec, splits });
    const sign = (spec.direction ?? "outflow") === "outflow" ? 1 : -1;
    const net = spec.parts
      .filter(([name]) => cats[name]!.kind === "expense")
      .reduce((a, [, cents]) => a + sign * cents, 0);
    created.push({ id: t.id, date: spec.date, net });
  }
  // Excluded: a soft-deleted row and another month's row.
  const gone = await createTransaction(s, {
    date: "2026-11-04",
    categoryId: cats.Groceries!.id,
    amountCents: 99_900,
  });
  await dal().transactions.deleteTransaction(s, gone.id, gone.version);
  await createTransaction(s, {
    date: "2026-10-31",
    categoryId: cats.Groceries!.id,
    amountCents: 88_800,
  });
  await archiveCategory(s, cats["Old hobby"]!.id);

  // P: expense plan entries for the month, archived included.
  const planned = 50_000 + 20_000 + 3_000;
  created.sort((a, b) =>
    a.date === b.date ? (a.id < b.id ? -1 : 1) : a.date < b.date ? -1 : 1,
  );
  const expected = new Map<string, number>();
  let spent = 0;
  for (const t of created) {
    spent += t.net;
    expected.set(t.id, planned - spent);
  }
  return { expected, chronological: created.map((t) => t.id), planned };
}

function expectAligned(page: Page): Balance[] {
  expect(
    page.runningBalances,
    `runningBalances must be an array here ${API_OWNER}`,
  ).not.toBeNull();
  const balances = page.runningBalances!;
  expect(
    balances.map((b) => b.transactionId),
    `runningBalances[i].transactionId === items[i].id ${API_OWNER}`,
  ).toEqual(page.items.map((t) => t.id));
  return balances;
}

describe("running balance (ADR-0011 §4-5)", () => {
  it("every balance matches the model, and the newest equals the summary's totals.expense.remainingCents (refund > spending, expense+income split, archived planned category, income-only row)", async () => {
    const w = await seedWorld();
    const { expected, chronological, planned } = await month(w);
    await enableCheckbook(w.budget.scope);

    const page = ok(
      await list(w.member.client, w, { month: MONTH, limit: 100 }),
    );
    expect(page.nextCursor).toBeNull();
    // Newest first: the exact reverse of chronological (date, id) order.
    expect(page.items.map((t) => t.id)).toEqual([...chronological].reverse());
    const balances = expectAligned(page);
    expect(
      Object.fromEntries(
        balances.map((b) => [b.transactionId, b.balanceCents]),
      ),
      `balance(t) = P - Σ expense net up to t ${DATA_OWNER}`,
    ).toEqual(Object.fromEntries(expected));

    const summary = ok(
      await w.member.client.get<MonthSummary>(
        `/budgets/${w.budget.id}/months/${MONTH}/summary`,
      ),
    );
    expect(summary.totals.expense.plannedCents).toBe(planned);
    expect(
      balances[0]!.balanceCents,
      `newest balance vs summary totals.expense.remainingCents ${DATA_OWNER}`,
    ).toBe(summary.totals.expense.remainingCents);

    // The income-only row (Payroll) shows the previous row's balance.
    const at = (payee: string) => {
      const i = page.items.findIndex((t) => t.payee === payee);
      return {
        here: balances[i]!.balanceCents,
        before: balances[i + 1]!.balanceCents,
      };
    };
    const payroll = at("Payroll");
    expect(
      payroll.here,
      "an income-only row leaves the balance unchanged",
    ).toBe(payroll.before);
    // The refund raises it; the big unplanned buy takes it negative (overspent).
    const refund = at("Cafe refund");
    expect(refund.here - refund.before).toBe(5_000);
    expect(at("Big buy").here).toBeLessThan(0);
  });

  it("with limit 2 every page (page 2's first item included) has the same balances as one big page", async () => {
    const w = await seedWorld();
    await month(w);
    await enableCheckbook(w.budget.scope);
    const big = ok(await list(w.owner.client, w, { month: MONTH, limit: 100 }));
    const truth = expectAligned(big);

    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const query: Query = { month: MONTH, limit: 2 };
      if (cursor) query.cursor = cursor;
      const p = ok(await list(w.owner.client, w, query));
      pages.push(p);
      cursor = p.nextCursor;
    } while (cursor && pages.length < 20);
    expect(pages.length).toBe(Math.ceil(truth.length / 2));
    for (const p of pages) {
      expect(p.items.length).toBeLessThanOrEqual(2);
      expectAligned(p);
    }
    expect(
      pages[1]!.runningBalances![0],
      `page 2's first balance is computed over the whole month, not the page ${DATA_OWNER}`,
    ).toEqual(truth[2]);
    expect(pages.flatMap((p) => p.runningBalances!)).toEqual(truth);
  });

  it("runningBalances is null (present, not omitted) with the mode off, without month, or with categoryId; [] for an empty month", async () => {
    const w = await seedWorld();
    await month(w);
    const nullIn = async (query: Query, why: string) => {
      const res = await list(w.owner.client, w, query);
      const body = ok(res);
      expect(
        Object.hasOwn(body, "runningBalances") && body.runningBalances === null,
        `${why}: runningBalances must be present and null ${API_OWNER}; got ${res.text.slice(0, 120)}`,
      ).toBe(true);
    };
    await nullIn({ month: MONTH }, "checkbook mode off");

    await enableCheckbook(w.budget.scope);
    await nullIn({}, "no month");
    await nullIn({ limit: 5 }, "no month, with limit");
    await nullIn(
      { month: MONTH, categoryId: w.budget.categories.Groceries! },
      "month with categoryId",
    );
    await nullIn(
      { categoryId: w.budget.categories.Dining! },
      "categoryId without month",
    );
    // A categoryId that is not this budget's is an empty page, still null.
    await nullIn(
      { month: MONTH, categoryId: w.outsiderBudget.categories.Groceries! },
      "another budget's categoryId",
    );
    // Control: the same month without a category filter has balances.
    expectAligned(ok(await list(w.owner.client, w, { month: MONTH })));
    expect(
      ok(await list(w.owner.client, w, { month: "2026-12" })).runningBalances,
    ).toEqual([]);
  });

  it("settling never changes a balance", async () => {
    const w = await seedWorld();
    await month(w);
    await enableCheckbook(w.budget.scope);
    const before = ok(await list(w.owner.client, w, { month: MONTH }));
    for (const t of before.items.slice(0, 4))
      ok(await settle(w.member.client, w, t.id, true));
    const after = ok(await list(w.owner.client, w, { month: MONTH }));
    expect(after.runningBalances).toEqual(before.runningBalances);
    expect(after.items.slice(0, 4).map((t) => t.settled)).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });
});

describe("checkbook mode switch (ADR-0011 §1, auth.md §12-13)", () => {
  it("is off for a new budget; the owner turns it on (bumps version); the member sees it and cannot change it (403 FORBIDDEN)", async () => {
    const w = await seedWorld();
    const path = `/budgets/${w.budget.id}`;
    const start = ok(await w.owner.client.get<Budget>(path));
    expect(start.checkbookEnabled).toBe(false);

    const on = ok(
      await w.owner.client.patch<Budget>(path, {
        checkbookEnabled: true,
        version: start.version,
      }),
    );
    expect(on).toMatchObject({
      checkbookEnabled: true,
      version: start.version + 1,
    });
    const seen = ok(await w.member.client.get<Budget>(path));
    expect(seen.checkbookEnabled).toBe(true);
    const listed = ok(
      await w.member.client.get<{ items: Budget[] }>("/budgets"),
    );
    expect(listed.items.find((b) => b.id === w.budget.id)).toMatchObject({
      checkbookEnabled: true,
    });

    const denied = await w.member.client.patch(path, {
      checkbookEnabled: false,
      version: on.version,
    });
    expect([denied.status, codeOf(denied)]).toEqual([403, "FORBIDDEN"]);
    expect(ok(await w.owner.client.get<Budget>(path))).toMatchObject({
      checkbookEnabled: true,
      version: on.version,
    });
  });

  it("switching it off and on again keeps every settled tick", async () => {
    const w = await seedWorld();
    const path = `/budgets/${w.budget.id}`;
    ok(await settle(w.member.client, w, w.tx.id, true));
    let b = ok(await w.owner.client.get<Budget>(path));
    for (const value of [true, false, true]) {
      b = ok(
        await w.owner.client.patch<Budget>(path, {
          checkbookEnabled: value,
          version: b.version,
        }),
      );
      expect(b.checkbookEnabled).toBe(value);
      expect(ok(await w.owner.client.get<Tx>(txPath(w, w.tx.id))).settled).toBe(
        true,
      );
    }
  });
});

describe("PUT …/transactions/{t}/settled (ADR-0011 §2-3)", () => {
  it("a member settles and unsettles; version, updatedAt and updatedByUserId never change", async () => {
    const w = await seedWorld();
    await enableCheckbook(w.budget.scope);
    const before = ok(await w.owner.client.get<Tx>(txPath(w, w.tx.id)));
    expect(before.settled).toBe(false);
    const unchanged = {
      version: before.version,
      updatedAt: before.updatedAt,
      updatedByUserId: before.updatedByUserId,
    };
    await advanceClock(5 * MINUTE);

    const settled = ok(await settle(w.member.client, w, w.tx.id, true));
    expect(settled).toEqual({ ...before, settled: true });
    expect(ok(await w.owner.client.get<Tx>(txPath(w, w.tx.id)))).toMatchObject({
      settled: true,
      ...unchanged,
    });

    const unsettled = ok(await settle(w.member.client, w, w.tx.id, false));
    expect(unsettled).toEqual({ ...before, settled: false });
    const rows = await adminQuery<{ settled_at: Date | null; version: number }>(
      "select settled_at, version from transactions where id = $1",
      [w.tx.id],
    );
    expect(rows[0]).toEqual({ settled_at: null, version: before.version });
  });

  it("repeating a settle is harmless and keeps the first settled time (also when two arrive at once)", async () => {
    const w = await seedWorld();
    const first = ok(await settle(w.member.client, w, w.tx.id, true));
    const settledAt = async () =>
      (
        await adminQuery<{ settled_at: Date | null }>(
          "select settled_at from transactions where id = $1",
          [w.tx.id],
        )
      )[0]!.settled_at;
    const at = await settledAt();
    expect(at?.toISOString(), "settled_at comes from the app clock").toBe(
      now().toISOString(),
    );

    await advanceClock(MINUTE);
    const again = ok(await settle(w.owner.client, w, w.tx.id, true));
    expect(again).toEqual(first);
    const [a, b] = await Promise.all([
      settle(w.member.client, w, w.tx.id, true),
      settle(w.owner.client, w, w.tx.id, true),
    ]);
    expect(ok(a)).toEqual(first);
    expect(ok(b)).toEqual(first);
    expect((await settledAt())?.toISOString()).toBe(at?.toISOString());

    // Unsettling twice is harmless too.
    ok(await settle(w.member.client, w, w.tx.id, false));
    const off = ok(await settle(w.member.client, w, w.tx.id, false));
    expect(off).toEqual({ ...first, settled: false });
  });

  it("works while checkbook mode is off (the world's budget has it off)", async () => {
    const w = await seedWorld();
    expect(
      (await dal().budgets.getBudget(w.budget.scope)).checkbookEnabled,
    ).toBe(false);
    expect(ok(await settle(w.member.client, w, w.tx.id, true)).settled).toBe(
      true,
    );
    expect(ok(await w.owner.client.get<Tx>(txPath(w, w.tx.id))).settled).toBe(
      true,
    );
  });

  it("a soft-deleted transaction, another budget's transaction or an unknown ID is 404 NOT_FOUND, and nothing changes", async () => {
    const w = await seedWorld();
    const notFound = (res: ApiResponse) =>
      expect([res.status, codeOf(res)], res.describe).toEqual([
        404,
        "NOT_FOUND",
      ]);

    const gone = await createTransaction(w.budget.scope, {
      date: w.today,
      categoryId: w.budget.categories.Dining!,
    });
    await dal().transactions.deleteTransaction(
      w.budget.scope,
      gone.id,
      gone.version,
    );
    notFound(await settle(w.owner.client, w, gone.id, true));

    const theirs = await createTransaction(w.outsiderBudget.scope, {
      date: w.today,
      categoryId: w.outsiderBudget.categories.Groceries!,
    });
    // Our budget's path with their transaction ID.
    notFound(await settle(w.owner.client, w, theirs.id, true));
    notFound(await settle(w.member.client, w, theirs.id, true));
    notFound(
      await settle(
        w.owner.client,
        w,
        "0190a0a0-0000-7000-8000-00000000abcd",
        true,
      ),
    );
    const rows = await adminQuery<{ id: string; settled_at: Date | null }>(
      "select id, settled_at from transactions where id = any($1::uuid[])",
      [[gone.id, theirs.id]],
    );
    expect(rows.map((r) => r.settled_at)).toEqual([null, null]);
  });

  it("an edit with the version read before the tick succeeds and keeps settled", async () => {
    const w = await seedWorld();
    const before = ok(await w.owner.client.get<Tx>(txPath(w, w.tx.id)));
    ok(await settle(w.member.client, w, w.tx.id, true));
    const replaced = ok(
      await w.owner.client.put<Tx>(txPath(w, w.tx.id), {
        date: w.today,
        direction: "outflow",
        amountCents: 2_000,
        payee: "Corner shop",
        memo: "Edited after the tick",
        splits: [
          { categoryId: w.budget.categories.Groceries!, amountCents: 2_000 },
        ],
        version: before.version,
      }),
    );
    expect(replaced).toMatchObject({
      settled: true,
      amountCents: 2_000,
      version: before.version + 1,
    });
  });

  it("a new transaction starts unsettled", async () => {
    const w = await seedWorld();
    await enableCheckbook(w.budget.scope);
    const created = ok(
      await w.member.client.post<Tx>(
        `/budgets/${w.budget.id}/transactions`,
        {
          date: w.today,
          direction: "outflow",
          amountCents: 500,
          payee: "Kiosk",
          splits: [
            { categoryId: w.budget.categories.Dining!, amountCents: 500 },
          ],
        },
        { idempotencyKey: randomUUID() },
      ),
      201,
    );
    expect(created.settled).toBe(false);
  });
});
