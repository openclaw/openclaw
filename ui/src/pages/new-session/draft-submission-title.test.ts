import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UserModelAccount } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { ModelCatalogResult } from "../../api/types.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  backgroundCreateOptions,
  resetSubmissionMocks,
} from "./draft-submission-flow.test-support.ts";
import { createDraftTitleFixture } from "./draft-title.test-support.ts";
import { controlQueries } from "./model-control-view-queries.test-support.ts";
import { waitForModelControl } from "./model-control.test-support.ts";

let releaseAccount: (() => void) | undefined;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  releaseAccount?.();
  releaseAccount = undefined;
  resetSubmissionMocks();
});

async function prepareTitle(fixture: ReturnType<typeof createDraftTitleFixture>, message?: string) {
  if (message !== undefined) {
    fixture.flow.setMessage(message);
  }
  fixture.synchronizeTitles();
  await vi.advanceTimersByTimeAsync(1_000);
}

function createdParams(context: ReturnType<typeof createDraftTitleFixture>["context"]) {
  return vi.mocked(context.sessions.createResult).mock.calls[0]?.[0];
}

const personal = ({ authProfileId, label }: UserModelAccount) => ({
  kind: "personal" as const,
  authProfileId,
  label,
});

function accountTitleFixture(preview?: ReturnType<typeof createDeferred<ModelCatalogResult>>) {
  const makeAccount = (id: string): UserModelAccount => ({
    authProfileId: `personal:person-a:test:${id}`,
    provider: "test",
    label: `Saved account ${id}`,
    authType: "token",
    selected: false,
  });
  const accounts: [UserModelAccount, UserModelAccount] = [makeAccount("one"), makeAccount("two")];
  const confirmed: ModelCatalogResult = {
    models: [{ id: "primary", name: "Primary", provider: "test", available: true }],
    accountSelection: personal(accounts[0]),
  };
  const titleRequest = vi.fn(async (_params?: unknown) => ({ title: "Prepared title" }));
  const fixture = createDraftTitleFixture(
    async (_method, params) => titleRequest(params),
    undefined,
    async (method, params) => {
      if (method === "users.listModelAccounts") {
        return { profileId: "person-a", accounts, links: [] };
      }
      if (method === "models.list") {
        const account =
          params && typeof params === "object" && "authProfileId" in params
            ? accounts.find((candidate) => candidate.authProfileId === params.authProfileId)
            : undefined;
        return account
          ? (preview?.promise ?? { ...confirmed, accountSelection: personal(account) })
          : {
              models: confirmed.models.map((model) =>
                Object.assign({}, model, { available: false, unavailableReason: "missing-auth" }),
              ),
              accountSelection: { kind: "automatic", label: "Automatic" },
            };
      }
      return {};
    },
  );
  const { context, place } = fixture;
  Object.assign(context.gateway.snapshot, { selfUser: { id: "person-a", name: "Person A" } });
  place.modelControl.load(context, "main", true, { agent: place.selectedAgent() });
  const { draw, find } = controlQueries(place.modelControl, context, "main", place.selectedAgent());
  const accountToggle = () =>
    draw().querySelector<HTMLButtonElement>(".chat-controls__account-trigger");
  const select = async (value: string, label?: string) => {
    await waitForModelControl(place.modelControl, context, "main", place.selectedAgent());
    const picker = draw().querySelector<HTMLDetailsElement>(".chat-controls__model-picker")!;
    if (!picker.open) {
      picker.querySelector<HTMLElement>("summary")!.click();
      flush();
    }
    await vi.waitFor(() => expect(accountToggle()).not.toBeNull());
    if (accountToggle()!.getAttribute("aria-expanded") !== "true") {
      accountToggle()!.click();
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.waitFor(() => expect(find("account-option", value)).not.toBeNull());
    if (label) {
      expect(draw().textContent).toContain(label);
    }
    find("account-option", value)!.click();
    await vi.advanceTimersByTimeAsync(0);
  };
  releaseAccount = () => {
    preview?.resolve(confirmed);
    place.modelControl.reset();
  };
  return {
    ...fixture,
    accounts,
    confirmed,
    titleRequest,
    useAutomatic: async () => {
      const section = place.modelControl
        .renderProps({ context, agentId: "main", agent: place.selectedAgent(), sending: false })
        .renderAccountSection?.("test/primary");
      expect(section).toBeDefined();
      section!.viewProps(0).onSelect("automatic", new MouseEvent("click"));
      await vi.advanceTimersByTimeAsync(0);
    },
    chooseAccount: (account: UserModelAccount) =>
      select(`account:${account.authProfileId}`, account.label),
  };
}

it("keeps a title handoff on the selected draft account before update", async () => {
  const fixture = accountTitleFixture();
  const { accounts, context, flow, place, titleRequest, chooseAccount } = fixture;
  await prepareTitle(fixture, "repair the sidebar naming");
  expect(titleRequest).toHaveBeenCalledOnce();

  await chooseAccount(accounts[0]);
  await prepareTitle(fixture);
  expect(titleRequest).toHaveBeenLastCalledWith({
    agentId: "main",
    message: flow.message,
    model: `test/primary@${accounts[0].authProfileId}`,
  });
  await chooseAccount(accounts[1]);
  expect(place.modelControl.selected).toBe("");
  await flow.submit();
  expect(context.sessions.createResult).toHaveBeenCalledWith(
    expect.objectContaining({
      model: `test/primary@${accounts[1].authProfileId}`,
    }),
    backgroundCreateOptions,
  );
  expect(createdParams(context)).not.toHaveProperty("displayName");
});

it.each(["pending", "unconfirmed", "different provider"])(
  "pauses personal title inference for a %s preview without disabling ordinary naming",
  async (outcome) => {
    const preview = createDeferred<ModelCatalogResult>();
    const fixture = accountTitleFixture(preview);
    const { accounts, confirmed, titles, titleRequest, chooseAccount, useAutomatic } = fixture;
    await prepareTitle(fixture, "repair the sidebar naming");
    expect(titleRequest).toHaveBeenCalledOnce();
    await chooseAccount(accounts[0]);
    if (outcome !== "pending") {
      preview.resolve({
        ...confirmed,
        accountSelection:
          outcome === "unconfirmed" ? personal(accounts[1]) : confirmed.accountSelection,
        models: confirmed.models.map((model) =>
          outcome === "different provider"
            ? Object.assign({}, model, { provider: "other" })
            : model,
        ),
      });
      await vi.advanceTimersByTimeAsync(0);
    }
    await prepareTitle(fixture);
    expect(titles.takePreparedTitle()).toBeUndefined();
    expect(titleRequest).toHaveBeenCalledOnce();

    await useAutomatic();
    await prepareTitle(fixture);
    expect(titleRequest).toHaveBeenCalledTimes(2);
    expect(titles.takePreparedTitle()).toBe("Prepared title");
  },
);

it.each(["explicit worktree", "pending", "incognito", "retry", "stale"] as const)(
  "hands off title preparation at Send: %s",
  async (state) => {
    const pending = createDeferred<unknown>();
    const fixture = createDraftTitleFixture(
      state === "pending" ? async () => pending.promise : undefined,
    );
    const { flow, context, place, request, titles, synchronizeTitles } = fixture;
    if (state === "explicit worktree") {
      await vi.advanceTimersByTimeAsync(0);
      expect(place.worktreeAvailable()).toBe(true);
      place.selectWorktree(true);
      place.setWorktreeName("my-explicit-branch");
    }
    await prepareTitle(fixture, "repair the sidebar naming");
    if (state === "incognito") {
      flow.setVisibility("incognito");
      synchronizeTitles();
      await vi.advanceTimersByTimeAsync(2_000);
    } else if (state === "stale") {
      flow.setMessage("investigate a different reconnect bug");
    }
    if (state !== "retry") {
      expect(flow.submitBlock()).toBeUndefined();
    }
    await flow.submit();
    if (state === "explicit worktree") {
      expect(context.sessions.createResult).toHaveBeenCalledWith(
        expect.objectContaining({
          displayName: "Repair naming",
          worktreeName: "my-explicit-branch",
        }),
        backgroundCreateOptions,
      );
    } else if (state === "retry") {
      await flow.submit();
      await prepareTitle(fixture);
    } else {
      expect(createdParams(context)).not.toHaveProperty("displayName");
      if (state === "pending") {
        expect(context.sessions.createResult).toHaveBeenCalledOnce();
        pending.resolve({ title: "Too late" });
        await vi.advanceTimersByTimeAsync(0);
        expect(titles.takePreparedTitle()).toBeUndefined();
      } else if (state === "incognito") {
        expect(createdParams(context)).toMatchObject({ incognito: true });
      }
    }
    if (state === "incognito" || state === "retry") {
      expect(
        request.mock.calls.filter(([method]) => method === "sessions.title.prepare"),
      ).toHaveLength(1);
    }
  },
);

it("prepares the same complete normalized issue before the first send", async () => {
  const request = vi.fn(async () => ({ title: null }));
  const fixture = createDraftTitleFixture(request);
  const link = " https://github.com/example/project/issues/123";
  const typed = "Cafe\u0301".padEnd(1001 - link.length, "x") + link;
  await prepareTitle(fixture, typed);
  expect(request).toHaveBeenCalledWith(
    "sessions.title.prepare",
    expect.objectContaining({ message: typed.normalize("NFC") }),
  );
});
