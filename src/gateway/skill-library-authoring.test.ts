import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createSkillLibraryTool } from "../agents/tools/skill-library-tool.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { listSkillLibrary, readSkillLibrary, saveSkillLibrary } from "../skills/library/service.js";
import { closeAgentAndStateDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.test-support.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { linkEmail, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { decideTurnGrant } from "./operator-admission.js";
import type { OperatorScope } from "./operator-scopes.js";
import { isReplayedUserInput, queuedChatInputAdmission } from "./queued-chat-input-admission.js";
import {
  libraryAuthority,
  type SkillLibraryRequestOwner,
} from "./server-methods/skills-library.js";
import {
  invalidateSkillAuthoringForOtherRequester,
  prepareGatewaySkillAuthoring,
  prepareGatewaySkillLibraryTurn,
} from "./skill-library-authoring.js";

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
    try {
      await closeAgentAndStateDatabasesForTest();
    } finally {
      clearRuntimeConfigSnapshot();
      vi.unstubAllEnvs();
    }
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
const prepareTurn = (owner: SkillLibraryRequestOwner) =>
  prepareGatewaySkillLibraryTurn(
    { owner, sessionKey, grant: grantFor(owner) },
    async () => {},
    () => {},
  );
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
    execute: (tool: ReturnType<typeof createSkillLibraryTool>, input: unknown) =>
      withCaller(() => tool.execute("test", input)),
    context,
  };
}

describe("human personal namespace authority", () => {
  it("recognizes only the waiting message itself as its author's replayed input", () => {
    const operatorAuthority = {};
    const client = (internal: object) =>
      ({ internal: { syntheticClient: true, ...internal } }) as never;
    const target = { runId: "waiting", message: {} };
    const waiting = { target, restoredChatSend: true, operatorAuthority };
    const own = client({ operatorRunAuthority: operatorAuthority });
    const replay = (admission: object) =>
      queuedChatInputAdmission.run(admission as never, () => isReplayedUserInput("waiting", own));
    expect(replay({ target, operatorAuthority })).toBe(false);
    expect(replay({ target, operatorAuthority, recoverQueuedInput: {} })).toBe(false);
    for (const kind of ["external_user", "inter_session", "internal_system"]) {
      expect(replay({ ...waiting, target: { ...target, message: { provenance: { kind } } } })).toBe(
        kind === "external_user",
      );
    }
    queuedChatInputAdmission.run(waiting as never, () => {
      expect(isReplayedUserInput("waiting", own)).toBe(true);
      expect(isReplayedUserInput("another-run", own)).toBe(false);
      expect(isReplayedUserInput("waiting", client({ operatorRunAuthority: {} }))).toBe(false);
      const relay = client({ operatorRunAuthority: operatorAuthority, agentToolCaller: {} });
      expect(isReplayedUserInput("waiting", relay)).toBe(false);
    });
  });

  it("lets only a person's replayed message use their library after a restart", async () => {
    const { alice, bob, request } = await setup();
    const owner = request(alice.id);
    owner.client!.internal = { syntheticClient: true, approvalRuntime: true };
    expect(await authoring(owner)).toBeUndefined();
    using run = await admitted(await authoring({ ...owner, replayedUserInput: true }));
    const saved = await run.invoke({ action: "create", slug: "replayed", content });
    expect(saved).toMatchObject({ entry: { ownerProfileId: alice.id } });
    await expect(listSkillLibrary(libraryAuthority(request(bob.id)))).resolves.toMatchObject({
      entries: [],
    });
  });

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

  it("decides shared-skill authoring from the turn grant, not the profile count", async () => {
    const { alice, request } = await setup();
    const owner = request(alice.id);
    owner.client!.connect.scopes = ["operator.admin"];
    owner.context.getRuntimeConfig = () => roles("administrator", "operator.admin");
    const admin = await authoring(owner);
    expect(admin).toMatchObject({ defaultTarget: "workspace", multipleProfiles: true });
    expect(admin.assertWorkspaceCurrent).toBeUndefined();
    expect(await authoring(request(alice.id))).toMatchObject({ defaultTarget: "personal" });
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
