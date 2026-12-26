import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildSelectedSessionCreateParams } from "./draft-create-params.ts";
import { createRepositoryFixture } from "./draft-place-state.test-support.ts";
import { resolveDraftSessionPlacement } from "./draft-session-placement.ts";
import {
  decodeIdentityPreferences,
  decodePalettePreference,
  type NewSessionWhere,
} from "./preferences.ts";

const repository = {
  identity: "acme/private-repo",
  cloneUrl: "https://ghe.example.test/acme/private-repo.git",
};
const branchedRepository = { ...repository, defaultBranch: "main" };

function delayedCatalog(
  { browser }: ReturnType<typeof createRepositoryFixture>,
  project = repository,
) {
  let ready = false;
  vi.spyOn(browser, "projectsReady", "get").mockImplementation(() => ready);
  vi.spyOn(browser, "defaultRemoteProject", "get").mockImplementation(() =>
    ready ? project : null,
  );
  vi.spyOn(browser, "defaultRemoteProjectProfileId", "get").mockImplementation(() =>
    ready ? "aws" : "",
  );
  return () => {
    ready = true;
  };
}

describe("DraftPlaceState configured repository defaults", () => {
  it.each(["saved", "active"] as const)(
    "validates %s clone selections using the accepted Git URL forms",
    (source) => {
      for (const host of ["ghe.example.test", "old.ghe.example.test"]) {
        for (const cloneUrl of [
          `https://${host}/acme/private-repo.git`,
          `ssh://git@${host}/acme/private-repo.git`,
          `git@${host}:acme/private-repo.git`,
        ]) {
          const configured = createRepositoryFixture();
          const project = { identity: "acme/private-repo", cloneUrl };
          configured.readPreference.mockReturnValue(
            source === "saved" ? { remoteProject: project } : {},
          );
          vi.spyOn(configured.browser, "projectsReady", "get").mockReturnValue(true);
          vi.spyOn(configured.browser, "githubHost", "get").mockReturnValue("ghe.example.test");
          configured.state.adoptAgentDefaults();
          if (source === "active") {
            configured.state.selectRemoteProject(project);
          }
          configured.state.restorePreferenceSelections();
          expect(configured.browser.remoteProject, cloneUrl).toEqual(
            host === "ghe.example.test" ? project : null,
          );
        }
      }
    },
  );

  it.each(["saved-repository", "explicit"] as const)(
    "keeps a %s destination when the default repository catalog arrives later",
    (source) => {
      const destinations: NewSessionWhere[] = [
        { kind: "cloud", id: "selected-worker" },
        { kind: "device", id: "desktop" },
        { kind: "auto-device" },
        ...(source === "explicit" ? [{ kind: "local" } as const] : []),
      ];
      for (const where of destinations) {
        const configured = createRepositoryFixture({
          cloudProfiles: [
            { id: "aws", providerId: "crabbox" },
            { id: "selected-worker", providerId: "crabbox" },
          ],
        });
        configured.readPreference.mockReturnValue(
          source === "explicit" ? {} : { where, remoteProject: repository },
        );
        const publishCatalog = delayedCatalog(configured);
        vi.spyOn(configured.browser, "projectsLoading", "get").mockImplementation(
          () => !configured.browser.projectsReady,
        );
        configured.state.adoptAgentDefaults();
        configured.state.restorePreferenceSelections();
        if (source === "explicit") {
          if (where.kind === "cloud") {
            configured.state.selectCloudProfile(where.id);
          } else {
            configured.state.selectDevice(
              where.kind === "device" ? where.id : "",
              where.kind === "auto-device",
            );
          }
        }
        expect(configured.state.preferenceSelection().where).toEqual(where);
        expect(configured.state.placementPreferenceReady).toBe(false);

        publishCatalog();
        configured.state.restorePreferenceSelections();
        expect(configured.browser.remoteProject?.identity).toBe("acme/private-repo");
        expect(configured.state.preferenceSelection().where, where.kind).toEqual(where);
        expect(configured.state.placementPreferenceReady).toBe(true);
      }
    },
  );

  it.each([
    "initial cloud",
    "paired device",
    "removed device",
    "confirmed Local",
    "reset to Local",
  ])(
    "preserves %s placement when typing starts before the repository catalog loads",
    (scenario) => {
      const f = createRepositoryFixture();
      onTestFinished(() => f.state.modelControl.reset());
      const publishCatalog = delayedCatalog(f);
      vi.spyOn(f.browser, "projectsLoading", "get").mockImplementation(
        () => !f.browser.projectsReady,
      );
      const verification = vi.spyOn(f.gateway.inventory, "verifyMissingDevice");
      verification.mockReturnValue("paired");
      const device = { kind: "device", id: "desktop" } as const;
      f.readPreference.mockReturnValue(scenario === "initial cloud" ? {} : { where: device });
      f.state.agentsHydrated = true;
      f.state.adoptAgentDefaults();
      f.state.restorePreferenceSelections();
      expect(f.state.placementPreferenceReady).toBe(false);
      expect(f.state.deviceId).toBe(scenario === "initial cloud" ? "" : "desktop");

      if (scenario === "removed device" || scenario === "confirmed Local") {
        f.state.synchronizeDraftDestination(scenario === "removed device");
        verification.mockReturnValue("deleted");
        f.state.restorePreferenceSelections();
        expect(f.state.preferenceSelection().where).toEqual({ kind: "local", keepLocal: true });
      }
      if (scenario === "confirmed Local" || scenario === "reset to Local") {
        f.readPreference.mockReturnValue({ where: { kind: "local" } });
        f.state.reconcileExternalPreferences(false);
        expect(f.state.preferenceSelection().where).toEqual({ kind: "local", keepLocal: true });
      }

      f.state.synchronizeDraftDestination(true);
      if (scenario !== "initial cloud") {
        f.readPreference.mockReturnValue({ where: { kind: "device", id: "active-mac" } });
        f.state.reconcileExternalPreferences(true);
        f.state.adoptAgentDefaults({ preserveSelectedAgent: true, preserveSelectedFolder: true });
        f.state.restorePreferenceSelections();
      }
      publishCatalog();
      f.state.restorePreferenceSelections();
      expect(f.state.placementPreferenceReady).toBe(true);
      expect(f.browser.remoteProject?.identity).toBe(repository.identity);
      const target = resolveDraftSessionPlacement({ sessionKey: "", target: null }, f.state);
      if (scenario === "initial cloud") {
        expect(target).toMatchObject({ kind: "profile", profileId: "aws" });
      } else if (scenario === "paired device") {
        expect(target).toEqual({ kind: "device", deviceId: "desktop" });
      } else {
        expect(target).toBeNull();
      }
    },
  );

  it("keeps a recovered prompt on Local when a model save reapplies repository defaults", () => {
    const f = createRepositoryFixture();
    onTestFinished(() => f.state.modelControl.reset());
    delayedCatalog(f)();
    const verification = vi.spyOn(f.gateway.inventory, "verifyMissingDevice");
    verification.mockReturnValue("paired");
    f.readPreference.mockReturnValue({ where: { kind: "device", id: "deleted-mac" } });
    f.state.agentsHydrated = true;
    f.state.adoptAgentDefaults();
    f.state.restorePreferenceSelections();
    expect(f.state.deviceId).toBe("deleted-mac");

    f.state.synchronizeDraftDestination(true);
    verification.mockReturnValue("deleted");
    f.state.restorePreferenceSelections();
    expect(f.state.remotePlacement).toBe(false);
    expect(f.state.placementPreferenceReady).toBe(true);

    const replacement = { kind: "device", id: "active-mac" } as const;
    f.readPreference.mockReturnValue({ where: replacement });
    f.state.reconcileExternalPreferences(true);
    expect(f.state.remotePlacement).toBe(false);
    f.state.adoptAgentDefaults({ preserveSelectedAgent: true, preserveSelectedFolder: true });
    f.state.restorePreferenceSelections();
    expect(f.browser.remoteProject?.identity).toBe(repository.identity);
    expect(resolveDraftSessionPlacement({ sessionKey: "", target: null }, f.state)).toBeNull();
    expect(
      buildSelectedSessionCreateParams(f.state, {
        message: "Keep my typed prompt",
        visibility: "normal",
      }).message,
    ).toBe("Keep my typed prompt");

    verification.mockReturnValue("paired");
    f.state.resetDraft();
    f.state.adoptAgentDefaults();
    f.state.restorePreferenceSelections();
    expect(f.state.preferenceSelection().where).toEqual(replacement);
  });

  it("loads the fallback agent's repository destination after a device agent disappears", () => {
    const f = createRepositoryFixture();
    onTestFinished(() => f.state.modelControl.reset());
    delayedCatalog(f)();
    vi.spyOn(f.gateway.inventory, "verifyMissingDevice").mockReturnValue("paired");
    f.readPreference.mockReturnValue({ where: { kind: "device", id: "desktop" } });
    f.state.agentsHydrated = true;
    f.state.adoptAgentDefaults();
    f.state.restorePreferenceSelections();
    expect(f.state.deviceId).toBe("desktop");

    f.state.invalidateGatewayDiscovery(false);
    const roster = f.context.agents.state.agentsList!;
    roster.agents = [{ id: "other", workspace: "/other" }];
    f.readPreference.mockReturnValue({});
    f.state.agentsHydrated = true;
    f.state.adoptAgentDefaults({ preserveSelectedAgent: true, preserveSelectedFolder: true });
    f.state.restorePreferenceSelections();
    expect(f.state.agentId).toBe("other");
    expect(f.state.folder).toBe("/other");
    expect(resolveDraftSessionPlacement({ sessionKey: "", target: null }, f.state)).toMatchObject({
      kind: "profile",
      profileId: "aws",
    });
  });

  it.each(["agent", "palette"] as const)(
    "keeps the %s device reset on Local when reopening a configured repository",
    (source) => {
      const f = createRepositoryFixture();
      onTestFinished(() => f.state.modelControl.reset());
      const selection = {
        where: { kind: "local", keepLocal: true },
        folder: "/workspace",
        remoteProject: repository,
      };
      const decoded =
        source === "agent"
          ? decodeIdentityPreferences({ "new-session.v1:main": selection }).main
          : decodePalettePreference({ agentId: "main", selection })?.selection;
      f.readPreference.mockReturnValue(expectDefined(decoded, "saved session preference"));
      const publish = delayedCatalog(f);
      f.state.adoptAgentDefaults();
      f.state.restorePreferenceSelections();
      publish();
      f.state.restorePreferenceSelections();
      expect(f.browser.remoteProject?.identity).toBe(repository.identity);
      expect(resolveDraftSessionPlacement({ sessionKey: "", target: null }, f.state)).toBeNull();
      expect(f.state.preferenceSelection().where).toEqual(selection.where);
    },
  );

  it.each(["unrelated branch", "missing worker", "saved local"] as const)(
    "restores configured repository placement: %s",
    (scenario) => {
      const noRef = scenario === "unrelated branch";
      const missing = scenario === "missing worker";
      const legacy = scenario === "saved local";
      const f = createRepositoryFixture();
      const project = noRef ? repository : branchedRepository;
      f.readPreference.mockReturnValue(
        noRef
          ? { folder: "/workspace", baseRef: "gateway/old-branch" }
          : {
              folder: "/workspace",
              remoteProject: project,
              ...(legacy ? { baseRef: "topic/saved", where: { kind: "local" as const } } : {}),
            },
      );
      let ready = missing;
      vi.spyOn(f.browser, "projectsReady", "get").mockImplementation(() => ready);
      vi.spyOn(f.browser, "defaultRemoteProject", "get").mockImplementation(() =>
        legacy && !ready ? null : project,
      );
      vi.spyOn(f.browser, "defaultRemoteProjectProfileId", "get").mockImplementation(() =>
        legacy && !ready ? "" : missing ? "missing-worker-profile" : "aws",
      );
      if (noRef) {
        vi.spyOn(f.browser, "projectsLoading", "get").mockImplementation(() => !ready);
      }
      f.state.adoptAgentDefaults();
      f.state.restorePreferenceSelections();
      expect(f.browser.remoteProject).toBeNull();
      if (missing) {
        expect(f.state).toMatchObject({ remoteRepository: undefined, cloudProfileId: "" });
        return;
      }
      expect(f.state.placementPreferenceReady).toBe(false);
      ready = true;
      f.state.restorePreferenceSelections();
      expect(f.state.cloudProfileId).toBe("aws");
      f.state.reconcileExternalPreferences();
      expect(f.state.cloudProfileId).toBe("aws");
      if (legacy) {
        expect(f.browser.remoteProject?.cloneUrl).toBe(repository.cloneUrl);
        expect(f.state.remoteRepository).toEqual({ url: repository.cloneUrl, ref: "topic/saved" });
        return;
      }
      expect(f.browser.remoteProject).toEqual(repository);
      expect(f.state.baseRef).toBe("");
      expect(f.state.remoteRepository).toEqual({ url: repository.cloneUrl });
      expect(
        buildSelectedSessionCreateParams(f.state, {
          message: "Inspect the issue",
          visibility: "normal",
        }),
      ).toMatchObject({ message: "", repository: { url: repository.cloneUrl } });
      expect(f.state.placementPreferenceReady).toBe(true);
      f.persistPreference.mockClear();
      f.state.clearProjectSelection();
      expect(f.persistPreference).toHaveBeenCalledWith(
        "main",
        "/workspace",
        expect.objectContaining({ defaultRepositoryOptOut: true, remoteProject: null }),
      );
    },
  );
});
