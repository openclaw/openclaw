import { expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import { upsertAuthProfileAsync } from "../../agents/auth-profiles/profiles.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../../agents/auth-profiles/store-runtime.js";
import type { OAuthCredential } from "../../agents/auth-profiles/types.js";
import type { ProviderPlugin } from "../../plugins/types.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { WizardCancelledError } from "../../wizard/prompts.js";
import { runModelsAuthLoginFlowCore, runModelsAuthLoginFlowForGateway } from "./auth.js";

const { resolvePluginProvidersCore } = vi.hoisted(() => ({ resolvePluginProvidersCore: vi.fn() }));
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.runtime.js")>()),
  resolvePluginProvidersCore,
}));
vi.mock("./auth-refresh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-refresh.js")>()),
  refreshProviderAuthAfterLogin: async () => "refreshed",
  refreshRunningGatewayAuthState: async () => "gateway-unreachable",
}));

const provider = "account-name-fixture";
const personal = `${provider}:personal`;
const work = `${provider}:work`;
const explicit = `${provider}:explicit`;
const email = "person@example.invalid";
function credential(accountId: string | undefined, access: string): OAuthCredential {
  return {
    type: "oauth",
    provider,
    ...(accountId ? { accountId } : {}),
    access,
    refresh: "fixture-refresh",
    expires: 2_000_000_000_000,
    email,
  };
}

it.each([
  { scenario: "first account", first: true, offer: false },
  { scenario: "added account", offer: true, name: "Work" },
  { scenario: "added account from an older client", offer: false, legacyClient: true },
  { scenario: "keep the existing email as default", offer: true, answer: email },
  {
    scenario: "save an accepted suggestion when the profile has no label",
    offer: true,
    noEmail: true,
    answer: "Example",
    name: "Example",
  },
  { scenario: "chat without optional text", offer: false, chat: true },
  { scenario: "reconnect", offer: false, reconnect: true, name: "Existing work name" },
  {
    scenario: "same account without a custom name",
    offer: false,
    reconnect: true,
    useWorkSlot: true,
    unnamed: true,
  },
  {
    scenario: "forced reconnect",
    offer: false,
    reconnect: true,
    force: true,
    name: "Existing work name",
  },
  {
    scenario: "keep the name on a verified shared-only reconnect",
    offer: false,
    reconnect: true,
    sharedMatcher: true,
    name: "Existing work name",
  },
  {
    scenario: "do not reuse the name when the shared matcher rejects the account",
    offer: true,
    reconnect: true,
    sharedMatcher: true,
    useWorkSlot: true,
    replace: true,
    answer: "Replacement",
    name: "Replacement",
  },
  { scenario: "added explicit profile", offer: true, explicit: true, name: "Work" },
  {
    scenario: "reconnect to the same account in an explicit slot",
    offer: false,
    reconnect: true,
    useWorkSlot: true,
    name: "Existing work name",
  },
  {
    scenario: "replace the account in a named explicit slot",
    offer: true,
    reconnect: true,
    useWorkSlot: true,
    replace: true,
    answer: "Replacement",
    name: "Replacement",
  },
  {
    scenario: "replace a different OAuth account without a provider matcher",
    offer: true,
    reconnect: true,
    useWorkSlot: true,
    noMatcher: true,
    replace: true,
    answer: "Replacement",
    name: "Replacement",
  },
  {
    scenario: "do not reuse an OAuth name when the account is unknown",
    offer: true,
    reconnect: true,
    useWorkSlot: true,
    noMatcher: true,
    noIdentity: true,
    answer: "Replacement",
    name: "Replacement",
  },
  { scenario: "cancel the name without losing the account", offer: true, cancel: true },
  { scenario: "failed name prompt leaves the account saved", offer: true, promptError: true },
  { scenario: "reports a concurrent name-write miss", offer: true, updateMiss: true },
])("keeps sign-in and labeling independent: $scenario", async (test) => {
  await withOpenClawTestState({ label: "models-auth-account-name" }, async (state) => {
    await state.writeConfig({
      agents: {
        entries: { main: { workspace: state.workspaceDir } },
        defaults: { modelPolicy: { allow: [`${provider}/*`] } },
      },
      plugins: { enabled: false },
    });
    const readStore = () => loadAuthProfileStoreWithoutExternalProfilesAsync();
    if (!test.first) {
      await upsertAuthProfileAsync({
        profileId: personal,
        credential: credential("personal", "personal-access"),
      });
    }
    if (test.reconnect) {
      await upsertAuthProfileAsync({
        profileId: work,
        credential: {
          ...credential(test.noIdentity ? undefined : "work", "old-access"),
          ...(!test.unnamed && { displayName: "Existing work name" }),
        },
      });
    }
    const inputId = test.reconnect ? `${provider}:provider-chosen-id` : work;
    const accountId = test.noIdentity ? undefined : test.replace ? "replacement" : "work";
    const savedId = test.explicit ? explicit : work;
    const matchAccount: NonNullable<ProviderPlugin["auth"][number]["matchesSharedAccount"]> = (
      next,
      previous,
    ) =>
      next.type === "oauth" &&
      previous.type === "oauth" &&
      next.provider === previous.provider &&
      next.accountId === previous.accountId;
    const plugin: ProviderPlugin = {
      id: provider,
      label: "Example",
      auth: [
        {
          id: "oauth",
          label: "Example login",
          kind: "oauth",
          ...(test.sharedMatcher
            ? { matchesSharedAccount: matchAccount, matchesPersonalAccount: () => false }
            : test.noMatcher
              ? {}
              : { matchesPersonalAccount: matchAccount }),
          run: async () => ({
            notes: ["Synthetic provider note"],
            profiles: [
              {
                profileId: inputId,
                credential: {
                  ...credential(accountId, "new-access"),
                  ...(test.noEmail ? { email: undefined } : {}),
                },
              },
            ],
          }),
        },
      ],
    };
    resolvePluginProvidersCore.mockReturnValue([plugin]);
    let credentialWasSavedDuringPrompt = false;
    const note = vi.fn(async () => {});
    const text = vi.fn(async () => {
      expect(note).toHaveBeenCalledWith("Synthetic provider note", "Provider notes");
      credentialWasSavedDuringPrompt = (await readStore()).profiles[savedId]?.type === "oauth";
      if (test.cancel || test.chat) {
        throw new WizardCancelledError();
      }
      if (test.promptError) {
        throw new Error("Synthetic terminal input failure");
      }
      if (test.updateMiss) {
        await upsertAuthProfileAsync({
          profileId: savedId,
          credential: {
            ...credential(accountId, "new-access"),
            refresh: "refreshed-during-prompt",
          },
        });
      }
      return test.answer ?? " Work ";
    });
    const plain = vi.fn(async () => {});
    const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
    const prompter = {
      ...createWizardPrompter({ text, plain, note }),
      optionalText: text,
    };
    const runLogin = test.chat ? runModelsAuthLoginFlowCore : runModelsAuthLoginFlowForGateway;
    await expect(
      runLogin(
        {
          provider,
          prompter,
          credentialOnly: true,
          ...(test.force ? { force: true } : {}),
          ...(test.useWorkSlot
            ? { profileId: work }
            : test.explicit
              ? { profileId: explicit }
              : {}),
          runtime,
        },
        !test.legacyClient,
      ),
    ).resolves.toMatchObject({ profiles: [{ profileId: savedId }] });

    expect(text).toHaveBeenCalledTimes(test.offer ? 1 : 0);
    if (test.offer) {
      expect(text).toHaveBeenCalledWith(
        expect.objectContaining({ initialValue: test.noEmail ? "Example" : email }),
      );
      expect(credentialWasSavedDuringPrompt).toBe(true);
    }
    const saved = (await readStore()).profiles[savedId];
    expect(saved).toMatchObject({ type: "oauth", access: "new-access" });
    expect(saved?.displayName).toBe(test.name);
    if (test.updateMiss || test.promptError) {
      expect(plain).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          "choose Rename for this account in Settings → Models → Provider access",
        ),
        { optional: true },
      );
      expect(runtime.error).not.toHaveBeenCalled();
    } else {
      expect(plain).not.toHaveBeenCalled();
    }
  });
});
