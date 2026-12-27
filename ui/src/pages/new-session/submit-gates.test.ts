import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectsCheckoutOptionsResult,
  ProjectsListResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { CHAT_ROUTE_READY_EVENT } from "../chat/chat-history-events.ts";
import { createDraftFixture, resetSubmissionMocks } from "./draft-submission-flow.test-support.ts";
import { replaceBrowserPreference } from "./preferences.ts";

const SILENT_SUBMIT_GATES = ["submitting", "empty-draft"];
const projectMethods = [
  "sessions.create",
  "projects.list",
  "projects.checkoutOptions",
  "worktrees.branches",
];
const adminScopes = ["operator.admin", "operator.read", "operator.write"];
type Fixture = ReturnType<typeof createDraftFixture>;
type FixtureOptions = Parameters<typeof createDraftFixture>[0];
type RecoveryCreate = Parameters<Fixture["flow"]["pendingPlacement"]["stageCreate"]>[0];
type SubmitGate = NonNullable<ReturnType<Fixture["flow"]["submitBlock"]>>["gate"];
function expectGate(flow: Fixture["flow"], gate?: SubmitGate, reason?: string) {
  expect(flow.submitBlock()).toEqual(gate ? { gate, reason } : undefined);
  expect(flow.canSubmit()).toBe(gate === undefined);
  expect(flow.submitDisabledReason()).toBe(reason);
}
const agent = (overrides: Record<string, unknown>) => ({
  id: "main",
  workspace: "/workspace",
  ...overrides,
});
function deviceFixture(
  id: string,
  runtime: Record<string, unknown>,
  options: { available?: () => number; deviceFolders?: true; model?: string } = {},
) {
  return withMessage({
    scopes: adminScopes,
    methods: ["environments.list", "sessions.create", "sessions.dispatch"],
    agents: [
      agent({
        agentRuntime: runtime,
        ...(options.model ? { workspaceGit: false, model: { primary: options.model } } : {}),
      }),
    ],
    request: replies({
      "environments.list": async () => ({
        environments: [
          {
            id: `node:${id}`,
            type: "node",
            status: "available",
            sessionHost: true,
            ...(options.deviceFolders ? { workerHost: { deviceFolders: true } } : {}),
            workerSlots: { total: 1, available: options.available?.() ?? 1 },
          },
        ],
        profiles: [],
      }),
    }),
  });
}
function restoreCreate(
  flow: Fixture["flow"],
  options: Pick<RecoveryCreate, "target" | "message" | "createParams">,
) {
  const params = flow.pendingPlacement.stageCreate({
    agentId: "main",
    gatewayUrl: "ws://gateway.example",
    recoveryScope: "principal-a",
    ...options,
  });
  flow.releasePendingPlacementOwner();
  flow.restorePendingPlacementRecovery("ws://gateway.example", "principal-a");
  return params;
}
const replies = (methods: Record<string, () => Promise<unknown>>) => (method: string) =>
  methods[method]?.() ?? Promise.resolve({});
function withMessage(options: FixtureOptions = {}, setup?: (fixture: Fixture) => void) {
  const fixture = createDraftFixture(options);
  fixture.flow.setMessage("hello");
  setup?.(fixture);
  return fixture;
}
function unavailableModel(reason: "missing-auth" | "auth-failed" | "cooldown") {
  return { id: "gpt-5.6-luna", provider: "openai", available: false, unavailableReason: reason };
}

afterEach(resetSubmissionMocks);

describe("DraftSubmissionFlow submit gates", () => {
  it.each(["registered", "cloned"] as const)(
    "submits a guest's path-redacted %s project as an isolated worktree",
    async (source) => {
      const availability = createDeferred<ProjectsCheckoutOptionsResult>();
      const { place, flow, context, request } = withMessage({
        scopes: ["operator.sessions.read", "operator.sessions.write"],
        methods: projectMethods,
        selfUser: { id: "guest" },
        request: replies({
          "projects.list": async () => ({
            projects: [{ id: "registered", displayName: "Registered Project", source }],
          }),
          "projects.checkoutOptions": () => availability.promise,
          "worktrees.branches": async () => {
            throw new Error("missing scope: operator.write");
          },
        }),
      });
      await place.browser.refreshProjects();
      place.selectProjectId("registered");
      expect(place.checkoutVisible).toBe(true);
      expect(flow.canSubmit()).toBe(false);
      availability.resolve({ current: false, worktree: true });
      await availability.promise;
      expect(place.worktree).toBe(true);
      expect(flow.submitBlock()).toBeUndefined();
      vi.mocked(context.sessions.createResult).mockRejectedValueOnce(
        new Error("project registered is unavailable; re-register the project"),
      );
      await flow.submit();
      expect(context.sessions.createResult).toHaveBeenCalledOnce();
      const params = vi.mocked(context.sessions.createResult).mock.calls[0]?.[0];
      expect(params).toMatchObject({ projectId: "registered", worktree: true });
      expect(params).not.toHaveProperty("worktreeBaseRef");
      expect(params).not.toHaveProperty("cwd");
      expect(flow.error).toContain("re-register the project");
      expect(place.worktree).toBe(true);
      expect(place.browser.projectId).toBe("registered");
      expect(flow.submitBlock()).toBeUndefined();
      expect(request.mock.calls.filter(([method]) => method === "worktrees.branches")).toEqual([]);
    },
  );

  it("retries a restored existing-folder create after its device stops offering free slots", async () => {
    let freeSlots = 1;
    const { place, flow, gateway } = deviceFixture(
      "runner",
      {
        id: "openclaw",
        source: "agent",
        cloudPlacementExecutionMode: "remote-exec",
        devicePlacement: { requiredNodeCommands: [], consumesWorkerSlot: true },
      },
      { available: () => freeSlots, deviceFolders: true },
    );
    await gateway.refreshCloudProfiles();
    restoreCreate(flow, {
      target: { kind: "device", deviceId: "runner" },
      message: "Keep my folder",
      createParams: {
        agentId: "main",
        message: "",
        deviceFolder: { deviceId: "runner", path: "/srv/project" },
      },
    });
    expect(place.deviceFolder).toEqual({ deviceId: "runner", path: "/srv/project" });
    freeSlots = 0;
    await gateway.refreshCloudProfiles();
    expect(place.deviceFolderAvailable).toBe(false);
    expect(flow.submitBlock()).toBeUndefined();
  });

  it("keeps device-folder attachments in the draft and names the next step", async () => {
    const { place, flow, gateway } = deviceFixture(
      "runner",
      {
        id: "openclaw",
        source: "agent",
        cloudPlacementExecutionMode: "remote-exec",
        devicePlacement: { requiredNodeCommands: [], consumesWorkerSlot: true },
      },
      { deviceFolders: true },
    );
    await gateway.refreshCloudProfiles();
    place.selectDevice("runner");
    place.selectDeviceFolder("/srv/project");
    const image = {
      id: "shot",
      fileName: "shot.png",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,aQ==",
    };
    flow.attachmentDraft.replace([image]);
    expectGate(
      flow,
      "folder",
      "A session in an existing device folder can’t start with attachments. Remove them and start the session, then send images in the chat. Refer to other files by their path in the folder.",
    );
    expect(flow.attachmentDraft.attachments).toEqual([image]);
    flow.attachmentDraft.replace([]);
    expect(flow.submitBlock()).toBeUndefined();
  });

  it.each(["retry", "choose-workspace"] as const)(
    "retains a saved project after failed discovery until %s resolves the choice",
    async (recovery) => {
      replaceBrowserPreference("ws://gateway.example", "main", {
        workspace: "/workspace",
        folder: "/workspace",
        projectId: "registered",
      });
      const discovery = createDeferred<ProjectsListResult>();
      const availability = createDeferred<ProjectsCheckoutOptionsResult>();
      let projects = discovery.promise;
      const { place, flow, context } = withMessage({
        methods: projectMethods,
        scopes: adminScopes,
        request: (method) =>
          method === "projects.list"
            ? projects
            : method === "projects.checkoutOptions"
              ? availability.promise
              : Promise.resolve({ repositoryStatus: "not_git", branches: [] }),
      });
      const read = place.browser.refreshProjects();
      expectGate(flow, "preference-restore", "Restoring your last session setup…");
      await flow.submit();
      expect(context.sessions.createResult).not.toHaveBeenCalled();
      discovery.reject(new Error("Project discovery unavailable"));
      await read;
      place.restorePreferenceSelections();

      expect(place.preferenceSelection().projectId).toBe("registered");
      expectGate(flow, "preference-restore", "Your saved project didn’t load. Choose a workspace.");
      await flow.submit();
      await flow.submit(undefined, true);
      expect(context.sessions.createResult).not.toHaveBeenCalled();

      if (recovery === "choose-workspace") {
        place.applyFolder("/workspace");
      } else {
        projects = Promise.resolve({
          projects: [{ id: "registered", displayName: "Registered", source: "registered" }],
        });
        const retry = place.browser.refreshProjects();
        expectGate(flow, "preference-restore", "Restoring your last session setup…");
        await retry;
        place.restorePreferenceSelections();
        availability.resolve({ current: true, worktree: true });
        await availability.promise;
      }
      expect(flow.canSubmit()).toBe(true);
      await flow.submit();
      expect(context.sessions.createResult).toHaveBeenCalledOnce();
      const params = vi.mocked(context.sessions.createResult).mock.calls[0]?.[0];
      if (recovery === "retry") {
        expect(params).toHaveProperty("projectId", "registered");
      } else {
        expect(params).not.toHaveProperty("projectId");
      }
    },
  );

  it("waits for the configured default repository before admitting the first session", async () => {
    const discovery = createDeferred<ProjectsListResult>();
    const { place, flow, context } = withMessage({
      methods: ["sessions.create", "projects.list"],
      request: (method) => (method === "projects.list" ? discovery.promise : Promise.resolve({})),
    });
    const read = place.browser.refreshProjects();
    expect(place.browser.projectsLoading).toBe(true);
    expect(flow.canSubmit()).toBe(false);
    await flow.submit();
    expect(context.sessions.createResult).not.toHaveBeenCalled();

    discovery.resolve({
      projects: [],
      defaultRepository: {
        identity: "acme/private-repo",
        url: "https://github.com/acme/private-repo.git",
        ref: "main",
      },
    });
    await read;
    place.restorePreferenceSelections();
    expect(flow.canSubmit()).toBe(true);
    await flow.submit();
    expect(context.sessions.createResult).toHaveBeenCalledWith(
      expect.objectContaining({ projectGitUrl: "https://github.com/acme/private-repo.git" }),
      expect.objectContaining({ reconciliation: "background" }),
    );
  });

  it.each([
    {
      reason: "missing-auth",
      message: "No account is available for this model. Add one in Models.",
    },
    {
      reason: "auth-failed",
      message: "Authentication failed. Review the provider credential or sign-in, then retry.",
    },
    { reason: "cooldown", message: undefined },
  ] as const)(
    "blocks new sessions only for actionable $reason model availability",
    async ({ reason, message }) => {
      const { context, flow, place } = withMessage({
        modelCatalog: async () => ({
          models: [{ ...unavailableModel(reason), name: "GPT-5.6 Luna" }],
        }),
      });
      const modelControl = place.modelControl;
      modelControl.load(context, "main", true, { agent: place.selectedAgent() });
      await modelControl.metadataRead;
      expectGate(flow, message ? "model-unavailable" : undefined, message);
    },
  );

  it("blocks restored Auto-review on a host-only model until the user changes permissions", async () => {
    const agentRuntime = {
      id: "acp-antigravity",
      source: "model",
      nativePermissionsLabel: "Antigravity",
    };
    const { context, flow, place } = createDraftFixture({
      modelCatalog: async () => ({
        models: [{ provider: "acp-antigravity", id: "auto", name: "Antigravity", agentRuntime }],
      }),
    });
    flow.restoreDraftState({
      message: "Review changes",
      attachments: [],
      visibility: "normal",
      permissionMode: "workspace",
    });
    place.modelControl.load(context, "main", true, { agent: place.selectedAgent() });
    await place.modelControl.metadataRead;
    place.modelControl.selectModel("acp-antigravity/auto");
    expectGate(
      flow,
      "permission-mode",
      "Auto-review isn’t available for Antigravity. Choose another model or permission mode.",
    );
    expect(flow.permissionMode).toBe("workspace");
    flow.setPermissionMode(undefined);
    expectGate(flow);
  });

  it.each(["creating", "dispatching"] as const)(
    "retries a retained personal-account $0 without consulting the neutral draft model",
    async (phase) => {
      const { context, flow, place } = createDraftFixture({
        methods: ["sessions.create", "sessions.dispatch"],
        scopes: adminScopes,
        modelCatalog: async () => ({ models: [unavailableModel("missing-auth")] }),
      });
      place.modelControl.load(context, "main", true, { agent: place.selectedAgent() });
      await vi.waitFor(() =>
        expect(place.modelControl.modelSelectionBlockedReason(place.selectedAgent())).toContain(
          "No account is available",
        ),
      );
      const createParams = restoreCreate(flow, {
        target: { kind: "profile", profileId: "cloud" },
        message: "Resume the original personal-account task",
        createParams: {
          agentId: "main",
          message: "",
          model: "openai/gpt-5.6-luna@personal:person-a:openai:one",
          worktree: true,
        },
      });
      expect(createParams).not.toBeNull();
      const key = flow.pendingPlacement.sessionKey;
      if (phase === "dispatching") {
        expect(flow.pendingPlacement.promoteToDispatching(key)).toBe(true);
      }
      expect(flow.submitBlock()).toBeUndefined();
      flow.pendingPlacement.recoveryScope = "principal-b";
      expect(flow.submitBlock()?.gate).toBe("placement-recovery");
      flow.pendingPlacement.recoveryScope = "principal-a";
      const hello = context.gateway.snapshot.hello!;
      hello.auth!.scopes = ["operator.read"];
      expect(flow.submitBlock()?.gate).toBe("access");
      hello.auth!.scopes = adminScopes;

      context.placementStartup.start = vi.fn();
      vi.mocked(context.sessions.createResult).mockResolvedValue({
        key,
        initialRun: { status: "idle" },
      });
      vi.mocked(context.navigateAndWait).mockImplementation(async () => {
        queueMicrotask(() => document.dispatchEvent(new Event(CHAT_ROUTE_READY_EVENT)));
      });
      await flow.submit();

      if (phase === "creating") {
        expect(context.sessions.createResult).toHaveBeenCalledExactlyOnceWith(createParams, {
          reconciliation: "background",
          signal: expect.any(AbortSignal),
        });
      } else {
        expect(context.sessions.createResult).not.toHaveBeenCalled();
      }
      expect(context.placementStartup.start).toHaveBeenCalledExactlyOnceWith({
        recovery: expect.objectContaining({
          sessionKey: key,
          message: "Resume the original personal-account task",
          phase: "dispatching",
        }),
        persistRecovery: true,
        mode: phase === "dispatching" ? "recover" : "dispatch",
        createdAt: expect.any(Number),
      });
      expect(flow.error).toBeNull();
    },
  );

  it.each([
    ["empty draft", () => createDraftFixture()],
    ["gateway disconnected", () => withMessage({ phase: "connecting" })],
    [
      "attachment reads pending",
      () =>
        withMessage({}, ({ flow }) =>
          flow.attachmentDraft.reads.updatePending(flow.attachmentDraft.reads.readSignal, 1),
        ),
    ],
    ["no agents", () => withMessage({ agents: [] })],
    ["sessions.create absent", () => withMessage({ methods: [] })],
    [
      "outcome unknown",
      () => withMessage({}, ({ flow }) => flow.markPendingPlacementUnavailable("gateway-changed")),
    ],
  ] as const)("keeps the %s gate visible", (_name, build) => {
    const { flow } = build();
    const block = flow.submitBlock();
    expect(block).toBeDefined();
    expect(flow.canSubmit()).toBe(false);
    if (!(SILENT_SUBMIT_GATES as readonly string[]).includes(block?.gate ?? "")) {
      expect(block?.reason).toBeTruthy();
      expect(flow.submitDisabledReason()).toBe(block?.reason);
      flow.noteBlockedSubmitAttempt();
      expect(flow.blockedSubmitNotice({ includePageRendered: true })).toBe(block?.reason);
    }
  });

  it("admits a ready draft without a disabled reason", () => {
    const { flow } = withMessage();
    expectGate(flow);
  });

  it("keeps an attempted-submit notice across gates and retires it when ready", async () => {
    const { flow, context } = withMessage();
    const snapshot = context.gateway.snapshot;
    const scopes = snapshot.hello!.auth!.scopes;
    snapshot.phase = "connecting";
    expect(flow.blockedSubmitNotice()).toBeUndefined();
    await flow.submit();
    const firstReason = flow.submitDisabledReason();
    expect(flow.blockedSubmitNotice()).toBe(firstReason);

    snapshot.phase = "connected";
    snapshot.hello!.auth!.scopes = [];
    expect(flow.blockedSubmitNotice()).toBe(flow.submitDisabledReason());
    expect(flow.blockedSubmitNotice()).not.toBe(firstReason);

    snapshot.hello!.auth!.scopes = scopes;
    flow.synchronizeSubmission();
    expect(flow.blockedSubmitNotice()).toBeUndefined();
    snapshot.phase = "connecting";
    expect(flow.blockedSubmitNotice()).toBeUndefined();
  });

  it("retires attempted-submit feedback when the draft is cleared before readiness", async () => {
    const { flow, context } = withMessage();
    const snapshot = context.gateway.snapshot;
    snapshot.phase = "connecting";
    await flow.submit();
    expect(flow.blockedSubmitNotice()).toBeTruthy();

    flow.setMessage("");
    snapshot.phase = "connected";
    flow.synchronizeSubmission();
    expectGate(flow, "empty-draft");
    expect(flow.blockedSubmitNotice()).toBeUndefined();

    snapshot.phase = "connecting";
    flow.synchronizeSubmission();
    expect(flow.blockedSubmitNotice()).toBeUndefined();
    expect(context.sessions.createResult).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "rejected", "write-denied", "admin-denied", "forbidden"] as const)(
    "keeps saved worktree submission gated until discovery succeeds (%s)",
    async (result) => {
      replaceBrowserPreference("ws://gateway.example", "main", {
        folder: "/workspace",
        worktree: true,
      });
      const discovery = createDeferred<unknown>();
      let branches = discovery.promise;
      const { context, flow, place } = withMessage({
        scopes:
          result === "write-denied"
            ? ["operator.sessions.read", "operator.sessions.write"]
            : ["operator.read", "operator.write"],
        agents: [agent({ workspaceGit: true, model: { primary: "openai/gpt-5.6-luna" } })],
        request: replies({ "worktrees.branches": () => branches }),
      });

      expect(flow.canSubmit()).toBe(false);
      expect(flow.submitDisabledReason()).toBeTruthy();
      expect(flow.blockedSubmitNotice()).toBeUndefined();

      await flow.submit();
      expect(context.sessions.createResult).not.toHaveBeenCalled();
      expect(flow.blockedSubmitNotice()).toBe(flow.submitDisabledReason());

      const git = { repositoryStatus: "git", branches: ["main"], defaultBranch: "main" };
      const missingScope =
        result === "write-denied"
          ? "operator.write"
          : result === "admin-denied"
            ? "operator.admin"
            : undefined;
      if (missingScope) {
        discovery.reject(
          gatewayRequestError("FORBIDDEN", `missing scope: ${missingScope}`, {
            details: { code: "MISSING_SCOPE", missingScope, requiredScopes: [missingScope] },
          }),
        );
      } else if (result === "forbidden") {
        discovery.reject(
          new GatewayRequestError({ code: "FORBIDDEN", message: "Git discovery not allowed" }),
        );
      } else if (result === "rejected") {
        discovery.reject(new Error("branch lookup unavailable"));
      } else {
        discovery.resolve({ ...git, repositoryStatus: result });
      }
      await discovery.promise.catch(() => undefined);
      expect(place.repository.kind).toBe(
        missingScope || result === "forbidden" ? "forbidden" : "unavailable",
      );
      expect(place.preferenceSelection().worktree).toBe(true);
      expect(flow.submitBlock()).toEqual({
        gate: "worktree-unavailable",
        reason: missingScope
          ? `You need ${missingScope.slice("operator.".length)} access to check Git for this folder. Ask an admin for access.`
          : result === "forbidden"
            ? "You don’t have permission to check Git for this folder. Ask an admin for access."
            : "Couldn’t verify Git for this folder. Try again.",
      });
      expect(flow.blockedSubmitNotice()).toBe(flow.submitDisabledReason());
      await flow.submit();
      await flow.submit(undefined, true);
      expect(flow.message).toBe("hello");
      flow.setMessage("");
      flow.attachmentDraft.replace([
        { id: "notes", mimeType: "text/plain", fileName: "notes.txt" },
      ]);
      await flow.submit();
      expect(context.sessions.createResult).not.toHaveBeenCalled();
      expect(place.worktree).toBe(true);
      expect(flow.attachmentDraft.attachments).toHaveLength(1);
      flow.attachmentDraft.replace([]);
      flow.setMessage("start something");
      branches = Promise.resolve(git);
      if (missingScope || result === "forbidden") {
        context.gateway.snapshot.hello!.auth!.scopes = adminScopes;
        place.invalidateGatewayDiscovery(false);
        place.adoptAgentDefaults();
      } else {
        place.clearProjectSelection();
      }
      await branches;
      await vi.waitFor(() => expect(flow.canSubmit()).toBe(true));
      expect(flow.blockedSubmitNotice()).toBeUndefined();
      expect(flow.submitDisabledReason()).toBeUndefined();
      await flow.submit();
      expect(context.sessions.createResult).toHaveBeenCalledWith(
        expect.objectContaining({ worktree: true }),
        expect.anything(),
      );
    },
  );

  it.each(["forbidden", "unavailable"] as const)(
    "explains %s Git discovery for a retained device checkout",
    async (result) => {
      const fixture = deviceFixture(
        "build-mac",
        {
          id: "device-runtime",
          source: "model",
          devicePlacement: { requiredNodeCommands: [], consumesWorkerSlot: false },
        },
        { model: "openai/gpt-5.6-luna" },
      );
      await fixture.gateway.refreshCloudProfiles();
      await vi.waitFor(() => expect(fixture.place.devices()).toHaveLength(1));
      fixture.place.selectDevice("build-mac");
      const discovery = createDeferred<unknown>();
      fixture.request.mockImplementation((method) =>
        method === "worktrees.branches" ? discovery.promise : Promise.resolve({}),
      );
      fixture.place.applyFolder("/previously-allowed");
      fixture.context.gateway.snapshot.hello!.auth!.scopes = ["operator.read", "operator.write"];
      discovery.reject(
        result === "forbidden"
          ? gatewayRequestError("FORBIDDEN", "missing scope: operator.admin", {
              details: {
                code: "MISSING_SCOPE",
                missingScope: "operator.admin",
                requiredScopes: ["operator.admin"],
              },
            })
          : new Error("Git discovery unavailable"),
      );
      await discovery.promise.catch(() => undefined);
      expectGate(
        fixture.flow,
        "worktree-unavailable",
        result === "forbidden"
          ? "You need admin access to check Git for this folder. Ask an admin for access."
          : "OpenClaw can’t use this folder to start the session on a device. Choose New workspace to start without existing files, or pick a repository.",
      );
      await fixture.flow.submit();
      expect(fixture.context.sessions.createResult).not.toHaveBeenCalled();
      expect(fixture.place).toMatchObject({
        deviceId: "build-mac",
        folder: "/previously-allowed",
        worktree: true,
        freshWorkspace: false,
      });
      expect(fixture.flow.message).toBe("hello");
    },
  );

  it("blocks a retained device choice when the selected runtime cannot dispatch there", async () => {
    const fixture = deviceFixture(
      "build-mac",
      {
        id: "cloud-only",
        cloudPlacementSupported: true,
        devicePlacementSupported: false,
        source: "model",
      },
      { model: "openai/gpt-5.6-sol" },
    );
    await fixture.gateway.refreshCloudProfiles();
    await vi.waitFor(() => expect(fixture.place.devices()).toHaveLength(1));
    fixture.place.selectDevice("build-mac");

    expectGate(fixture.flow, "device-runtime", "This harness doesn’t support paired devices.");
    expect(fixture.request).not.toHaveBeenCalledWith("node.list", expect.anything());
  });

  it.each([
    {
      checkFailed: false,
      pickerReason: "This session can’t use this project.",
      submitReason: "This session can’t use this project. Choose another project or workspace.",
    },
    {
      checkFailed: true,
      pickerReason: "Couldn’t check the checkout. Select the project again to retry.",
      submitReason: "Couldn’t check the checkout. Select the project again to retry.",
    },
  ])(
    "guides composer recovery for an unavailable project (checkFailed=$checkFailed)",
    async ({ checkFailed, pickerReason, submitReason }) => {
      const { place, flow } = withMessage({
        methods: projectMethods,
        request: replies({
          "projects.list": async () => ({
            projects: [{ id: "garden", displayName: "Garden plans", source: "registered" }],
          }),
          "projects.checkoutOptions": async () => {
            if (checkFailed) {
              throw new Error("Checkout options unavailable");
            }
            return { current: false, worktree: false };
          },
        }),
      });
      await place.browser.refreshProjects();
      place.selectProjectId("garden");
      await place.repositoryState.checkoutRead?.completed.catch(() => undefined);

      expect(place.currentCheckoutUnavailableReason).toBe(pickerReason);
      expectGate(flow, "folder", submitReason);
    },
  );

  it("keeps read-only submit copy and neutral picker copy for an unavailable project", async () => {
    const { place, flow } = withMessage({
      scopes: ["operator.read"],
      methods: projectMethods,
      request: replies({
        "projects.list": async () => ({
          projects: [{ id: "garden", displayName: "Garden plans", source: "registered" }],
        }),
        "projects.checkoutOptions": async () => ({ current: false, worktree: false }),
      }),
    });
    await place.browser.refreshProjects();
    place.selectProjectId("garden");
    await place.repositoryState.checkoutRead?.completed.catch(() => undefined);

    expect(place.currentCheckoutUnavailableReason).toBe("This session can’t use this project.");
    expectGate(flow, "access", "You don’t have permission to create a session.");
  });
});
