// Checkbook mode (ADR-0011): the budget switch, the settled marker (the one
// exception to the versioning rule) and the running balance in the list.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  RunningBalanceRecord,
  TransactionPage,
  TransactionRecord,
} from "../records.ts";
import type { BudgetScope } from "../scope.ts";
import type { BudgetFixture } from "../test-support/fixtures.ts";
import {
  addMember,
  expectDalError,
  newBudget,
  newUser,
} from "../test-support/fixtures.ts";
import { useTestDb } from "../test-support/harness.ts";

const t = useTestDb();

async function settledAt(id: string): Promise<Date | null> {
  const r = await t.admin.query<{ settled_at: Date | null }>(
    "select settled_at from transactions where id = $1",
    [id],
  );
  return r.rows[0]?.settled_at ?? null;
}

async function versionOf(id: string): Promise<number> {
  const r = await t.admin.query<{ version: number }>(
    "select version from transactions where id = $1",
    [id],
  );
  return r.rows[0]?.version ?? -1;
}

describe("budgets.checkbookEnabled", () => {
  it("is false for a new budget; only the owner switches it, bumping the budget version", async () => {
    const owner = await newUser(t.dal);
    const f = await newBudget(t.dal, owner.userId);
    expect(f.budget.checkbookEnabled).toBe(false);
    const member = await newUser(t.dal);
    const ms = await addMember(t.dal, f.scope, member);

    await expectDalError(
      t.dal.budgets.updateBudget(ms, { checkbookEnabled: true, version: 1 }),
      "FORBIDDEN",
    );
    const on = await t.dal.budgets.updateBudget(f.scope, {
      checkbookEnabled: true,
      version: 1,
    });
    expect(on).toMatchObject({
      checkbookEnabled: true,
      version: 2,
      name: "Household",
    });
    await expectDalError(
      t.dal.budgets.updateBudget(f.scope, {
        checkbookEnabled: false,
        version: 1,
      }),
      "VERSION_CONFLICT",
    );
    // Members read it on every Budget.
    expect((await t.dal.budgets.getBudget(ms)).checkbookEnabled).toBe(true);
    expect(
      (await t.dal.budgets.listBudgetsForUser(member.userId)).find(
        (b) => b.id === f.budget.id,
      )?.checkbookEnabled,
    ).toBe(true);
    // A rename leaves it alone.
    const renamed = await t.dal.budgets.updateBudget(f.scope, {
      name: "Renamed",
      version: 2,
    });
    expect(renamed).toMatchObject({ checkbookEnabled: true, version: 3 });
  });

  it("switching it off keeps every transaction's settled state", async () => {
    const owner = await newUser(t.dal);
    const f = await newBudget(t.dal, owner.userId);
    const { value: tx } = await t.dal.transactions.createTransaction(f.scope, {
      date: "2026-11-02",
      direction: "outflow",
      amountCents: 500,
      splits: [{ categoryId: f.categories.Groceries ?? "", amountCents: 500 }],
    });
    await t.dal.budgets.updateBudget(f.scope, {
      checkbookEnabled: true,
      version: 1,
    });
    await t.dal.transactions.setTransactionSettled(f.scope, tx.id, true);
    const before = await settledAt(tx.id);
    await t.dal.budgets.updateBudget(f.scope, {
      checkbookEnabled: false,
      version: 2,
    });
    expect(await settledAt(tx.id)).toEqual(before);
    expect(
      (await t.dal.transactions.getTransaction(f.scope, tx.id)).settled,
    ).toBe(true);
  });
});

describe("setTransactionSettled", () => {
  let f: BudgetFixture;
  let memberScope: BudgetScope;
  let ownerId: string;

  beforeAll(async () => {
    ownerId = (await newUser(t.dal)).userId;
    f = await newBudget(t.dal, ownerId);
    memberScope = await addMember(t.dal, f.scope, await newUser(t.dal));
  });

  const create = async (date = "2026-11-05"): Promise<TransactionRecord> =>
    (
      await t.dal.transactions.createTransaction(f.scope, {
        date,
        direction: "outflow",
        amountCents: 700,
        splits: [
          { categoryId: f.categories.Groceries ?? "", amountCents: 700 },
        ],
      })
    ).value;

  it("sets the absolute state without touching version, updatedAt or updatedByUserId", async () => {
    const tx = await create();
    expect(tx.settled).toBe(false);

    t.clock.advance(60_000);
    const settleTime = t.clock.clock();
    const s1 = await t.dal.transactions.setTransactionSettled(
      memberScope,
      tx.id,
      true,
    );
    expect(s1.settled).toBe(true);
    expect(s1.version).toBe(tx.version);
    expect(s1.updatedAt).toEqual(tx.updatedAt);
    expect(s1.updatedByUserId).toBe(ownerId);
    expect(await settledAt(tx.id)).toEqual(settleTime);

    // Re-settling is harmless and keeps the first settled time.
    t.clock.advance(60_000);
    const s2 = await t.dal.transactions.setTransactionSettled(
      f.scope,
      tx.id,
      true,
    );
    expect(s2).toEqual(s1);
    expect(await settledAt(tx.id)).toEqual(settleTime);
    expect(await versionOf(tx.id)).toBe(tx.version);

    const u1 = await t.dal.transactions.setTransactionSettled(
      f.scope,
      tx.id,
      false,
    );
    expect(u1).toEqual({ ...s1, settled: false });
    expect(await settledAt(tx.id)).toBeNull();
    const u2 = await t.dal.transactions.setTransactionSettled(
      f.scope,
      tx.id,
      false,
    );
    expect(u2).toEqual(u1);
    expect(await versionOf(tx.id)).toBe(tx.version);
  });

  it("never causes VERSION_CONFLICT for an edit in progress, and the edit keeps the settled state", async () => {
    const tx = await create();
    // A co-member's edit sheet holds tx.version while the owner ticks it.
    await t.dal.transactions.setTransactionSettled(f.scope, tx.id, true);
    const settled = await settledAt(tx.id);
    t.clock.advance(60_000);
    const edited = await t.dal.transactions.replaceTransaction(
      memberScope,
      tx.id,
      {
        date: tx.date,
        direction: "outflow",
        amountCents: 900,
        splits: [{ categoryId: f.categories.Dining ?? "", amountCents: 900 }],
        version: tx.version,
      },
    );
    expect(edited).toMatchObject({
      settled: true,
      version: tx.version + 1,
      amountCents: 900,
    });
    expect(await settledAt(tx.id)).toEqual(settled);
  });

  it("is NOT_FOUND for a soft-deleted, missing or malformed id, and changes nothing", async () => {
    const tx = await create();
    await t.dal.transactions.deleteTransaction(f.scope, tx.id, tx.version);
    await expectDalError(
      t.dal.transactions.setTransactionSettled(f.scope, tx.id, true),
      "NOT_FOUND",
    );
    expect(await settledAt(tx.id)).toBeNull();
    await expectDalError(
      t.dal.transactions.setTransactionSettled(f.scope, randomUUID(), true),
      "NOT_FOUND",
    );
    await expectDalError(
      t.dal.transactions.setTransactionSettled(f.scope, "nope", false),
      "NOT_FOUND",
    );
    await expect(
      t.dal.transactions.setTransactionSettled(
        f.scope,
        tx.id,
        "true" as unknown as boolean,
      ),
    ).rejects.toThrow(TypeError);
  });

  it("concurrent settles agree on one settled time and never bump the version", async () => {
    const tx = await create();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        t.dal.transactions.setTransactionSettled(f.scope, tx.id, true),
      ),
    );
    expect(results.every((r) => r.settled && r.version === tx.version)).toBe(
      true,
    );
    expect(await versionOf(tx.id)).toBe(tx.version);
  });
});

describe("transactions version trigger (app role, raw SQL)", () => {
  let f: BudgetFixture;
  beforeAll(async () => {
    f = await newBudget(t.dal, (await newUser(t.dal)).userId);
  });

  it("skips only updates that change settled_at and nothing else", async () => {
    const { value: tx } = await t.dal.transactions.createTransaction(f.scope, {
      date: "2026-11-06",
      direction: "outflow",
      amountCents: 10,
      splits: [{ categoryId: f.categories.Groceries ?? "", amountCents: 10 }],
    });
    const run = (q: string) => t.app.query(q, [tx.id]);

    await run("update transactions set settled_at = now() where id = $1");
    expect(await versionOf(tx.id)).toBe(1);
    await run("update transactions set settled_at = null where id = $1");
    expect(await versionOf(tx.id)).toBe(1);
    // settled_at unchanged: an ordinary (no-op) update, which still bumps.
    await run("update transactions set settled_at = settled_at where id = $1");
    expect(await versionOf(tx.id)).toBe(2);
    // settled_at plus content: bumps.
    await run(
      "update transactions set settled_at = now(), memo = 'x' where id = $1",
    );
    expect(await versionOf(tx.id)).toBe(3);
    // settled_at plus updated_at: bumps (updated_at is content metadata).
    await run(
      "update transactions set settled_at = null, updated_at = now() where id = $1",
    );
    expect(await versionOf(tx.id)).toBe(4);
    // A forged version alongside a settled change is still overridden.
    await run(
      "update transactions set settled_at = now(), version = 99 where id = $1",
    );
    expect(await versionOf(tx.id)).toBe(5);
    await run("update transactions set version = 1 where id = $1");
    expect(await versionOf(tx.id)).toBe(6);
  });

  it("budgets keep the unconditional bump", async () => {
    await t.app.query(
      "update budgets set checkbook_enabled = true where id = $1",
      [f.budget.id],
    );
    expect((await t.dal.budgets.getBudget(f.scope)).version).toBe(2);
  });
});

// A seed-like month for the running balance (data-model.md "Running
// balance"): refunds bigger than spending, a split across expense and income,
// an archived category with a plan entry, income-only rows, a soft-deleted
// row, same-day ties and neighbours in other months.
describe("running balance", () => {
  let f: BudgetFixture;
  let gym: string;
  const cat = (name: string) => f.categories[name] ?? "";
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const { userId } = await newUser(t.dal);
    f = await newBudget(t.dal, userId, [
      { name: "Groceries", kind: "expense", plannedCents: 50_000 },
      { name: "Dining", kind: "expense", plannedCents: 20_000 },
      { name: "Transport", kind: "expense" }, // unplanned
      { name: "Salary", kind: "income", plannedCents: 400_000 },
    ]);
    const g = await t.dal.categories.createCategory(f.scope, {
      name: "Gym",
      kind: "expense",
    });
    gym = g.id;
    await t.dal.plans.putPlanEntry(f.scope, "2026-11", gym, {
      amountCents: 4_000,
      version: null,
    });
    // Planned in another month only: must not count.
    await t.dal.plans.putPlanEntry(f.scope, "2026-12", cat("Groceries"), {
      amountCents: 1,
      version: null,
    });

    const add = async (
      key: string,
      date: string,
      direction: "outflow" | "inflow",
      splits: [string, number][],
    ) => {
      const { value } = await t.dal.transactions.createTransaction(f.scope, {
        date,
        direction,
        amountCents: splits.reduce((a, [, c]) => a + c, 0),
        splits: splits.map(([categoryId, amountCents]) => ({
          categoryId,
          amountCents,
        })),
      });
      ids[key] = value.id;
      return value;
    };
    // Created out of date order on purpose: the balance follows (date, id).
    await add("oct", "2026-10-31", "outflow", [[cat("Groceries"), 99_999]]);
    await add("dec", "2026-12-01", "outflow", [[cat("Groceries"), 88_888]]);
    await add("rent2", "2026-11-01", "outflow", [[cat("Dining"), 1_500]]);
    await add("gym", "2026-11-04", "outflow", [[gym, 4_000]]);
    await add("groc1", "2026-11-01", "outflow", [[cat("Groceries"), 3_000]]);
    await add("bus", "2026-11-02", "outflow", [[cat("Transport"), 2_000]]);
    await add("refund", "2026-11-03", "inflow", [[cat("Transport"), 9_500]]);
    await add("mixed", "2026-11-05", "outflow", [
      [cat("Groceries"), 4_000],
      [cat("Salary"), 1_000],
    ]);
    await add("pay", "2026-11-10", "inflow", [[cat("Salary"), 260_000]]);
    await add("mixedIn", "2026-11-11", "inflow", [
      [cat("Salary"), 7_000],
      [cat("Groceries"), 3_000],
    ]);
    const typo = await add("typo", "2026-11-12", "outflow", [
      [cat("Groceries"), 77_777],
    ]);
    await t.dal.transactions.deleteTransaction(f.scope, typo.id, typo.version);
    await add("late", "2026-11-30", "outflow", [[cat("Dining"), 6_000]]);
    // Archive Gym after its use: its plan entry still counts.
    const g2 = await t.dal.categories.getCategory(f.scope, gym);
    await t.dal.categories.updateCategory(f.scope, gym, {
      archived: true,
      version: g2.version,
    });
  });

  const list = (limit: number, after?: TransactionPage["next"]) =>
    t.dal.transactions.listTransactions(f.scope, {
      month: "2026-11",
      limit,
      after: after ?? undefined,
      runningBalances: true,
    });

  const byKey = (balances: RunningBalanceRecord[]): Record<string, number> => {
    const keyOf = new Map(Object.entries(ids).map(([k, v]) => [v, k]));
    return Object.fromEntries(
      balances.map((b): [string, number] => [
        keyOf.get(b.transactionId) ?? b.transactionId,
        b.balanceCents,
      ]),
    );
  };

  it("follows data-model.md exactly", async () => {
    const page = await list(100);
    expect(page.next).toBeNull();
    const balances = page.runningBalances ?? [];
    expect(balances.map((b) => b.transactionId)).toEqual(
      page.items.map((x) => x.id),
    );
    // P = 50,000 + 20,000 + 4,000 (archived Gym) = 74,000. Oldest first:
    // groc1 and rent2 share 11-01 and tie-break by id (groc1 was created
    // later, so it has the larger UUIDv7 and comes second).
    expect(byKey(balances)).toEqual({
      rent2: 74_000 - 1_500, // 72,500
      groc1: 72_500 - 3_000, // 69,500
      bus: 69_500 - 2_000, // 67,500
      refund: 67_500 + 9_500, // 77,000: refund larger than the spending
      gym: 77_000 - 4_000, // 73,000
      mixed: 73_000 - 4_000, // 69,000: the Salary part counts 0
      pay: 69_000, // income only: unchanged
      mixedIn: 69_000 + 3_000, // 72,000: Groceries refund part only
      late: 72_000 - 6_000, // 66,000
    });
    // Newest first, same order as the plain list.
    const plain = await t.dal.transactions.listTransactions(f.scope, {
      month: "2026-11",
      limit: 100,
    });
    expect(plain.runningBalances).toBeNull();
    expect(page.items).toEqual(plain.items);
  });

  it("the newest transaction's balance equals the month summary's expense remainingCents", async () => {
    const page = await list(1);
    const summary = await t.dal.summary.getMonthSummary(f.scope, "2026-11");
    expect(page.runningBalances?.[0]?.balanceCents).toBe(
      summary.totals.expense.remainingCents,
    );
    expect(summary.totals.expense.plannedCents).toBe(74_000);
  });

  it("every page is right on its own, including the first item of a later page", async () => {
    const full = (await list(100)).runningBalances ?? [];
    const paged: RunningBalanceRecord[] = [];
    let next: TransactionPage["next"] = null;
    let pages = 0;
    do {
      const p = await list(2, next);
      expect(p.runningBalances?.map((b) => b.transactionId)).toEqual(
        p.items.map((x) => x.id),
      );
      paged.push(...(p.runningBalances ?? []));
      next = p.next;
      pages++;
    } while (next);
    expect(pages).toBe(5);
    expect(paged).toEqual(full);
  });

  it("settling changes no balance", async () => {
    const before = (await list(100)).runningBalances;
    await t.dal.transactions.setTransactionSettled(
      f.scope,
      ids.refund ?? "",
      true,
    );
    expect((await list(100)).runningBalances).toEqual(before);
  });

  it("is an empty array for an empty month; P alone has no row to show", async () => {
    const p = await t.dal.transactions.listTransactions(f.scope, {
      month: "2027-03",
      runningBalances: true,
    });
    expect(p).toEqual({ items: [], next: null, runningBalances: [] });
  });

  it("goes negative without a plan (overspent)", async () => {
    const p = await t.dal.transactions.listTransactions(f.scope, {
      month: "2026-10",
      runningBalances: true,
    });
    expect(p.runningBalances).toEqual([
      { transactionId: ids.oct, balanceCents: -99_999 },
    ]);
  });

  it("is computed only when asked, with a month and without a category filter", async () => {
    expect(
      (await t.dal.transactions.listTransactions(f.scope, { month: "2026-11" }))
        .runningBalances,
    ).toBeNull();
    await expect(
      t.dal.transactions.listTransactions(f.scope, { runningBalances: true }),
    ).rejects.toThrow(TypeError);
    await expect(
      t.dal.transactions.listTransactions(f.scope, {
        month: "2026-11",
        categoryId: cat("Groceries"),
        runningBalances: true,
      }),
    ).rejects.toThrow(TypeError);
    await expectDalError(
      t.dal.transactions.listTransactions(f.scope, {
        month: "2026-11",
        runningBalances: true,
        after: { date: "bad", id: randomUUID() },
      }),
      "VALIDATION_FAILED",
    );
  });
});
