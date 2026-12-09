// Checkbook mode (ADR-0011) on a phone: the owner switches it on in Members &
// settings, a member ticks transactions as they post at the bank (green row,
// checked box, kept across a reload), and every row shows the budget left
// after it, the newest matching Overview's total. A category filter hides the
// balances but keeps the ticks; with the mode off nothing changes. Setup goes
// through the DAL; the journey itself through the UI. Every test also fails on
// a `securitypolicyviolation` and on uncaught page errors (fixtures.ts); the
// production-build CSP run of this flow is in csp-prod/csp-gate.spec.ts.
import type { Locator, Page } from "@playwright/test";
import type { TestBudget, TestUser } from "../support/factories.ts";
import {
  addMember,
  createBudget,
  createTransaction,
  createUser,
} from "../support/factories.ts";
import { dal } from "../support/dal.ts";
import { expect, expectAccessible, signInAs, test } from "./fixtures.ts";

/** 40 characters, one unbroken word: the worst case for a narrow row. */
const LONG_PAYEE = "Q".repeat(40);

interface Household {
  owner: TestUser;
  member: TestUser;
  budget: TestBudget;
}

/**
 * Starter plans (Groceries 500.00 + Dining 200.00 = 700.00 of expense) and,
 * oldest first: an overspend (-50.00 over), a refund back to 50.00 left, an
 * income-only row (still 50.00) and the newest, 30.00 left.
 */
async function household(opts: { checkbook: boolean }): Promise<Household> {
  const owner = await createUser({
    prefix: "owner",
    displayName: "Alex Owner",
  });
  const member = await createUser({
    prefix: "member",
    displayName: "Sam Member",
  });
  const budget = await createBudget(owner, { name: "Our flat" });
  await addMember(budget, member);
  const c = budget.categories;
  const rows: [string, string, number, string, ("inflow" | "outflow")?][] = [
    ["2026-11-02", c.Groceries!, 75_000, "Warehouse club"],
    ["2026-11-05", c.Groceries!, 10_000, "Warehouse refund", "inflow"],
    ["2026-11-08", c.Salary!, 400_000, "Payroll", "inflow"],
    ["2026-11-10", c.Dining!, 2_000, "Noodle bar"],
  ];
  for (const [date, categoryId, amountCents, payee, direction] of rows)
    await createTransaction(budget.scope, {
      date,
      categoryId,
      amountCents,
      payee,
      direction: direction ?? "outflow",
    });
  if (opts.checkbook) await setCheckbook(budget, true);
  return { owner, member, budget };
}

async function setCheckbook(b: TestBudget, on: boolean): Promise<void> {
  const current = await dal().budgets.getBudget(b.scope);
  await dal().budgets.updateBudget(b.scope, {
    checkbookEnabled: on,
    version: current.version,
  });
}

const row = (page: Page, payee: string): Locator =>
  page.getByTestId("checkbook-row").filter({ hasText: payee });
const box = (r: Locator): Locator =>
  r.getByRole("checkbox", { name: /^Settled: / });

/** Ticks or unticks a row through its label and waits for the server's answer. */
async function tick(page: Page, r: Locator): Promise<void> {
  const answer = page.waitForResponse(
    (res) => res.request().method() === "PUT" && res.url().endsWith("/settled"),
  );
  await r.getByTestId("settled-checkbox").click();
  expect((await answer).status(), "PUT …/settled answer").toBe(200);
}

async function transactionId(b: TestBudget, payee: string): Promise<string> {
  const page = await dal().transactions.listTransactions(b.scope, {
    limit: 50,
  });
  return page.items.find((t) => t.payee === payee)!.id;
}

test.describe("checkbook mode", () => {
  test("the owner switches it on in Members & settings; a member sees it read-only", async ({
    page,
  }) => {
    const h = await household({ checkbook: false });
    await signInAs(page, h.owner.email);
    await page.goto(`/budgets/${h.budget.id}/members`);
    const toggle = page.getByRole("switch", { name: "Checkbook mode" });
    await expect(toggle).not.toBeChecked();
    await expectAccessible(page, "members with the checkbook switch (owner)");

    await page.getByTestId("checkbook-switch").click();
    await expect(
      page.getByTestId("toasts").getByText("Checkbook mode is on"),
    ).toBeVisible();
    await expect(toggle).toBeChecked();
    await expect
      .poll(
        async () =>
          (await dal().budgets.getBudget(h.budget.scope)).checkbookEnabled,
      )
      .toBe(true);

    // The owner's Transactions now has the checkboxes and the balances.
    await page.goto(`/budgets/${h.budget.id}/transactions`);
    await expect(page.getByTestId("checkbook-row")).toHaveCount(4);
    await expect(page.getByTestId("running-balance")).toHaveCount(4);

    // The member: a read-only line, no switch.
    await signInAs(page, h.member.email);
    await page.goto(`/budgets/${h.budget.id}/members`);
    await expect(page.getByTestId("checkbook-status")).toHaveText(
      "Checkbook mode is on. Only the owner can switch it off.",
    );
    await expect(page.getByRole("switch")).toHaveCount(0);
    await expectAccessible(page, "members, checkbook status (member)");
  });

  test("a member ticks a row: it turns green and stays settled after a reload; unticking clears it", async ({
    page,
  }) => {
    const h = await household({ checkbook: true });
    const id = await transactionId(h.budget, "Noodle bar");
    const before = await dal().transactions.getTransaction(h.budget.scope, id);
    await signInAs(page, h.member.email);
    await page.goto(`/budgets/${h.budget.id}/transactions`);
    const r = row(page, "Noodle bar");
    await expect(r).toHaveAttribute("data-settled", "false");
    await expect(box(r)).not.toBeChecked();
    const background = () =>
      r.evaluate((el) => getComputedStyle(el).backgroundColor);
    const plain = await background();

    await tick(page, r);
    await expect(r).toHaveAttribute("data-settled", "true");
    await expect(box(r)).toBeChecked();
    // Green: the row itself is painted (the "+" button's colours), not the
    // list's. e2e runs with reduced motion, which leaves a 0.01 ms transition
    // on every property: in WebKit the new colours only land at the next
    // rendering update, so assert with retries (tests/CLAUDE.md).
    const fab = await page.getByTestId("quick-add-open").evaluate((el) => {
      const s = getComputedStyle(el);
      return { background: s.backgroundColor, text: s.color };
    });
    expect(fab.background, "the + button is painted").not.toBe(
      "rgba(0, 0, 0, 0)",
    );
    await expect(
      r,
      "a settled row has the + button's background (owner: frontend-engineer)",
    ).toHaveCSS("background-color", fab.background);
    await expect(r, "a settled row has its own background").not.toHaveCSS(
      "background-color",
      plain,
    );
    await expect(
      r,
      "a settled row has the + button's text colour (owner: frontend-engineer)",
    ).toHaveCSS("color", fab.text);
    // Only that row.
    await expect(row(page, "Payroll")).toHaveAttribute("data-settled", "false");
    await expect(
      page.getByTestId("toasts").locator('[data-tone="error"]'),
    ).toHaveCount(0);
    await expectAccessible(
      page,
      "transactions in checkbook mode (one settled)",
    );
    const saved = await dal().transactions.getTransaction(h.budget.scope, id);
    expect(saved).toMatchObject({
      settled: true,
      version: before.version,
      updatedByUserId: before.updatedByUserId,
    });

    await page.reload();
    await expect(r).toHaveAttribute("data-settled", "true");
    await expect(box(r)).toBeChecked();

    await tick(page, r);
    await expect(r).toHaveAttribute("data-settled", "false");
    await expect(box(r)).not.toBeChecked();
    await page.reload();
    await expect(r).toHaveAttribute("data-settled", "false");
    await expect(box(r)).not.toBeChecked();
    expect(
      (await dal().transactions.getTransaction(h.budget.scope, id)).settled,
    ).toBe(false);
  });

  test("ticking a transaction someone else just deleted puts the tick back and says so", async ({
    page,
  }) => {
    const h = await household({ checkbook: true });
    await signInAs(page, h.member.email);
    await page.goto(`/budgets/${h.budget.id}/transactions`);
    const r = row(page, "Noodle bar");
    await expect(r).toBeVisible();
    // Meanwhile the owner deletes it on their phone.
    const id = await transactionId(h.budget, "Noodle bar");
    const t = await dal().transactions.getTransaction(h.budget.scope, id);
    await dal().transactions.deleteTransaction(h.budget.scope, id, t.version);

    const answer = page.waitForResponse((res) =>
      res.url().endsWith("/settled"),
    );
    await r.getByTestId("settled-checkbox").click();
    expect((await answer).status()).toBe(404);
    await expect(
      page.getByTestId("toasts").locator('[data-tone="error"]'),
    ).toContainText("Couldn't mark Noodle bar as settled.");
    // The list reloads without it; nothing else was ticked.
    await expect(page.getByTestId("checkbook-row")).toHaveCount(3);
    for (const other of await page.getByTestId("checkbook-row").all())
      await expect(other).toHaveAttribute("data-settled", "false");
  });

  test("each row shows the budget left after it; the newest equals Overview's total, an overspent one says over; a category filter hides balances, not ticks", async ({
    page,
  }) => {
    const h = await household({ checkbook: true });
    await signInAs(page, h.owner.email);
    await page.goto(`/budgets/${h.budget.id}`);
    const total = page.getByTestId("total-remaining");
    await expect(total).toHaveText("$30.00");
    const totalText = (await total.textContent())!;

    await page.goto(`/budgets/${h.budget.id}/transactions`);
    const rows = page.getByTestId("checkbook-row");
    await expect(rows).toHaveCount(4);
    const balances = page.getByTestId("running-balance");
    await expect(balances).toHaveCount(4);
    await expect(balances.first()).toBeVisible();
    // Newest first: its balance is Overview's "Left to spend".
    await expect(rows.first().getByTestId("running-balance")).toHaveText(
      `${totalText} left`,
    );
    await expect(
      row(page, "Payroll").getByTestId("running-balance"),
    ).toHaveText("$50.00 left");
    const over = row(page, "Warehouse club").getByTestId("running-balance");
    await expect(over).toHaveText("$50.00 over");
    await expect(over).toHaveAttribute("data-over", "true");
    await expect(page.locator('[data-over="true"]')).toHaveCount(1);

    await page
      .getByTestId("category-filter")
      .selectOption({ label: "Groceries" });
    await expect(page).toHaveURL(/category=/);
    await expect(rows).toHaveCount(2);
    await expect(page.getByTestId("settled-checkbox")).toHaveCount(2);
    await expect(balances).toHaveCount(0);
    // A tick still works under the filter.
    await tick(page, row(page, "Warehouse refund"));
    await expect(row(page, "Warehouse refund")).toHaveAttribute(
      "data-settled",
      "true",
    );
  });

  test("with checkbook mode off, Transactions has no checkboxes and no balances", async ({
    page,
  }) => {
    const h = await household({ checkbook: false });
    // A tick made while the mode was on stays stored, but is not shown.
    await dal().transactions.setTransactionSettled(
      h.budget.scope,
      await transactionId(h.budget, "Payroll"),
      true,
    );
    await signInAs(page, h.member.email);
    await page.goto(`/budgets/${h.budget.id}/transactions`);
    await expect(page.getByTestId("transaction-row")).toHaveCount(4);
    await expect(page.getByTestId("checkbook-row")).toHaveCount(0);
    await expect(page.getByTestId("settled-checkbox")).toHaveCount(0);
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await expect(page.getByTestId("running-balance")).toHaveCount(0);
  });

  test("no sideways scroll at 320 px with a 40-character payee and a large overspend", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "the phone layout at its narrowest width");
    const h = await household({ checkbook: true });
    await createTransaction(h.budget.scope, {
      date: "2026-11-12",
      categoryId: h.budget.categories.Dining!,
      amountCents: 9_999_999,
      payee: LONG_PAYEE,
    });
    await dal().transactions.setTransactionSettled(
      h.budget.scope,
      await transactionId(h.budget, LONG_PAYEE),
      true,
    );
    await page.setViewportSize({ width: 320, height: 568 });
    await signInAs(page, h.owner.email);
    await page.goto(`/budgets/${h.budget.id}/transactions`);
    await expect(row(page, LONG_PAYEE)).toHaveAttribute("data-settled", "true");
    await expect(
      row(page, LONG_PAYEE).getByTestId("running-balance"),
    ).toHaveAttribute("data-over", "true");
    await expect(page.getByTestId("loading")).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const m = await page.evaluate(() => ({
      inner: window.innerWidth,
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));
    expect(
      m.scroll <= m.client && m.inner === 320,
      `checkbook Transactions at 320 px must not scroll sideways: ${JSON.stringify(m)} (owner: frontend-engineer)`,
    ).toBe(true);
  });
});
