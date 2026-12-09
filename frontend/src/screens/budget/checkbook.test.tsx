// Checkbook mode (ADR-0011): the settled checkbox, green settled rows and the
// running balance on Transactions, and the owner's switch in Members &
// settings.
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { apiError, json, mockApi } from "../../test/api-mock.ts";
import { expectNoAxeViolations } from "../../test/axe.ts";
import {
  budget,
  BUDGET_ID,
  categories,
  members,
  plan,
  summary,
  transaction,
  transactionPage,
  uuid,
} from "../../test/fixtures.ts";
import { deferred } from "../../test/layout.ts";
import { renderWithApp } from "../../test/render.tsx";
import { BudgetLayout } from "./BudgetLayout.tsx";
import MembersScreen from "./MembersScreen.tsx";
import TransactionsScreen from "./TransactionsScreen.tsx";

const B = `/budgets/${BUDGET_ID}`;
const TX = `${B}/transactions`;
const checkbookBudget = { ...budget, checkbookEnabled: true };

const market = transaction(1, { payee: "Corner Market", amountCents: 12850 });
const refund = transaction(2, {
  date: "2026-11-13",
  direction: "inflow",
  payee: "Hardware store",
  amountCents: 2000,
  splits: [{ categoryId: uuid(4), amountCents: 2000 }],
  settled: true,
});
const cinema = transaction(3, { date: "2026-11-02", payee: "Cinema" });
const items = [market, refund, cinema];
const balances = [
  { transactionId: market.id, balanceCents: -1250 },
  { transactionId: refund.id, balanceCents: 156150 },
  { transactionId: cinema.id, balanceCents: 154150 },
];

function renderTransactions(
  routes: Parameters<typeof mockApi>[0],
  { b = checkbookBudget, path = TX }: { b?: typeof budget; path?: string } = {},
) {
  const api = mockApi({
    [`GET ${B}`]: json(200, b),
    [`GET ${B}/categories`]: json(200, { items: categories }),
    [`GET ${B}/months/:month/summary`]: json(200, summary),
    [`GET ${TX}`]: (req) =>
      json(
        200,
        transactionPage(items, {
          runningBalances:
            b.checkbookEnabled && !req.search.get("categoryId")
              ? balances
              : null,
        }),
      ),
    ...routes,
  });
  const view = renderWithApp(
    <BudgetLayout budgetId={BUDGET_ID} active="transactions">
      <TransactionsScreen />
    </BudgetLayout>,
    { path },
  );
  return { api, view };
}

const marketBox = () =>
  screen.findByRole("checkbox", {
    name: "Settled: Corner Market, $128.50, Sat, Nov 14",
  });

/** The list GETs made by the Transactions screen (not the quick-add prefetch). */
const listReads = (api: ReturnType<typeof mockApi>) =>
  api.find("GET", TX).filter((c) => !c.search.get("cursor"));

describe("checkbook mode on Transactions", () => {
  it("is absent when the mode is off: no checkboxes, no balances, plain rows", async () => {
    // Even a (wrong) list with balances shows none while the mode is off.
    renderTransactions(
      {
        [`GET ${TX}`]: json(
          200,
          transactionPage(items, { runningBalances: balances }),
        ),
      },
      { b: budget },
    );
    expect(await screen.findByText("Corner Market")).toBeInTheDocument();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByTestId("checkbook-row")).toBeNull();
    expect(screen.queryByTestId("running-balance")).toBeNull();
    expect(screen.getByText("+$20.00")).toHaveClass("text-success");
  });

  it("shows a named checkbox per row, settled rows green and checked, and each row's balance", async () => {
    const { view } = renderTransactions({});
    const box = await marketBox();
    expect(box).not.toBeChecked();
    const refundBox = screen.getByRole("checkbox", {
      name: "Settled: Hardware store, $20.00 received, Fri, Nov 13",
    });
    expect(refundBox).toBeChecked();

    const rows = screen.getAllByTestId("checkbook-row");
    expect(rows).toHaveLength(3);
    const [marketRow, refundRow] = rows;
    expect(refundRow).toHaveAttribute("data-settled", "true");
    expect(refundRow).toHaveClass("bg-fab", "text-on-fab");
    // On the green, the inflow amount and the detail line are white too.
    expect(within(refundRow!).getByText("+$20.00")).toHaveClass("text-on-fab");
    expect(within(refundRow!).getByText("Household · refund")).toHaveClass(
      "text-on-fab",
    );
    expect(marketRow).toHaveAttribute("data-settled", "false");
    expect(marketRow).not.toHaveClass("bg-fab");

    // The checkbox is its own control beside the edit button, not inside it.
    const edit = within(marketRow!).getByTestId("transaction-row");
    expect(edit.contains(box)).toBe(false);

    // Balances from the server, matched by ID; overspent in words.
    const [over, left, left2] = screen.getAllByTestId("running-balance");
    expect(over).toHaveTextContent("$12.50 over");
    expect(over).toHaveAttribute("data-over", "true");
    expect(left).toHaveTextContent("$1,561.50 left");
    expect(left2).toHaveTextContent("$1,541.50 left");
    expect(within(edit).getByTestId("running-balance")).toBe(over);

    await expectNoAxeViolations(view.container);
  });

  it("ticks with the target state, shows it at once, keeps focus and doesn't refetch the list", async () => {
    const reply = deferred<ReturnType<typeof json>>();
    const { api } = renderTransactions({
      [`PUT ${TX}/:id/settled`]: () => reply.promise,
    });
    const box = await marketBox();
    const reads = listReads(api).length;
    await userEvent.click(box);
    // Optimistic: checked and green before the server answers.
    expect(box).toBeChecked();
    expect(screen.getAllByTestId("checkbook-row")[0]).toHaveAttribute(
      "data-settled",
      "true",
    );
    expect(api.find("PUT", `${TX}/${market.id}/settled`)[0]?.body).toEqual({
      settled: true,
    });
    reply.resolve(json(200, { ...market, settled: true }));
    await waitFor(() => {
      expect(box).toBeChecked();
    });
    expect(box).toHaveFocus();
    // Balances don't depend on settled: the list isn't read again.
    expect(listReads(api)).toHaveLength(reads);
    expect(screen.getAllByTestId("running-balance")[1]).toHaveTextContent(
      "$1,561.50 left",
    );

    // And back: the absolute state again, not a toggle.
    await userEvent.click(box);
    await waitFor(() => {
      expect(api.find("PUT", `${TX}/${market.id}/settled`)).toHaveLength(2);
    });
    expect(api.find("PUT", `${TX}/${market.id}/settled`)[1]?.body).toEqual({
      settled: false,
    });
  });

  it("works from the keyboard", async () => {
    const { api } = renderTransactions({
      [`PUT ${TX}/:id/settled`]: json(200, { ...refund, settled: false }),
    });
    const refundBox = await screen.findByRole("checkbox", {
      name: /Settled: Hardware store/,
    });
    refundBox.focus();
    await userEvent.keyboard(" ");
    expect(refundBox).not.toBeChecked();
    await waitFor(() => {
      expect(api.find("PUT", `${TX}/${refund.id}/settled`)[0]?.body).toEqual({
        settled: false,
      });
    });
    expect(refundBox).toHaveFocus();
  });

  it("puts the tick back and says why when saving it fails", async () => {
    const reply = deferred<ReturnType<typeof json>>();
    renderTransactions({ [`PUT ${TX}/:id/settled`]: () => reply.promise });
    const box = await marketBox();
    await userEvent.click(box);
    expect(box).toBeChecked();
    reply.resolve(apiError(503, "UNAVAILABLE"));
    await waitFor(() => {
      expect(box).not.toBeChecked();
    });
    expect(screen.getAllByTestId("checkbook-row")[0]).toHaveAttribute(
      "data-settled",
      "false",
    );
    const toast = within(screen.getByTestId("toasts")).getByText(
      /Couldn't mark Corner Market as settled/,
    );
    expect(toast).toHaveTextContent(/temporarily unavailable/);
    expect(toast.closest("[data-tone]")).toHaveAttribute("data-tone", "error");
    expect(box).toHaveFocus();
  });

  it("re-reads the list when the transaction was deleted meanwhile", async () => {
    const { api } = renderTransactions({
      [`PUT ${TX}/:id/settled`]: apiError(404, "NOT_FOUND"),
    });
    const box = await marketBox();
    const reads = listReads(api).length;
    await userEvent.click(box);
    await waitFor(() => {
      expect(listReads(api).length).toBeGreaterThan(reads);
    });
    expect(
      await within(screen.getByTestId("toasts")).findByText(
        /Couldn't mark Corner Market/,
      ),
    ).toBeInTheDocument();
  });

  it("with a category filter: checkboxes stay, no balances", async () => {
    const { api } = renderTransactions(
      {},
      { path: `${TX}?category=${uuid(1)}` },
    );
    expect(await marketBox()).toBeInTheDocument();
    expect(
      api.find("GET", TX).some((c) => c.search.get("categoryId") === uuid(1)),
    ).toBe(true);
    expect(screen.queryByTestId("running-balance")).toBeNull();
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  });
});

describe("checkbook switch in Members & settings", () => {
  function renderMembers(
    b: typeof budget,
    routes: Parameters<typeof mockApi>[0] = {},
  ) {
    const api = mockApi({
      [`GET ${B}`]: json(200, b),
      [`GET ${B}/categories`]: json(200, { items: categories }),
      [`GET ${B}/months/:month/plan`]: json(200, plan()),
      [`GET ${B}/months/:month/summary`]: json(200, summary),
      [`GET ${TX}`]: json(200, transactionPage([])),
      "GET /budgets": json(200, { items: [b] }),
      [`GET ${B}/members`]: json(200, { items: members }),
      [`GET ${B}/invitations`]: json(200, { items: [] }),
      ...routes,
    });
    const view = renderWithApp(
      <BudgetLayout budgetId={BUDGET_ID} active="budgets">
        <MembersScreen />
      </BudgetLayout>,
      { path: `${B}/members` },
    );
    return { api, view };
  }

  it("lets the owner switch it on with the budget's version, then re-reads the budget and its lists", async () => {
    let current = budget;
    const { api, view } = renderMembers(budget, {
      [`GET ${B}`]: () => json(200, current),
      [`PATCH ${B}`]: () => {
        current = { ...budget, checkbookEnabled: true, version: 2 };
        return json(200, current);
      },
    });
    const toggle = await screen.findByRole("switch", {
      name: "Checkbook mode",
    });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(
      /Tick transactions as they post at your bank, and see what's left after each one\./,
    );
    await expectNoAxeViolations(view.container);
    const budgetReads = api.find("GET", B).length;
    const listReadsBefore = api.find("GET", TX).length;

    await userEvent.click(toggle);
    expect(toggle).toBeChecked();
    await waitFor(() => {
      expect(api.find("PATCH", B)[0]?.body).toEqual({
        version: 1,
        checkbookEnabled: true,
      });
    });
    expect(await screen.findByText("Checkbook mode is on")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.find("GET", B).length).toBeGreaterThan(budgetReads);
    });
    await waitFor(() => {
      expect(api.find("GET", TX).length).toBeGreaterThan(listReadsBefore);
    });
    expect(toggle).toBeChecked();
    expect(toggle).toHaveFocus();

    // The next change sends the new version.
    await userEvent.click(toggle);
    await waitFor(() => {
      expect(api.find("PATCH", B)[1]?.body).toEqual({
        version: 2,
        checkbookEnabled: false,
      });
    });
  });

  it("on a version conflict: goes back, says so and loads the latest budget", async () => {
    const newer = { ...budget, name: "Our home", version: 4 };
    let current = budget;
    const { api } = renderMembers(budget, {
      [`GET ${B}`]: () => json(200, current),
      [`PATCH ${B}`]: () => {
        current = newer;
        return apiError(409, "VERSION_CONFLICT");
      },
    });
    const toggle = await screen.findByRole("switch", {
      name: "Checkbook mode",
    });
    await userEvent.click(toggle);
    expect(
      await screen.findByText(/Someone changed the budget just now/),
    ).toBeInTheDocument();
    expect(toggle).not.toBeChecked();
    await waitFor(() => {
      expect(screen.getAllByText("Our home").length).toBeGreaterThan(0);
    });
    await userEvent.click(toggle);
    await waitFor(() => {
      expect(api.find("PATCH", B)[1]?.body).toEqual({
        version: 4,
        checkbookEnabled: true,
      });
    });
  });

  it("shows a member whether it's on, read-only", async () => {
    const { view } = renderMembers({
      ...budget,
      myRole: "member",
      checkbookEnabled: true,
    });
    expect(await screen.findByTestId("checkbook-status")).toHaveTextContent(
      "Checkbook mode is on. Only the owner can switch it off.",
    );
    expect(screen.queryByRole("switch")).toBeNull();
    await expectNoAxeViolations(view.container);
  });
});
