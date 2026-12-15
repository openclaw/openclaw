import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createSkillLibraryTool } from "../agents/tools/skill-library-tool.js";
import { listSkillLibrary, saveSkillLibrary } from "../skills/library/service.js";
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
) {
  const admission = prepareSystemAgentRunAdmission({}, runId, "main", "test");
  const context = await admission.admit("embedded");
  capability.bind(context);
  const withCaller = <T>(call: () => T) =>
    withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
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
