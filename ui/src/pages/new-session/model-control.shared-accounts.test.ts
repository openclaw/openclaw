/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import type { GatewayAgentRow, ModelAuthStatusResult, ModelCatalogEntry } from "../../api/types.ts";
import { invalidateModelCatalogCache } from "../../lib/model-catalog-cache.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { DraftSharedProfileOwner, renderDraftAccountSection } from "./draft-account-menu.ts";
import { buildSelectedSessionCreateParams } from "./draft-create-params.ts";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";
import { managedModelControls, testModel } from "./model-control-view-queries.test-support.ts";
import { contextWith, renderControl } from "./model-control.test-support.ts";
import type { NewSessionPreference } from "./preferences.ts";

const managed = managedModelControls();
afterEach(() => {
  managed.reset();
  vi.restoreAllMocks();
});

const MODEL = "anthropic/claude-sonnet-4-6";
const model: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
  available: true,
  agentRuntime: { id: "claude", source: "model" },
});
const agent: GatewayAgentRow = {
  id: "main",
  model: { primary: MODEL },
  agentRuntime: { id: "claude", source: "agent" },
};
const other = testModel("openai", "gpt-5.6-sol", { available: true });
// A preview-only model proves whether a scoped read's catalog was cleared.
const previewModel = testModel("anthropic", "claude-preview-only", { available: true });

const sharedAuthStatus: ModelAuthStatusResult = {
  ts: 1,
  providers: [
    {
      provider: "anthropic",
      displayName: "Anthropic",
      status: "ok",
      profiles: [
        { profileId: "anthropic:personal", type: "oauth", status: "static" },
        {
          profileId: "anthropic:work",
          type: "oauth",
          status: "static",
          displayName: "Work Team",
        },
        { profileId: "anthropic:manual", type: "api_key", status: "static" },
        { profileId: "anthropic:gone", type: "oauth", status: "missing" },
      ],
    },
    {
      provider: "openai",
      displayName: "OpenAI",
      status: "ok",
      profiles: [{ profileId: "openai:work", type: "token", status: "static" }],
    },
  ],
};

const personalAccount = {
  authProfileId: "personal:anthropic:one",
  provider: "anthropic",
  label: "Saved account A1",
  authType: "token",
  selected: false,
};

/** Answers every draft read: auth facts, the personal inventory, and catalog scopes. */
function requestFor(catalog: ModelCatalogEntry[]) {
  return (method: string, params: { authProfileId?: string } = {}) => {
    if (method === "models.authStatus") {
      return sharedAuthStatus;
    }
    if (method === "users.listModelAccounts") {
      return { profileId: "person-a", accounts: [personalAccount], links: [] };
    }
    return params.authProfileId
      ? {
          // The previewed account sees its own catalog; it still offers another provider.
          models: [previewModel, other],
          accountSelection: {
            kind: "personal",
            authProfileId: params.authProfileId,
            label: personalAccount.label,
          },
        }
      : { models: catalog, accountSelection: { kind: "automatic", label: "Automatic" } };
  };
}

function sharedProfileDraft(
  options: {
    scopes?: string[];
    catalog?: ModelCatalogEntry[];
    preference?: NewSessionPreference;
  } = {},
) {
  const state = contextWith(options.catalog ?? [model], "openclaw");
  const { context, request } = state;
  const hello = context.gateway.snapshot.hello!;
  const scopes = options.scopes ?? ["operator.admin"];
  Object.assign(context.gateway.snapshot, {
    selfUser: { id: "person-a", name: "Person A" },
    hello: { ...hello, auth: { role: "operator", scopes } },
  });
  const answer = requestFor(options.catalog ?? [model]);
  let authStatus: ModelAuthStatusResult | Promise<ModelAuthStatusResult> = sharedAuthStatus;
  request.mockImplementation((method: string, params?: { authProfileId?: string }) =>
    Promise.resolve(method === "models.authStatus" ? authStatus : answer(method, params ?? {})),
  );
  const control = managed.make(() => undefined, vi.fn());
  const draw = () => renderControl(control, context, "main", agent);
  control.load(context, "main", true, {
    agent,
    ...(options.preference ? { preference: options.preference } : {}),
  });
  const renderProps = () =>
    control.renderProps({ agent, agentId: "main", context, sending: false });
  const view = () => renderProps().renderAccountSection?.(MODEL)?.viewProps(0);
  /** Wait until the draft's own reads have landed. */
  const settle = async () => {
    await vi.waitFor(() => expect(view()).toBeDefined());
    await vi.waitFor(() => expect(renderProps().modelCatalog.length).toBeGreaterThan(0));
  };
  /** Open the menu and wait for what it loads, then hand back a fresh view. */
  const open = async () => {
    await settle();
    view()!.onToggle();
    const expected = scopes.includes("operator.admin")
      ? (row: { value: string }) => row.value.startsWith("shared:")
      : () => true;
    await vi.waitFor(() => expect(view()!.options.some(expected)).toBe(true));
    await vi.waitFor(() => expect(view()!.options.length).toBeGreaterThan(1));
    return view()!;
  };
  const choose = (value: string) =>
    view()!.onSelect(value, { stopPropagation: () => undefined } as MouseEvent);
  const trigger = () => draw().querySelector<HTMLButtonElement>(".chat-controls__account-trigger");
  const option = (value: string) =>
    draw().querySelector<HTMLElement>(`[data-chat-account-option="${value}"]`);
  const authReads = () =>
    request.mock.calls.filter(([method]) => method === "models.authStatus").length;
  const scopedCatalogReads = () =>
    request.mock.calls.filter(
      ([method, params]) =>
        method === "models.list" && Boolean((params as { authProfileId?: string })?.authProfileId),
    ).length;
  return {
    control,
    context,
    request,
    draw,
    emitEvent: state.emitCatalogChanged,
    setAuthStatus: (next: ModelAuthStatusResult | Promise<ModelAuthStatusResult>) => {
      authStatus = next;
    },
    renderProps,
    view,
    settle,
    open,
    choose,
    trigger,
    option,
    authReads,
    scopedCatalogReads,
  };
}

async function openAccounts(draft: ReturnType<typeof sharedProfileDraft>) {
  await waitForSolid(() => expect(draft.trigger()).not.toBeNull());
  const picker = draft.draw().querySelector<HTMLDetailsElement>(".chat-controls__model-picker")!;
  if (!picker.open) {
    picker.querySelector<HTMLElement>("summary")!.click();
    flush();
  }
  return draft.open();
}

it("offers the Gateway's shared accounts in a draft and pins the first turn to one", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  // The menu asks its owner for the agent's shared profiles when it opens.
  await vi.waitFor(() =>
    expect(draft.request).toHaveBeenCalledWith("models.authStatus", { agentId: "main" }),
  );
  await waitForSolid(() => expect(draft.option("shared:anthropic:work")).not.toBeNull());
  // The provider's usable shared profiles are listed with their display name or kind.
  expect(draft.option("shared:anthropic:work")?.textContent).toContain("Work Team");
  expect(draft.option("shared:anthropic:manual")?.textContent).toContain("Shared API key");
  expect(draft.option("shared:anthropic:personal")).not.toBeNull();
  // Unusable credentials and other providers' profiles are not offered.
  expect(draft.option("shared:anthropic:gone")).toBeNull();
  expect(draft.option("shared:openai:work")).toBeNull();
  // Nothing is pinned until the operator chooses; the draft still defers to the agent default.
  expect(draft.control.modelForSubmission()).toBe("");
  draft.choose("shared:anthropic:work");
  flush();
  // A shared pin asks for no scoped catalog of its own.
  expect(draft.scopedCatalogReads()).toBe(0);
  // A shared pin needs no personal preview scope; the first turn carries `model@profile`.
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
  expect(draft.control.accountSelectionReady()).toBe(true);
  // Display and submission read the same source: the pin.
  expect(draft.renderProps().modelOverrides["new-session:main"]).toBe(MODEL);
});

it("reopens the draft's account menu after a shared-profile choice", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  expect(draft.view()!.selectedIdentity).toContain("Work Team");
  draft.view()!.onToggle();
  // No read may land between these calls, so a rebuilt inventory is the only reason the
  // reopened menu could be closed again — the churn the stable pin identity removes.
  expect(draft.view()!.open).toBe(true);
  expect(draft.view()!.selectedIdentity).toContain("Work Team");
});

it("allows the first turn when the agent's Automatic account is unusable but the pin is not", async () => {
  const blocked: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
    available: false,
    unavailableReason: "missing-auth",
    agentRuntime: { id: "claude", source: "model" },
  });
  const draft = sharedProfileDraft({ catalog: [blocked] });
  await openAccounts(draft);
  // Without a pin the plain catalog's missing auth blocks the draft.
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
    "No account is available for this model. Add one in Models.",
  );
  draft.choose("shared:anthropic:work");
  flush();
  // The pin supplies its own credentials, so the plain catalog cannot judge it.
  expect(draft.control.modelSelectionBlockedReason(agent)).toBeUndefined();
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
});

it("allows a pinned account while the draft keeps a runtime choice unavailable for auth", async () => {
  const blocked: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
    available: false,
    unavailableReason: "missing-auth",
    agentRuntime: { id: "claude", source: "model" },
  });
  const draft = sharedProfileDraft({
    catalog: [blocked],
    preference: { model: MODEL, agentRuntime: "claude" },
  });
  await openAccounts(draft);
  // An explicit runtime choice is the normal case: it is restored with the draft.
  expect(draft.control.agentRuntime).toBe("claude");
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
    "No account is available for this model. Add one in Models.",
  );
  draft.choose("shared:anthropic:work");
  flush();
  // Auth is what the pin supplies, so the runtime's missing-auth cannot block it.
  expect(draft.control.modelSelectionBlockedReason(agent)).toBeUndefined();
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
});

it("still blocks a runtime choice whose model is unavailable without a listed reason", async () => {
  const bare: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
    available: false,
    agentRuntime: { id: "claude", source: "model" },
  });
  const draft = sharedProfileDraft({
    catalog: [bare],
    preference: { model: MODEL, agentRuntime: "claude" },
  });
  await openAccounts(draft);
  // The base blocked this; a draft with no pin must keep blocking, whatever the reason.
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe("Models unavailable");
});

it("still blocks a pinned account when the model is unavailable for another reason", async () => {
  const cooling: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
    available: false,
    unavailableReason: "cooldown",
    agentRuntime: { id: "claude", source: "model" },
  });
  const draft = sharedProfileDraft({
    catalog: [cooling],
    preference: { model: MODEL, agentRuntime: "claude" },
  });
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  // A cooldown is not a credential the pin supplies.
  expect(draft.control.modelSelectionBlockedReason(agent)).toBeTruthy();
});

it("clears the personal preview when the draft leaves it", async () => {
  const draft = sharedProfileDraft({ catalog: [model, other] });
  await openAccounts(draft);
  const preview = () => draft.renderProps().modelCatalog;
  const personalOption = `account:${personalAccount.authProfileId}`;
  /** The personal rows load when the menu opens; reopen until they are listed. */
  const ensurePersonalOption = async () => {
    await vi.waitFor(() => {
      const current = draft.view()!;
      if (!current.open) {
        current.onToggle();
      }
      expect(current.options.some((row) => row.value === personalOption)).toBe(true);
    });
  };
  const startPreview = async () => {
    await draft.settle();
    await ensurePersonalOption();
    draft.view()!.onSelect(`account:${personalAccount.authProfileId}`, {
      stopPropagation: () => undefined,
    } as MouseEvent);
    await vi.waitFor(() => expect(preview()).toContain(previewModel));
    expect(draft.control.modelForSubmission()).toBe(`${MODEL}@${personalAccount.authProfileId}`);
  };
  /** Drop the plain catalog's retained facts, so a pending reload is what the draft shows. */
  const dropPlainCatalog = () =>
    invalidateModelCatalogCache(draft.context.gateway.snapshot.client!, { agentId: "main" });
  const expectPreviewGone = () => {
    expect(preview().map((entry) => entry.id)).not.toContain(previewModel.id);
    expect(draft.view()?.selectionKind).not.toBe("personal");
  };

  await startPreview();
  // Back to Automatic: the scoped preview catalog and its label must be gone, not stale.
  dropPlainCatalog();
  draft.view()!.onSelect("automatic", { stopPropagation: () => undefined } as MouseEvent);
  expectPreviewGone();

  await startPreview();
  // Choosing a shared profile replaces the personal preview the same way.
  dropPlainCatalog();
  draft.choose("shared:anthropic:work");
  expectPreviewGone();

  await startPreview();
  // A deliberate provider switch drops the preview too.
  dropPlainCatalog();
  draft.control.selectModel("openai/gpt-5.6-sol");
  expectPreviewGone();
});

it("re-reads the draft's shared profiles when the identity, agent, or menu changes", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  await vi.waitFor(() => expect(draft.authReads()).toBe(1));
  // Reopening reuses the connection-owned read and keeps the rows.
  draft.view()!.onToggle();
  const reopened = await draft.open();
  expect(reopened.options.some((row) => row.value === "shared:anthropic:work")).toBe(true);
  expect(draft.authReads()).toBe(1);

  // An identity change retires the connection's facts, so the next read starts over.
  Object.assign(draft.context.gateway.snapshot, { selfUser: { id: "person-b", name: "Person B" } });
  draft.control.load(draft.context, "main", true, { agent });
  await vi.waitFor(() => expect(draft.authReads()).toBe(2));

  // A new agent follows its own scope.
  const research: GatewayAgentRow = { ...agent, id: "research" };
  draft.control.load(draft.context, "research", true, { agent: research });
  await vi.waitFor(() =>
    expect(draft.request).toHaveBeenCalledWith("models.authStatus", { agentId: "research" }),
  );
});

const unavailableAuthStatus: ModelAuthStatusResult = {
  ts: 2,
  providers: [],
  unavailable: {
    code: "PREPARED_MODEL_AUTH_UNAVAILABLE",
    message: "Model authentication status is unavailable. Refresh Models after setup finishes.",
  },
};

it("keeps a pinned account and blocks the send while its credentials are unknown", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  draft.setAuthStatus(unavailableAuthStatus);
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() => expect(draft.control.modelSelectionBlockedReason(agent)).toBeTruthy());
  // An unavailable read is not a removal: the pin stays and is what would be sent.
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
  expect(draft.control.modelForSubmission()).not.toBe("");
  expect(draft.control.modelForSubmission()).not.toBe(MODEL);
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
    "Saved accounts aren’t confirmed yet. Reopen the menu to check again.",
  );
});

function authStatusWithPinStatus(
  status: "static" | "expiring" | "expired" | "missing",
  extra: Partial<ModelAuthStatusProfile> = {},
): ModelAuthStatusResult {
  return {
    ts: 2,
    providers: [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        status: "ok",
        profiles: [
          { profileId: "anthropic:personal", type: "oauth", status: "static" },
          { profileId: "anthropic:work", type: "oauth", status, ...extra },
          { profileId: "anthropic:manual", type: "api_key", status: "static" },
        ],
      },
    ],
  };
}

it("keeps a pin through an expired profile that may still refresh", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  // An expired profile is reported while a refresh claim may still settle.
  draft.setAuthStatus(authStatusWithPinStatus("expired"));
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  // Rows other than the pin appear only once the completed read lands, so this waits out
  // the unknown in-flight state before judging what the read concluded.
  await vi.waitFor(() =>
    expect(draft.view()!.options.map((row) => row.value)).toContain("shared:anthropic:manual"),
  );
  // The pin is not read as a removal: it stays out of the flat model and the send waits.
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
    "Saved accounts aren’t confirmed yet. Reopen the menu to check again.",
  );
  expect(draft.view()!.options.map((row) => row.value)).not.toContain("shared:anthropic:work");

  // A routine renewal stays unaffected.
  draft.setAuthStatus(authStatusWithPinStatus("expiring"));
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() => expect(draft.control.modelSelectionBlockedReason(agent)).toBeUndefined());
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);

  // A stored OAuth grant the owner cannot date is reported as `missing` while its access
  // and refresh credentials are still there (`auth-health.ts:93-107` via
  // `resolveOAuthStatus`); listing is not removal, so the pin stays and the send waits.
  draft.setAuthStatus(
    authStatusWithPinStatus("missing", { source: "saved", logoutSupported: true }),
  );
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() =>
    expect(draft.view()!.options.map((row) => row.value)).toContain("shared:anthropic:manual"),
  );
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
    "Saved accounts aren’t confirmed yet. Reopen the menu to check again.",
  );
  expect(draft.view()!.options.map((row) => row.value)).not.toContain("shared:anthropic:work");

  // Only absence from a completed read proves the account is gone.
  draft.setAuthStatus({
    ts: 2,
    providers: [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        status: "ok",
        profiles: [{ profileId: "anthropic:personal", type: "oauth", status: "static" }],
      },
    ],
  });
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() => expect(draft.control.modelForSubmission()).not.toContain("@"));
});

it("keeps a real runtime reason ahead of an unconfirmed account", async () => {
  const unsupported: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
    available: false,
    unavailableReason: "unsupported-runtime",
    agentRuntime: { id: "claude", source: "model" },
  });
  const draft = sharedProfileDraft({
    catalog: [unsupported],
    preference: { model: MODEL, agentRuntime: "claude" },
  });
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  draft.setAuthStatus(unavailableAuthStatus);
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() => expect(draft.control.modelSelectionBlockedReason(agent)).toBeTruthy());
  // The runtime's own refusal is what the operator reads, not the account notice.
  expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
    "This harness is unavailable for this model.",
  );
});

it("lets an inherited runtime's refusal outrank an unconfirmed account", async () => {
  // The runtime comes along with the model instead of the draft's own choice, so the
  // early explicit-runtime gate does not fire and only the raw catalog reason is left.
  const inherited: ModelCatalogEntry = testModel("anthropic", "claude-sonnet-4-6", {
    available: false,
    unavailableReason: "unsupported-runtime",
    agentRuntime: { id: "claude", source: "model" },
  });
  const draft = sharedProfileDraft({ catalog: [inherited], preference: { model: MODEL } });
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  draft.setAuthStatus(unavailableAuthStatus);
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  // Wait for the settled precedence itself: the transient account notice must not
  // satisfy this wait, otherwise the assertion could read an intermediate state.
  await vi.waitFor(() =>
    expect(draft.control.modelSelectionBlockedReason(agent)).toBe(
      "This harness is unavailable for this model.",
    ),
  );
});

it("restores a pinned account's rows and gate when the credential facts return", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  draft.setAuthStatus(unavailableAuthStatus);
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() => expect(draft.control.modelSelectionBlockedReason(agent)).toBeTruthy());
  // The known state returns; the pin and its rows come back with it.
  draft.setAuthStatus(sharedAuthStatus);
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() =>
    expect(draft.view()!.options.map((row) => row.value)).toContain("shared:anthropic:manual"),
  );
  expect(draft.control.modelSelectionBlockedReason(agent)).toBeUndefined();
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
});

it("drops a pinned account whose shared profile the connection no longer lists", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  draft.choose("shared:anthropic:work");
  flush();
  expect(draft.control.modelForSubmission()).toBe(`${MODEL}@anthropic:work`);
  // The replacement the credential change triggers is still in flight.
  const replacement = deferred<ModelAuthStatusResult>();
  draft.setAuthStatus(replacement.promise);
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  // Rows from the retired facts must not stay offered while that read is pending.
  expect(draft.view()!.options.map((row) => row.value)).not.toContain("shared:anthropic:manual");
  // The replacement no longer lists the pinned profile.
  replacement.resolve({
    ts: 2,
    providers: [
      {
        provider: "anthropic",
        displayName: "Anthropic",
        status: "ok",
        profiles: [
          { profileId: "anthropic:personal", type: "oauth", status: "static" },
          { profileId: "anthropic:manual", type: "api_key", status: "static" },
        ],
      },
    ],
  });
  // An orphaned pin must not keep the draft submittable.
  await vi.waitFor(() => expect(draft.control.modelForSubmission()).toBe(""));
  await vi.waitFor(() =>
    expect(draft.view()!.options.map((row) => row.value)).toContain("shared:anthropic:manual"),
  );
});

it("hides the shared rows through the admin check, not a forced-off flag", async () => {
  // Drive the owner and the renderer directly, so the admin check is the only variable.
  const owner = new DraftSharedProfileOwner({ notify: () => undefined, onChoose: () => undefined });
  const client = {
    request: vi.fn(async () => sharedAuthStatus),
  } as unknown as Parameters<typeof owner.load>[0];
  owner.load(client, "main");
  await vi.waitFor(() => expect(owner.result()).not.toBeNull());
  const selection = { kind: "automatic" as const, label: "Automatic" };
  const render = (scopes: string[]) => {
    const section = renderDraftAccountSection({
      owner: {},
      client,
      shared: owner,
      auth: { role: "operator", scopes },
      sending: false,
      selfUser: true,
      liveSelection: () => selection,
      ownsMetadata: () => true,
      chooseAutomatic: true,
      onSelectAccount: async () => true,
      onChooseAutomatic: () => undefined,
      onLoadAuth: () => undefined,
      onManage: () => undefined,
    });
    return (
      section(MODEL)
        ?.viewProps(0)
        .options.map((row) => row.value) ?? []
    );
  };
  const admin = render(["operator.admin"]);
  expect(admin).toContain("shared:anthropic:work");
  expect(admin).toContain("shared:anthropic:manual");
  const personalOnly = render(["operator.write"]);
  expect(personalOnly).not.toContain("shared:anthropic:work");
  expect(personalOnly).not.toContain("shared:anthropic:manual");
  // The operator's own menu still renders; only the shared rows are gated.
  expect(personalOnly).toContain("current");
});

// Covers the draft owner plus the real create-parameter builder. The later steps —
// dispatching sessions.create and the first turn's own behaviour on a Gateway — need a
// live Gateway and are not verifiable in this worktree.
it("builds the page's create parameters with the pinned model and profile", async () => {
  const fixture = createRepositoryFixture({ models: [model] });
  const client = fixture.context.gateway.snapshot.client!;
  Object.assign(client, {
    request: vi.fn(async (...args: [string, ...unknown[]]) => requestFor([model])(...args)),
  });
  Object.assign(fixture.context.gateway.snapshot, {
    selfUser: { id: "person-a", name: "Person A" },
  });
  const control = fixture.state.modelControl;
  control.load(fixture.context, "main", true, { agent });
  const section = () =>
    control
      .renderProps({ agent, agentId: "main", context: fixture.context, sending: false })
      .renderAccountSection?.(MODEL);
  try {
    await vi.waitFor(() => expect(section()?.viewProps(0).options.length ?? 0).toBeGreaterThan(1));
    section()!.viewProps(0).onToggle();
    await vi.waitFor(() =>
      expect(
        section()!
          .viewProps(0)
          .options.some((row) => row.value === "shared:anthropic:work"),
      ).toBe(true),
    );
    section()!
      .viewProps(0)
      .onSelect("shared:anthropic:work", {
        stopPropagation: () => undefined,
      } as MouseEvent);
    flush();
    const params = buildSelectedSessionCreateParams(fixture.state, {
      message: "hello",
      visibility: "normal",
    });
    expect(params.model).toBe(`${MODEL}@anthropic:work`);
  } finally {
    control.reset();
  }
});

it("keeps shared accounts out of the draft menu for operators without admin access", async () => {
  const draft = sharedProfileDraft({ scopes: ["operator.write"] });
  const opened = await openAccounts(draft);
  // The menu lists the operator's own choices.
  expect(opened.options.map((row) => row.value)).toContain("current");
  expect(draft.request).toHaveBeenCalledWith("users.listModelAccounts", {});
  // Only administrators consume the provider's shared profiles, so no auth read is issued.
  expect(draft.request).not.toHaveBeenCalledWith("models.authStatus", { agentId: "main" });
  expect(draft.option("manage")).not.toBeNull();
  expect(draft.option("shared:anthropic:work")).toBeNull();
  expect(draft.option("shared:anthropic:manual")).toBeNull();
});

// The cases below prove the menu is data-driven rather than tuned to one account list: they
// vary the count, the provider, and the credential kind, and use invented profile ids only.
const sharedRowValues = (view: { options: ReadonlyArray<{ value: string }> }) =>
  view.options.map((row) => row.value).filter((value) => value.startsWith("shared:"));

const invented = (
  profileId: string,
  type: "oauth" | "api_key" | "token",
): ModelAuthStatusResult["providers"][number]["profiles"][number] => ({
  profileId,
  type,
  status: "static",
});

const listing = (
  provider: string,
  profiles: ModelAuthStatusResult["providers"][number]["profiles"],
): ModelAuthStatusResult["providers"][number] => ({
  provider,
  displayName: provider,
  status: "ok",
  profiles,
});

const authListing = (...providers: ModelAuthStatusResult["providers"]): ModelAuthStatusResult => ({
  ts: 7,
  providers,
});

/** The menu section as the page renders it for one model reference. */
function sectionAt(draft: ReturnType<typeof sharedProfileDraft>, reference: string) {
  return () => draft.renderProps().renderAccountSection?.(reference)?.viewProps(0);
}

/** Opens the draft's menu for a reference other than the fixture's own model. */
async function openMenuAt(draft: ReturnType<typeof sharedProfileDraft>, reference: string) {
  await waitForSolid(() => expect(draft.trigger()).not.toBeNull());
  const picker = draft.draw().querySelector<HTMLDetailsElement>(".chat-controls__model-picker")!;
  if (!picker.open) {
    picker.querySelector<HTMLElement>("summary")!.click();
    flush();
  }
  const section = sectionAt(draft, reference);
  await vi.waitFor(() => expect(section()).toBeDefined());
  await vi.waitFor(() => expect(draft.renderProps().modelCatalog.length).toBeGreaterThan(0));
  section()!.onToggle();
  await vi.waitFor(() => expect(draft.authReads()).toBeGreaterThan(0));
  flush();
  await vi.waitFor(() => expect(section()!.options.length).toBeGreaterThan(1));
  return section()!;
}

it("offers zero, one, or many shared profiles of the selected provider", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  const three = ["alpha", "beta", "gamma"].map((suffix) =>
    invented(`anthropic:${suffix}`, "oauth"),
  );
  /** Re-reads the connection's facts and waits for the menu to list exactly these. */
  const setProfiles = async (profiles: ModelAuthStatusResult["providers"][number]["profiles"]) => {
    draft.setAuthStatus(authListing(listing("anthropic", profiles)));
    draft.emitEvent("chat.metadata.changed", { authChanged: true });
    await vi.waitFor(() =>
      expect(sharedRowValues(draft.view()!)).toEqual(profiles.map((p) => `shared:${p.profileId}`)),
    );
  };
  // An empty list offers no shared row at all, and no placeholder row either.
  await setProfiles([]);
  expect(draft.view()!.options.length).toBeGreaterThan(0);
  // Exactly one profile: exactly that row.
  await setProfiles(three.slice(0, 1));
  // Many: all of them, in the order the source lists them.
  await setProfiles(three.toReversed());
});

it("offers a non-Anthropic provider's two profiles and pins the first turn to one", async () => {
  const reference = "openai/gpt-5.6-sol";
  const draft = sharedProfileDraft({ catalog: [other], preference: { model: reference } });
  await openMenuAt(draft, reference);
  draft.setAuthStatus(
    authListing(
      listing("openai", [invented("openai:one", "token"), invented("openai:two", "token")]),
    ),
  );
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() =>
    expect(sharedRowValues(sectionAt(draft, reference)()!)).toEqual([
      "shared:openai:one",
      "shared:openai:two",
    ]),
  );
  sectionAt(draft, reference)()!.onSelect("shared:openai:one", {
    stopPropagation: () => undefined,
  } as MouseEvent);
  flush();
  // The choice pins the first message to that account, whichever provider owns it.
  expect(draft.control.modelForSubmission()).toBe(`${reference}@openai:one`);
  expect(draft.control.accountSelectionReady()).toBe(true);
});

it("offers oauth and api_key profiles side by side", async () => {
  const draft = sharedProfileDraft();
  await openAccounts(draft);
  draft.setAuthStatus(
    authListing(
      listing("anthropic", [
        invented("anthropic:alpha", "oauth"),
        invented("anthropic:beta", "api_key"),
      ]),
    ),
  );
  draft.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() =>
    expect(sharedRowValues(draft.view()!)).toEqual([
      "shared:anthropic:alpha",
      "shared:anthropic:beta",
    ]),
  );
  // The credential kind is described per profile rather than assumed for the provider.
  const describe = (value: string) =>
    draft.view()!.options.find((row) => row.value === value)?.description;
  expect(describe("shared:anthropic:alpha")).toBe("Shared subscription");
  expect(describe("shared:anthropic:beta")).toBe("Shared API key");
});

it("offers only the selected provider's shared profiles", async () => {
  const reference = "openai/gpt-5.6-sol";
  const both = authListing(
    listing("anthropic", [invented("anthropic:alpha", "oauth")]),
    listing("openai", [invented("openai:one", "token"), invented("openai:two", "token")]),
  );
  const onAnthropic = sharedProfileDraft();
  await openAccounts(onAnthropic);
  onAnthropic.setAuthStatus(both);
  onAnthropic.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() =>
    expect(sharedRowValues(onAnthropic.view()!)).toEqual(["shared:anthropic:alpha"]),
  );

  const onOpenai = sharedProfileDraft({ catalog: [other], preference: { model: reference } });
  await openMenuAt(onOpenai, reference);
  onOpenai.setAuthStatus(both);
  onOpenai.emitEvent("chat.metadata.changed", { authChanged: true });
  await vi.waitFor(() =>
    expect(sharedRowValues(sectionAt(onOpenai, reference)())).toEqual([
      "shared:openai:one",
      "shared:openai:two",
    ]),
  );
});
