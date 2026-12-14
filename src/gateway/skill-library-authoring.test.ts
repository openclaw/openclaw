import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { bindAgentToolExecutionLocation } from "../agents/agent-tool-metadata.js";
import { createToolSurfacePresentationForTest } from "../agents/tool-surface-plan.test-support.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createSkillLibraryTool } from "../agents/tools/skill-library-tool.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { listSkillLibrary, readSkillLibrary, saveSkillLibrary } from "../skills/library/service.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { linkEmail, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { decideTurnGrant } from "./operator-admission.js";
import type { OperatorScope } from "./operator-scopes.js";
import {
  libraryAuthority,
  type SkillLibraryRequestOwner,
} from "./server-methods/skills-library.js";
import {
  invalidateSkillAuthoringForOtherRequester,
  prepareGatewaySkillAuthoring,
  prepareGatewaySkillLibraryTurn,
} from "./skill-library-authoring.js";
import { createWorkerConnectionIdentity } from "./worker-environments/connection-identity.test-support.js";

// mock-isolation: ordinary authoring must not load archive or ClawHub import machinery.
vi.mock("../skills/library/import.js", () => {
  throw new Error("ordinary skill authoring must not load archive import runtime");
});

const catalogReleases: Array<() => void> = [];
const temps = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const release of catalogReleases.splice(0)) {
      release();
    }
    await closeStateDatabaseForTest();
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
    cleanup();
  }),
);
const content =
  "---\nname: ordinary\ndescription: An ordinary personal procedure\n---\n# Ordinary\nUse this procedure when asked.\n";
const sessionKey = "agent:main:shared";
const role = (scope: OperatorScope) => ({
  scopes: [scope],
  agents: "*" as const,
  sessions: { others: "view" as const },
});
const roles = (name: string, scope: OperatorScope) => ({
  gateway: {
    roles: {
      default: name,
      definitions: {
        [name]: role(scope),
        reader: role("operator.read"),
      },
    },
  },
});
const textResult = (
  result: Awaited<ReturnType<ReturnType<typeof createSkillLibraryTool>["execute"]>>,
) => JSON.parse(result.content.find((block) => block.type === "text")!.text!);
async function setup() {
  vi.stubEnv("OPENCLAW_STATE_DIR", temps.make("personal-authoring-"));
  const alice = ensureProfileForEmail("alice@example.test");
  const bob = ensureProfileForEmail("bob@example.test");
  catalogReleases.push((await prepareUserProfileCatalog()).release);
  const request = (profileId: string): SkillLibraryRequestOwner => ({
    client: {
      authenticatedUserProfile: { profileId },
      connect: { scopes: ["operator.read", "operator.write"] },
    } as SkillLibraryRequestOwner["client"],
    context: { getRuntimeConfig: () => ({}) } as SkillLibraryRequestOwner["context"],
  });
  return { alice, bob, request };
}
const grantFor = (owner: SkillLibraryRequestOwner) =>
  decideTurnGrant(owner.client?.connect.scopes ?? []);
const authoring = async (owner: SkillLibraryRequestOwner) =>
  (await prepareGatewaySkillAuthoring(owner, sessionKey, grantFor(owner)))!;
const prepareTurn = (owner: SkillLibraryRequestOwner, prepare = async () => {}) =>
  prepareGatewaySkillLibraryTurn({ owner, sessionKey, grant: grantFor(owner) }, prepare, () => {});
async function admitted(
  capability: NonNullable<Awaited<ReturnType<typeof prepareGatewaySkillAuthoring>>>,
  runId = "ordinary-turn",
  readOnly = false,
) {
  const admission = prepareSystemAgentRunAdmission({}, runId, "main", "test");
  const context = await admission.admit("embedded");
  capability.bind(context);
  const withCaller = <T>(call: () => T) =>
    withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        readOnly,
        operationalRunInstance: context.operationalRunInstance,
        receiptAuthority: () => true,
      },
      call,
    );
  return {
    close: admission.close,
    [Symbol.dispose]: admission.close,
    invoke: (input: Parameters<typeof capability.invoke>[0]) =>
      withCaller(() => capability.invoke(input)),
    assertWorkspaceCurrent: () => withCaller(() => capability.assertWorkspaceCurrent?.()),
    execute: (tool: ReturnType<typeof createSkillLibraryTool>, input: unknown) =>
      withCaller(() => tool.execute("test", input)),
    context,
  };
}

describe("human personal namespace authority", () => {
  it("refuses read-only content mutations while preserving reads and direct operator authoring", async () => {
    const { alice, request } = await setup();
    const owner = request(alice.id);
    const direct = libraryAuthority(owner);
    const saved = await saveSkillLibrary(direct, {
      slug: "ordinary",
      content,
      expectedRevision: null,
    });
    using run = await admitted(await authoring(owner), "read-only-turn", true);
    const before = await readSkillLibrary(direct, saved.entry.skillId);
    await expect(run.invoke({ action: "list" })).resolves.toMatchObject({
      entries: [expect.objectContaining({ skillId: saved.entry.skillId })],
    });
    await expect(run.invoke({ action: "read", skillId: saved.entry.skillId })).resolves.toEqual(
      before,
    );
    for (const action of [
      "create",
      "update",
      "share",
      "unshare",
      "transfer",
      "remove",
      "rollback",
    ] as const) {
      await expect(
        run.invoke({
          action,
          skillId: saved.entry.skillId,
          expectedRevision: saved.entry.revision,
          revision: saved.entry.revision,
          slug: "blocked",
          content: content + "Changed.\n",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("read-only") });
    }
    expect(await readSkillLibrary(direct, saved.entry.skillId)).toEqual(before);
    expect((await listSkillLibrary(direct)).entries).toHaveLength(1);
    await saveSkillLibrary(direct, {
      slug: "operator-created",
      content,
      expectedRevision: null,
    });
    expect((await listSkillLibrary(direct)).entries).toHaveLength(2);
  });

  it("activates only an accessible existing revision without changing read-only authority", async () => {
    const { alice, bob, request } = await setup();
    const owner = request(alice.id);
    const direct = libraryAuthority(owner);
    const saved = await saveSkillLibrary(direct, {
      slug: "ordinary",
      content,
      expectedRevision: null,
    });
    const privateSkill = await saveSkillLibrary(libraryAuthority(request(bob.id)), {
      slug: "private",
      content,
      expectedRevision: null,
    });
    setRuntimeConfigSnapshot({});
    const scope = { agentId: "main", sessionKey };
    await upsertSessionEntryCore(scope, {
      sessionId: "read-only-selection",
      updatedAt: 1,
      permissionMode: "read-only",
      visibility: "draft",
      createdActor: { type: "human", source: "profile", id: alice.id },
      skillLibrarySelections: [],
    });
    using run = await admitted(await authoring(owner), "read-only-activation", true);
    await expect(
      run.invoke({ action: "activate", skillId: privateSkill.entry.skillId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      run.invoke({ action: "activate", skillId: saved.entry.skillId, revision: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      run.invoke({
        action: "activate",
        skillId: saved.entry.skillId,
        revision: saved.entry.revision,
      }),
    ).resolves.toMatchObject({
      sessionActivation: "next-turn",
      selections: [{ skillId: saved.entry.skillId, revision: saved.entry.revision }],
    });
    expect(loadSessionEntry(scope)).toMatchObject({
      permissionMode: "read-only",
      skillLibrarySelections: [{ skillId: saved.entry.skillId, revision: saved.entry.revision }],
    });
    await expect(
      run.invoke({ action: "create", slug: "still-blocked", content }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("read-only") });
    expect(await readSkillLibrary(direct, saved.entry.skillId)).toMatchObject({ content });
  });

  it("decides workspace authority once, from the turn grant", async () => {
    const { alice, request } = await setup();
    const owner = request(alice.id);
    owner.client!.connect.scopes = ["operator.admin"];
    owner.context.getRuntimeConfig = () => roles("administrator", "operator.admin");
    const run = await admitted(await authoring(owner));
    const writer = await admitted(await authoring(request(alice.id)), "writer-turn");
    try {
      await expect(run.assertWorkspaceCurrent()).resolves.toBeUndefined();
      // A role change applies to the next turn; this admitted turn finishes.
      setUserProfileRole(alice.id, "reader");
      await expect(run.assertWorkspaceCurrent()).resolves.toBeUndefined();
      await expect(writer.assertWorkspaceCurrent()).rejects.toThrow("administrator authority");
    } finally {
      run.close();
      writer.close();
    }
  });

  it("returns the actual slug and personal namespace edit permissions while retaining operator administration", async () => {
    const { alice, bob, request } = await setup();
    const owner = request(alice.id);
    owner.client!.connect.scopes = ["operator.admin"];
    const other = await saveSkillLibrary(libraryAuthority(request(bob.id)), {
      slug: "bobs-slug",
      content,
      expectedRevision: null,
    });
    const capability = (await prepareTurn(owner))!;
    using run = await admitted(capability);
    const tool = createSkillLibraryTool(capability);
    const read = textResult(
      await run.execute(tool, { action: "read", skill_id: other.entry.skillId }),
    );
    expect(read).toMatchObject({ slug: "bobs-slug", name: other.entry.name, canEdit: false });
    await expect(
      run.invoke({
        action: "update",
        skillId: other.entry.skillId,
        expectedRevision: other.entry.revision,
        content: content + "Unauthorized edit.\n",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await listSkillLibrary(libraryAuthority(owner))).entries[0]?.canEdit).toBe(true);
    expect(await run.invoke({ action: "list" })).toMatchObject({
      entries: [expect.objectContaining({ skillId: other.entry.skillId, canEdit: false })],
    });
    const created = await run.invoke({ action: "create", slug: "my-slug", content });
    if (!("entry" in created)) {
      throw new Error("Expected receipt");
    }
    expect(await run.invoke({ action: "read", skillId: created.entry.skillId })).toMatchObject({
      entry: { slug: "my-slug", canEdit: true },
    });
    await run.invoke({
      action: "transfer",
      skillId: created.entry.skillId,
      expectedRevision: created.entry.revision,
    });
    expect(await run.invoke({ action: "read", skillId: created.entry.skillId })).toMatchObject({
      entry: { ownerProfileId: null, canEdit: false },
    });
    await expect(
      run.invoke({
        action: "update",
        skillId: created.entry.skillId,
        expectedRevision: created.entry.revision,
        content: content + "Team edit.\n",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("authors for the real requester inside another person's session and rejects a retained tool after close", async () => {
    const { bob, request } = await setup();
    const owner = request(bob.id);
    const capability = await authoring(owner);
    using run = await admitted(capability);
    const created = await run.invoke({ action: "create", slug: "ordinary", content });
    expect(created).toMatchObject({
      state: "published",
      target: "personal",
      entry: { ownerProfileId: bob.id },
      sessionActivation: "new-sessions",
    });
    expect((await listSkillLibrary(libraryAuthority(owner))).entries).toHaveLength(1);
    run.close();
    await expect(
      run.invoke({ action: "create", slug: "after-close", content }),
    ).rejects.toMatchObject({ code: "AUTHORITY_EXPIRED" });
  });
  it("requires admission, refuses synthetic authority, and invalidates a mixed-person steer", async () => {
    const { alice, bob, request } = await setup();
    const owner = request(alice.id);
    expect(
      await prepareGatewaySkillAuthoring(
        owner,
        "agent:main:shared",
        decideTurnGrant(["operator.read"]),
      ),
    ).toBeUndefined();
    expect(
      await prepareGatewaySkillAuthoring(
        { ...owner, client: { ...owner.client!, internal: { syntheticClient: true } } },
        "agent:main:shared",
        grantFor(owner),
      ),
    ).toBeUndefined();
    const capability = await authoring(owner);
    await expect(capability.invoke({ action: "list" })).rejects.toMatchObject({
      code: "AUTHORITY_EXPIRED",
    });
    using run = await admitted(capability);
    const alias = ensureProfileForEmail("alice-alias@example.test");
    linkEmail("alice-alias@example.test", alice.id);
    invalidateSkillAuthoringForOtherRequester("agent:main:shared", alias.id);
    await expect(run.invoke({ action: "list" })).resolves.toMatchObject({ entries: [] });
    invalidateSkillAuthoringForOtherRequester("agent:main:shared", bob.id);
    await expect(run.invoke({ action: "create", slug: "ambiguous", content })).rejects.toThrow(
      "fresh attributed",
    );
    expect((await listSkillLibrary(libraryAuthority(owner))).entries).toHaveLength(0);
  });
  it("enforces current roles at publication after staging", async () => {
    const { alice, request } = await setup();
    const owner = request(alice.id);
    owner.context.getRuntimeConfig = () => roles("writer", "operator.write");
    setUserProfileRole(alice.id, "writer");
    using run = await admitted(await authoring(owner));
    const saving = run.invoke({ action: "create", slug: "revoked", content });
    setUserProfileRole(alice.id, "reader");
    await expect(saving).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await listSkillLibrary(libraryAuthority(owner))).entries).toHaveLength(0);
  });
});

it("serves the worker skill library through the same Gateway capability and rejects a lost turn claim", async () => {
  const { alice, request } = await setup();
  const capability = await authoring(request(alice.id));
  const run = await admitted(capability, "worker-personal-turn");
  const { createWorkerGatewayToolRuntime } =
    await import("./worker-environments/worker-gateway-tool-runtime.js");
  const { createWorkerWorkshopCallRetention } =
    await import("./worker-environments/worker-session-tool-executor.js");
  const { createWorkerGatewayToolProxies } = await import("../worker/worker-gateway-tools.js");
  const claim = {
    sessionId: "shared",
    runId: "worker-personal-turn",
    claimId: "claim",
    placementGeneration: 1,
    owner: { kind: "worker" as const, environmentId: "environment", ownerEpoch: 1 },
  };
  let current = true;
  const assertCurrent = () => {
    if (!current) {
      throw new Error("claim lost");
    }
  };
  const hostTool = createSkillLibraryTool({
    ...capability,
    invoke: (input) =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:shared",
          operationalRunInstance: run.context.operationalRunInstance,
          receiptAuthority: () => {
            assertCurrent();
            return true;
          },
          workerTurnClaim: claim,
        },
        () => capability.invoke(input),
      ),
  });
  const retainCall = createWorkerWorkshopCallRetention();
  const retainedTool: AnyAgentTool = {
    ...hostTool,
    execute: (id, args, signal, onUpdate) =>
      retainCall(id, args, () => hostTool.execute(id, args, signal, onUpdate)),
  };
  bindAgentToolExecutionLocation(retainedTool, { kind: "gateway" });
  const runtime = createWorkerGatewayToolRuntime({
    assertCurrent,
    signal: new AbortController().signal,
    prepare: async () => ({
      tools: [retainedTool],
      presentation: createToolSurfacePresentationForTest(),
      policy: {
        workspaceOnly: true,
        readOnly: false,
        applyPatchEnabled: false,
        applyPatchWorkspaceOnly: true,
        imageSanitization: {},
      },
    }),
  });
  const identity = createWorkerConnectionIdentity(claim, {
    credentialHash: "synthetic",
    credentialExpiresAtMs: 1,
  });
  const proxy = createWorkerGatewayToolProxies(await runtime.getSurface(identity), {
    invokeGatewayTool: async (input, options) => ({
      type: "res",
      id: "test",
      ok: true,
      payload: await runtime.invoke(identity, input, {
        send: (frame) => options?.onUpdate?.(frame.payload.result),
      }),
    }),
    cancelGatewayTool: async (input) => ({
      type: "res",
      id: "test",
      ok: true,
      payload: runtime.cancel(input),
    }),
  })[0]!;
  try {
    const files = [
      { path: "scripts/edit.sh", content: "#!/bin/sh\nprintf original", executable: true },
      { path: "scripts/keep.sh", content: "#!/bin/sh\nprintf preserved", executable: true },
      { path: "data.bin", content: "AP+A", encoding: "base64" as const },
    ];
    const create = () => ({
      action: "create",
      name: "worker-created",
      proposal_content: content,
      files,
    });
    const result = await proxy.execute("create-1", create());
    expect(JSON.stringify(result)).toContain(alice.id);
    expect((await listSkillLibrary(libraryAuthority(request(alice.id)))).entries).toHaveLength(1);
    expect(await proxy.execute("create-1", create())).toEqual(result);
    const entry = (await listSkillLibrary(libraryAuthority(request(alice.id)))).entries[0]!;
    const read = async (artifact_path: string) =>
      textResult(
        await proxy.execute(artifact_path, {
          action: "read",
          skill_id: entry.skillId,
          artifact_path,
        }),
      );
    const update = (id: string, revision: string, patch: Record<string, unknown>) =>
      proxy.execute(id, {
        action: "update",
        skill_id: entry.skillId,
        expected_revision: revision,
        ...patch,
      });
    expect(await read("scripts/edit.sh")).toMatchObject({
      slug: "worker-created",
      artifactPath: "scripts/edit.sh",
      content: "#!/bin/sh\nprintf original",
      contentIncluded: true,
    });
    await update("edit-helper", entry.revision, {
      files: [{ path: "scripts/edit.sh", content: "#!/bin/sh\nprintf changed" }],
    });
    const edited = await readSkillLibrary(libraryAuthority(request(alice.id)), entry.skillId);
    expect(edited.content).toBe(content);
    expect(edited.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining(files[2]),
        expect.objectContaining({ ...files[1], encoding: "utf8" }),
        expect.objectContaining({
          ...files[0],
          content: "#!/bin/sh\nprintf changed",
          encoding: "utf8",
        }),
      ]),
    );
    expect(
      await update("stale-edit", entry.revision, {
        files: [{ path: "scripts/edit.sh", content: "stale" }],
      }),
    ).toMatchObject({ details: { status: "error" } });
    for (const [index, patch] of [
      { files: [{ path: "SKILL.md", content: "wrong channel" }] },
      {
        files: [
          { path: "a", content: "one" },
          { path: "A", content: "two" },
        ],
      },
      {
        files: [{ path: "scripts/edit.sh", content: "conflict" }],
        delete_files: ["scripts/edit.sh"],
      },
      { delete_files: ["../escape"] },
    ].entries()) {
      expect(await update(`invalid-${index}`, edited.entry.revision, patch)).toMatchObject({
        details: { status: "error" },
      });
    }
    await update("delete-helper", edited.entry.revision, {
      delete_files: ["scripts/keep.sh"],
    });
    const removed = await readSkillLibrary(libraryAuthority(request(alice.id)), entry.skillId);
    expect(removed.files.map((file) => file.path)).toEqual(["data.bin", "scripts/edit.sh"]);
    const unchanged = await update("empty-upserts", removed.entry.revision, {
      files: [],
    });
    expect(textResult(unchanged)).toMatchObject({ state: "unchanged" });
    current = false;
    await expect(
      proxy.execute("create-2", {
        action: "create",
        name: "lost-claim",
        proposal_content: content,
      }),
    ).rejects.toThrow("claim lost");
  } finally {
    await runtime.close();
    run.close();
  }
});
