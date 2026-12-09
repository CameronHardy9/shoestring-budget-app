// The owner's Budget form (name and time zone) in Members & settings: what
// the person typed survives any refetch (the checkbook switch, someone else's
// change), a save always sends the latest version, and a conflict loads the
// latest budget so the second Save succeeds (owner ruling 2026-12-08, Q2/Q3).
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Schemas } from "../../api/types.ts";
import { apiError, json, mockApi } from "../../test/api-mock.ts";
import {
  budget,
  BUDGET_ID,
  categories,
  members,
  plan,
  summary,
  transactionPage,
} from "../../test/fixtures.ts";
import { renderWithApp } from "../../test/render.tsx";
import { BudgetLayout } from "./BudgetLayout.tsx";
import MembersScreen from "./MembersScreen.tsx";

const B = `/budgets/${BUDGET_ID}`;
type Budget = Schemas["Budget"];
type Body = Partial<Budget> & { version: number };

function renderMembers(routes: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({
    [`GET ${B}`]: json(200, budget),
    [`GET ${B}/categories`]: json(200, { items: categories }),
    [`GET ${B}/months/:month/plan`]: json(200, plan()),
    [`GET ${B}/months/:month/summary`]: json(200, summary),
    [`GET ${B}/transactions`]: json(200, transactionPage([])),
    "GET /budgets": json(200, { items: [budget] }),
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

const nameField = () => screen.findByRole("textbox", { name: "Budget name" });
const timezoneField = () =>
  screen.getByRole<HTMLSelectElement>("combobox", { name: /^Time zone/ });
const saveButton = () => screen.getByRole("button", { name: "Save changes" });

describe("budget form in Members & settings", () => {
  it("keeps a typed name when the checkbook switch bumps the version, then saves it with the new version", async () => {
    let current: Budget = budget;
    const { api } = renderMembers({
      [`GET ${B}`]: () => json(200, current),
      [`PATCH ${B}`]: (req) => {
        const body = req.body as Body;
        current = { ...current, ...body, version: current.version + 1 };
        return json(200, current);
      },
    });
    const name = await nameField();
    await userEvent.clear(name);
    await userEvent.type(name, "Our flat");

    await userEvent.click(
      screen.getByRole("switch", { name: "Checkbook mode" }),
    );
    expect(await screen.findByText("Checkbook mode is on")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.find("GET", B).length).toBeGreaterThan(1);
    });
    expect(name).toHaveValue("Our flat");
    expect(saveButton()).toBeEnabled();

    await userEvent.click(saveButton());
    expect(await screen.findByText("Budget updated")).toBeInTheDocument();
    expect(api.find("PATCH", B).map((c) => c.body)).toEqual([
      { version: 1, checkbookEnabled: true },
      { version: 2, name: "Our flat" },
    ]);
  });

  it("on a version conflict: says so, loads the latest budget, keeps the input, and the second Save succeeds", async () => {
    let current: Budget = budget;
    let patches = 0;
    const { api } = renderMembers({
      [`GET ${B}`]: () => json(200, current),
      [`PATCH ${B}`]: (req) => {
        if (++patches === 1) {
          // Someone else switched checkbook mode meanwhile.
          current = { ...current, checkbookEnabled: true, version: 4 };
          return apiError(409, "VERSION_CONFLICT");
        }
        const body = req.body as Body;
        current = { ...current, ...body, version: current.version + 1 };
        return json(200, current);
      },
    });
    const name = await nameField();
    await userEvent.clear(name);
    await userEvent.type(name, "Our flat");
    await userEvent.selectOptions(timezoneField(), "America/New_York");
    const reads = api.find("GET", B).length;

    await userEvent.click(saveButton());
    expect(
      await screen.findByText(/Someone changed the budget just now/),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(api.find("GET", B).length).toBeGreaterThan(reads);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("switch", { name: "Checkbook mode" }),
      ).toBeChecked();
    });
    expect(name).toHaveValue("Our flat");
    expect(timezoneField()).toHaveValue("America/New_York");
    expect(saveButton()).toBeEnabled();

    await userEvent.click(saveButton());
    expect(await screen.findByText("Budget updated")).toBeInTheDocument();
    expect(api.find("PATCH", B)[1]?.body).toEqual({
      version: 4,
      name: "Our flat",
      timezone: "America/New_York",
    });
    expect(
      screen.queryByText(/Someone changed the budget just now/),
    ).toBeNull();
  });

  it("an untouched field follows the latest budget; an edited one keeps the edit", async () => {
    let current: Budget = budget;
    const { api, view } = renderMembers({
      [`GET ${B}`]: () => json(200, current),
    });
    const name = await nameField();
    await userEvent.selectOptions(timezoneField(), "America/New_York");

    // Someone else renames the budget and changes its time zone.
    current = {
      ...budget,
      name: "Our home",
      timezone: "America/Denver",
      version: 2,
    };
    await view.client.invalidateQueries({ queryKey: ["budget", BUDGET_ID] });
    await waitFor(() => {
      expect(name).toHaveValue("Our home");
    });
    expect(timezoneField()).toHaveValue("America/New_York");
    expect(api.find("PATCH", B)).toHaveLength(0);
  });

  it("after a successful save shows the saved values and isn't dirty", async () => {
    let current: Budget = budget;
    const { api } = renderMembers({
      [`GET ${B}`]: () => json(200, current),
      [`PATCH ${B}`]: () => {
        current = { ...budget, name: "Our flat", version: 2 };
        return json(200, current);
      },
    });
    const name = await nameField();
    expect(saveButton()).toBeDisabled();
    await userEvent.clear(name);
    await userEvent.type(name, "Our flat ");
    expect(saveButton()).toBeEnabled();

    await userEvent.click(saveButton());
    expect(await screen.findByText("Budget updated")).toBeInTheDocument();
    expect(api.find("PATCH", B)[0]?.body).toEqual({
      version: 1,
      name: "Our flat",
    });
    expect(name).toHaveValue("Our flat");
    expect(saveButton()).toBeDisabled();
  });
});
