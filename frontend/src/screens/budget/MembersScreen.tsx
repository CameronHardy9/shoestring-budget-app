// /budgets/{budgetId}/members (task 11, J6; email link for
// invitation_accepted and ownership_transferred). Everyone sees the members.
// The owner invites (re-auth), revokes invitations, removes members, transfers
// ownership (re-auth), renames the budget or changes its time zone, switches
// checkbook mode (ADR-0011), and deletes it (re-auth; restorable for 30 days).
// A member can leave, and sees whether checkbook mode is on. The server
// enforces every rule; the screen only offers what the role allows.
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { SwitchButton, SwitchField, Text } from "react-aria-components";
import { api, unwrap } from "../../api/client.ts";
import { ApiError } from "../../api/errors.ts";
import { mapFieldErrors } from "../../api/messages.ts";
import type { Schemas } from "../../api/types.ts";
import { useMe } from "../../app/auth.tsx";
import {
  invalidateBudget,
  keys,
  moreKeys,
  useBudgetInvitations,
  useMembers,
} from "../../app/data.ts";
import { useReauth } from "../../app/reauth.tsx";
import { navigate } from "../../app/router.tsx";
import { useToast } from "../../app/toast.tsx";
import { useAction } from "../../app/useAction.ts";
import { Button } from "../../components/Button.tsx";
import { cx } from "../../components/cx.ts";
import { ConfirmDialog } from "../../components/ConfirmDialog.tsx";
import { Section } from "../../components/Section.tsx";
import {
  ErrorState,
  FormError,
  PendingSlot,
} from "../../components/States.tsx";
import { TextField } from "../../components/TextField.tsx";
import { setLastBudgetId } from "../../lib/preferences.ts";
import { useCurrentBudget } from "./BudgetLayout.tsx";

type Member = Schemas["Member"];
type Pending =
  | { kind: "remove" | "transfer"; member: Member }
  | { kind: "leave" }
  | { kind: "delete" }
  | null;

const date = (iso: string) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(
    new Date(iso),
  );

const STATUS_LABEL: Record<Schemas["Invitation"]["status"], string> = {
  pending: "Waiting",
  accepted: "Accepted",
  declined: "Declined",
  revoked: "Revoked",
  expired: "Expired",
};

const INVITE_COPY = {
  already_member: "This person is already a member.",
  invitation_pending: "An invitation is already waiting for this email.",
  duplicate: "An invitation is already waiting for this email.",
};

/** Every time zone the browser knows, plus any shown value it doesn't. */
function timezones(...current: string[]): string[] {
  const all =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [];
  const missing = [...new Set(current)].filter((tz) => !all.includes(tz));
  return missing.length > 0 ? [...missing, ...all] : all;
}

function InviteForm({ budgetId }: { budgetId: string }) {
  const client = useQueryClient();
  const reauth = useReauth();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const action = useAction();
  const fields =
    action.error instanceof ApiError
      ? mapFieldErrors(action.error.details, ["email"], INVITE_COPY).fields
      : {};
  const limit =
    action.error instanceof ApiError && action.error.code === "LIMIT_REACHED";
  return (
    <form
      className="flex flex-col gap-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => {
          await reauth(() =>
            unwrap(
              api.POST("/budgets/{budgetId}/invitations", {
                params: { path: { budgetId } },
                body: { email: email.trim() },
              }),
            ),
          );
          setEmail("");
          await client.invalidateQueries({
            queryKey: moreKeys.budgetInvitations(budgetId),
          });
          toast("Invitation sent");
        });
      }}
    >
      <TextField
        label="Invite by email"
        description="They'll find it under Invitations after signing in. Shoestring is invite-only: someone without an account needs a sign-up invite from the app's owner first."
        type="email"
        inputMode="email"
        autoComplete="off"
        autoCapitalize="none"
        value={email}
        onChange={setEmail}
        errorMessage={fields.email}
      />
      {limit ? (
        <p role="alert" className="text-sm text-danger">
          A budget can have 6 people and 10 open invitations. Revoke an
          invitation or remove someone first.
        </p>
      ) : (
        <FormError
          error={Object.keys(fields).length > 0 ? null : action.error}
        />
      )}
      <Button
        type="submit"
        className="self-start"
        isPending={action.busy}
        data-testid="send-invitation"
      >
        Send invitation
      </Button>
    </form>
  );
}

function Invitations({ budgetId }: { budgetId: string }) {
  const client = useQueryClient();
  const invitations = useBudgetInvitations(budgetId, true);
  const action = useAction();
  // Rendered only once the sections below are shown (MembersScreen), so a
  // pending list here is paused offline or resuming after a reconnect.
  if (invitations.isPending)
    return (
      <PendingSlot
        paused={invitations.isPaused}
        rowsBelowShown
        offlineMessage="You're offline. Invitations will appear when you reconnect."
      />
    );
  if (invitations.isError)
    return (
      <ErrorState
        error={invitations.error}
        onRetry={() => void invitations.refetch()}
      />
    );
  const items = invitations.data.items;
  if (items.length === 0)
    return <p className="text-sm text-fg-muted">No invitations yet.</p>;
  return (
    <>
      <FormError error={action.error} />
      <ul className="divide-y divide-line">
        {items.map((inv) => (
          <li key={inv.id} className="flex items-center gap-3 py-2">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-fg">{inv.email}</span>
              <span className="text-sm text-fg-muted">
                {inv.status === "pending"
                  ? `Waiting · expires ${date(inv.expiresAt)}`
                  : STATUS_LABEL[inv.status]}
              </span>
            </span>
            {inv.status === "pending" ? (
              <Button
                variant="secondary"
                size="sm"
                aria-label={`Revoke invitation for ${inv.email}`}
                onPress={() =>
                  void action.run(async () => {
                    await unwrap(
                      api.DELETE(
                        "/budgets/{budgetId}/invitations/{invitationId}",
                        {
                          params: { path: { budgetId, invitationId: inv.id } },
                        },
                      ),
                    );
                    await client.invalidateQueries({
                      queryKey: moreKeys.budgetInvitations(budgetId),
                    });
                  })
                }
              >
                Revoke
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * Owner only: rename the budget or change its time zone. Not keyed by version:
 * a field holds the person's edit (null = untouched, so it follows the latest
 * budget), kept across any refetch (the checkbook switch, someone else's
 * change) and on failure; a save always sends the latest `budget.version`. On
 * VERSION_CONFLICT it loads the latest budget and asks for a second Save.
 */
function BudgetDetails({ budget }: { budget: Schemas["Budget"] }) {
  const client = useQueryClient();
  const toast = useToast();
  const [nameEdit, setNameEdit] = useState<string | null>(null);
  const [timezoneEdit, setTimezoneEdit] = useState<string | null>(null);
  const name = nameEdit ?? budget.name;
  const timezone = timezoneEdit ?? budget.timezone;
  const action = useAction();
  const conflict =
    action.error instanceof ApiError &&
    action.error.code === "VERSION_CONFLICT";
  const changed = name.trim() !== budget.name || timezone !== budget.timezone;
  // Editing answers the conflict notice; other errors stay until the next save.
  const edited = () => {
    if (conflict) action.setError(null);
  };
  return (
    <form
      className="flex flex-col gap-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!changed || name.trim() === "") return;
        const sentName = nameEdit;
        const sentTimezone = timezoneEdit;
        void action.run(async () => {
          try {
            const saved = await unwrap(
              api.PATCH("/budgets/{budgetId}", {
                params: { path: { budgetId: budget.id } },
                body: {
                  version: budget.version,
                  ...(name.trim() !== budget.name ? { name: name.trim() } : {}),
                  ...(timezone !== budget.timezone ? { timezone } : {}),
                },
              }),
            );
            // Show the saved values at once (and the new version); an edit
            // made while saving stays.
            client.setQueryData(keys.budget(budget.id), saved);
            setNameEdit((v) => (v === sentName ? null : v));
            setTimezoneEdit((v) => (v === sentTimezone ? null : v));
            toast("Budget updated");
            await invalidateBudget(client, budget.id);
          } catch (error) {
            // Someone changed the budget: load the latest (and its version),
            // keep what was typed, and say so.
            if (error instanceof ApiError && error.code === "VERSION_CONFLICT")
              await invalidateBudget(client, budget.id);
            throw error;
          }
        });
      }}
    >
      <TextField
        label="Budget name"
        maxLength={60}
        value={name}
        onChange={(v) => {
          setNameEdit(v);
          edited();
        }}
      />
      <label className="flex flex-col gap-1.5 text-sm font-medium text-fg">
        Time zone
        <select
          value={timezone}
          onChange={(e) => {
            setTimezoneEdit(e.target.value);
            edited();
          }}
          className="min-h-touch rounded-md border border-line-strong bg-surface px-3 text-base text-fg"
        >
          {timezones(timezone, budget.timezone).map((tz) => (
            <option key={tz} value={tz}>
              {tz.replace(/_/g, " ")}
            </option>
          ))}
        </select>
        <span className="font-normal text-fg-muted">
          Decides when "today" and each month start, for everyone.
        </span>
      </label>
      {conflict ? (
        <p role="alert" className="text-sm text-fg">
          Someone changed the budget just now. The latest is loaded; save again
          if you still want this change.
        </p>
      ) : (
        <FormError error={action.error} />
      )}
      <Button
        type="submit"
        variant="secondary"
        className="self-start"
        isDisabled={!changed}
        isPending={action.busy}
      >
        Save changes
      </Button>
    </form>
  );
}

const CHECKBOOK_DESCRIPTION =
  "Tick transactions as they post at your bank, and see what's left after each one.";

/**
 * Owner only: checkbook mode on or off, saved at once (updateBudget with the
 * budget's version). The switch shows the new position while it saves and
 * goes back if that fails. Not keyed by version, so a conflict message stays
 * while the latest budget loads.
 */
function CheckbookSwitch({ budget }: { budget: Schemas["Budget"] }) {
  const client = useQueryClient();
  const toast = useToast();
  const action = useAction();
  const [target, setTarget] = useState<boolean | null>(null);
  const selected = target ?? budget.checkbookEnabled;
  const conflict =
    action.error instanceof ApiError &&
    action.error.code === "VERSION_CONFLICT";
  const change = (next: boolean) => {
    if (action.busy) return;
    setTarget(next);
    void action.run(async () => {
      try {
        const saved = await unwrap(
          api.PATCH("/budgets/{budgetId}", {
            params: { path: { budgetId: budget.id } },
            body: { version: budget.version, checkbookEnabled: next },
          }),
        );
        // The new version at once, then everything that shows the mode
        // (the budget, its transaction lists with their balances).
        client.setQueryData(keys.budget(budget.id), saved);
        setTarget(null);
        toast(next ? "Checkbook mode is on" : "Checkbook mode is off");
        await invalidateBudget(client, budget.id);
      } catch (error) {
        setTarget(null);
        // Someone changed the budget: load the latest (and its version).
        if (error instanceof ApiError && error.code === "VERSION_CONFLICT")
          await invalidateBudget(client, budget.id);
        throw error;
      }
    });
  };
  return (
    <div className="flex flex-col gap-2">
      <SwitchField
        isSelected={selected}
        onChange={change}
        className="flex flex-col gap-1"
      >
        <SwitchButton
          className="group flex min-h-touch cursor-pointer items-center justify-between gap-3 rounded-md"
          data-testid="checkbook-switch"
        >
          {({ isSelected }) => (
            <>
              <span className="text-base font-medium text-fg">
                Checkbook mode
              </span>
              {/* The thumb's side shows the state, not only the colour. */}
              <span
                className={cx(
                  "flex h-7 w-12 shrink-0 items-center rounded-full border-2 p-0.5 transition-colors",
                  isSelected
                    ? "justify-end border-fab bg-fab"
                    : "justify-start border-line-strong bg-surface",
                )}
              >
                <span
                  className={cx(
                    "size-5 rounded-full transition-transform group-data-[pressed]:scale-90",
                    isSelected ? "bg-on-fab" : "bg-line-strong",
                  )}
                />
              </span>
            </>
          )}
        </SwitchButton>
        <Text slot="description" className="text-sm text-fg-muted">
          {CHECKBOOK_DESCRIPTION} Shown on Transactions, for everyone in this
          budget.
        </Text>
      </SwitchField>
      {conflict ? (
        <p role="alert" className="text-sm text-fg">
          Someone changed the budget just now. The latest is loaded; switch
          again if you still want this change.
        </p>
      ) : (
        <FormError error={action.error} />
      )}
    </div>
  );
}

export default function MembersScreen() {
  const { budget } = useCurrentBudget();
  const me = useMe();
  const client = useQueryClient();
  const reauth = useReauth();
  const toast = useToast();
  const members = useMembers(budget.id);
  const [pending, setPending] = useState<Pending>(null);
  const action = useAction();
  const isOwner = budget.myRole === "owner";
  // Same query as <Invitations>; read here only to know when it has settled.
  const invitations = useBudgetInvitations(budget.id, isOwner);
  // The sections below the member list (and, for the owner, below the
  // invitation list) appear only once both lists have their final length, so
  // the invite field, rename and Delete never move under a finger. A read
  // paused offline (nothing cached) counts as settled, or they'd never appear.
  // Latched, so they stay while a paused read resumes after a reconnect.
  const [settled, setSettled] = useState(false);
  const listSettled = (q: { isPending: boolean; isPaused: boolean }) =>
    !q.isPending || q.isPaused;
  if (
    !settled &&
    listSettled(members) &&
    (!isOwner || listSettled(invitations))
  )
    setSettled(true);

  const leaveBudget = async () => {
    setLastBudgetId(null);
    await client.invalidateQueries({ queryKey: ["budgets"] });
    navigate("/", { replace: true });
  };

  const confirm = () =>
    void action.run(async () => {
      if (!pending) return;
      if (pending.kind === "remove") {
        await unwrap(
          api.DELETE("/budgets/{budgetId}/members/{userId}", {
            params: {
              path: { budgetId: budget.id, userId: pending.member.userId },
            },
          }),
        );
        await invalidateBudget(client, budget.id);
        toast(`Removed ${pending.member.displayName}`);
      } else if (pending.kind === "transfer") {
        await reauth(() =>
          unwrap(
            api.POST("/budgets/{budgetId}/transfer-ownership", {
              params: { path: { budgetId: budget.id } },
              body: { userId: pending.member.userId },
            }),
          ),
        );
        await invalidateBudget(client, budget.id);
        toast(`${pending.member.displayName} is now the owner`);
      } else if (pending.kind === "leave") {
        await unwrap(
          api.DELETE("/budgets/{budgetId}/members/{userId}", {
            params: { path: { budgetId: budget.id, userId: me.id } },
          }),
        );
        toast(`You left ${budget.name}`);
        await leaveBudget();
      } else {
        await reauth(() =>
          unwrap(
            api.DELETE("/budgets/{budgetId}", {
              params: {
                path: { budgetId: budget.id },
                query: { version: budget.version },
              },
            }),
          ),
        );
        toast(
          `${budget.name} deleted. You can restore it for 30 days from Settings.`,
        );
        await leaveBudget();
      }
      setPending(null);
    });

  const dialog = (() => {
    if (!pending) return null;
    switch (pending.kind) {
      case "remove":
        return {
          title: `Remove ${pending.member.displayName}?`,
          label: "Remove",
          body: `They lose access to ${budget.name} straight away and are emailed. Their past transactions stay.`,
        };
      case "transfer":
        return {
          title: `Make ${pending.member.displayName} the owner?`,
          label: "Transfer ownership",
          body: "This takes effect at once and everyone is emailed. You stay a member, and only the new owner can invite, remove, rename or delete.",
        };
      case "leave":
        return {
          title: `Leave ${budget.name}?`,
          label: "Leave",
          body: "You'll lose access until the owner invites you again.",
        };
      case "delete":
        return {
          title: `Delete ${budget.name}?`,
          label: "Delete budget",
          body: "Every member loses access and is emailed. You can restore it from Settings › Deleted budgets for 30 days; after that it's gone for good.",
        };
    }
  })();

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-5 px-4 pt-6 lg:px-8 lg:pt-8">
      <div>
        <p className="text-sm font-medium text-fg-muted">{budget.name}</p>
        <h1 className="text-2xl font-semibold text-fg">
          Members &amp; settings
        </h1>
      </div>
      <Section title="Members" id="members-heading">
        {members.isPending ? (
          <PendingSlot
            paused={members.isPaused}
            rowsBelowShown={settled}
            offlineMessage="You're offline. Members will appear when you reconnect."
          />
        ) : members.isError ? (
          <ErrorState
            error={members.error}
            onRetry={() => void members.refetch()}
          />
        ) : (
          <ul className="divide-y divide-line" data-testid="member-list">
            {members.data.items.map((m) => {
              const isMe = m.userId === me.id;
              return (
                <li
                  key={m.userId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5"
                >
                  {/* Under 5rem the buttons move to their own line. */}
                  <span className="flex min-w-20 flex-1 flex-col">
                    <span className="font-medium text-fg">
                      {m.displayName}
                      {isMe ? " (you)" : ""}
                    </span>
                    <span className="text-sm text-fg-muted">
                      {m.role === "owner" ? "Owner" : "Member"} · joined{" "}
                      {date(m.joinedAt)}
                    </span>
                  </span>
                  {isOwner && !isMe ? (
                    <span className="flex gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() => {
                          setPending({ kind: "transfer", member: m });
                        }}
                      >
                        Make owner
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() => {
                          setPending({ kind: "remove", member: m });
                        }}
                      >
                        Remove
                      </Button>
                    </span>
                  ) : null}
                  {!isOwner && isMe ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onPress={() => {
                        setPending({ kind: "leave" });
                      }}
                      data-testid="leave-budget"
                    >
                      Leave
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {isOwner ? (
          <p className="text-sm text-fg-muted">
            To leave this budget, first make someone else the owner.
          </p>
        ) : (
          <p className="text-sm text-fg-muted">
            Only the owner can invite or remove people.
          </p>
        )}
      </Section>

      {!settled ? null : isOwner ? (
        <>
          <Section title="Invite someone" id="invite-heading">
            <InviteForm budgetId={budget.id} />
            <h3 className="pt-2 text-sm font-semibold text-fg">Invitations</h3>
            <Invitations budgetId={budget.id} />
          </Section>
          <Section title="Budget" id="budget-heading">
            <BudgetDetails budget={budget} />
          </Section>
          <Section title="Checkbook" id="checkbook-heading">
            <CheckbookSwitch budget={budget} />
          </Section>
          <Section title="Delete budget" id="delete-heading">
            <p className="text-sm text-fg-muted">
              Deletes it for every member. You can undo this for 30 days.
            </p>
            <Button
              variant="danger"
              className="self-start"
              onPress={() => {
                setPending({ kind: "delete" });
              }}
              data-testid="delete-budget"
            >
              Delete budget
            </Button>
          </Section>
        </>
      ) : (
        <>
          <Section title="Budget" id="budget-heading">
            <p className="text-sm text-fg">
              Time zone: {budget.timezone.replace(/_/g, " ")}. Only the owner
              can rename the budget or change its time zone.
            </p>
          </Section>
          <Section title="Checkbook" id="checkbook-heading">
            <p className="text-sm text-fg" data-testid="checkbook-status">
              Checkbook mode is{" "}
              <strong className="font-semibold">
                {budget.checkbookEnabled ? "on" : "off"}
              </strong>
              . Only the owner can switch it{" "}
              {budget.checkbookEnabled ? "off" : "on"}.
            </p>
            <p className="text-sm text-fg-muted">{CHECKBOOK_DESCRIPTION}</p>
          </Section>
        </>
      )}

      {dialog ? (
        <ConfirmDialog
          isOpen
          title={dialog.title}
          confirmLabel={dialog.label}
          tone={pending?.kind === "transfer" ? "primary" : "danger"}
          busy={action.busy}
          error={action.error}
          onCancel={() => {
            setPending(null);
            action.setError(null);
          }}
          onConfirm={confirm}
        >
          {dialog.body}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
