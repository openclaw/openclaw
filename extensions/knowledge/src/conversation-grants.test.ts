import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import { Check } from "typebox/value";
import { expect, it } from "vitest";
import { featurePrincipal } from "./access.js";
import { ATTACHMENT_CHUNK_BYTES } from "./attachment-contract.js";
import { attachWorkspaceFile } from "./attachment-file.js";
import { contract } from "./contract.js";
import { createKnowledgeService } from "./service.js";
import { parsePolicy } from "./stores-config.js";
import type { GrantChangeInput } from "./stores-contract.js";
import { Stores } from "./stores.js";
import {
  afterTest,
  defaultOrder,
  hostApi,
  operatorContext,
  toolContext,
  useTestTempDirs,
} from "./test-support.js";

const tempDirs = useTestTempDirs();
const GROUP = "agent:main:discord:channel:123";

async function fixture(options = {}) {
  const base = tempDirs.make("knowledge-grants-");
  const services: any = [];
  let capability: any;
  const host = hostApi(base, {
    agents: ["main", "research"],
    policy: { operatorRead: true, writesEnabled: true },
    ...options,
    extra: {
      registerService: (s: any) => services.push(s),
      registerMemoryCapability: (c: any) => (capability = c),
    },
  });
  const service = createKnowledgeService(host.api);
  afterTest(() => services.forEach((s: any) => s.stop()));
  const admin = operatorContext(host.api, ["operator.admin"]);
  const owner = toolContext(host.api, "main");
  const sessionIds = new Map<string, string>();
  const chat = (sessionKey: string) => {
    sessionIds.set(sessionKey, sessionIds.get(sessionKey) ?? randomUUID());
    return toolContext(host.api, "main", {
      kind: "conversation",
      agentId: "main",
      sessionKey,
      sessionId: sessionIds.get(sessionKey),
    });
  };
  const save = (ctx: FeatureInvocationContext, title: string) =>
    service.save_page(
      { requestId: randomUUID(), title, type: "note", body: title + " body." },
      ctx,
    );
  const titles = async (ctx: FeatureInvocationContext) =>
    (await service.records_detail({}, ctx)).records.map((r) => r.title).toSorted(defaultOrder);
  const grant = async (sessionKey: string, access: GrantChangeInput["access"], context = admin) => {
    const input = {
      expectedRevision: (await service.stores_snapshot({}, admin)).grants.revision,
      sessionKey,
      access,
    };
    expect(Check(contract.operations.stores_grant.input, input)).toBeTruthy();
    const result = await service.stores_grant(input, context);
    expect(Check(contract.operations.stores_grant.output, result), JSON.stringify(result)).toBe(
      true,
    );
    return result;
  };
  return {
    ...host,
    services,
    service,
    admin,
    owner,
    chat,
    save,
    titles,
    grant,
    capability: () => capability,
  };
}

it("an owner grant lets a group read, save, or both in the agent's private knowledge", async () => {
  const f = await fixture();
  const group = f.chat(GROUP),
    thread = f.chat(GROUP + ":thread:42"),
    other = f.chat("agent:main:discord:channel:1234");
  group.tool.toolBindings = { knowledge_scribe: { kind: "memory", sources: ["memory-md"] } };
  const checkSources = () => f.service.memory_import_progress({ operation: "check" }, group);
  await expect(checkSources()).rejects.toThrow(/permission to save.*private Knowledge/);
  await f.save(f.owner, "Owner plan");
  await f.save(group, "Group note");
  expect(await f.titles(group)).toStrictEqual(["Group note"]);
  expect(await f.titles(f.owner)).toStrictEqual(["Owner plan"]);

  expect((await f.grant(GROUP, "read")).outcome).toBe("applied");
  await expect(checkSources()).rejects.toThrow(/read-only/);
  expect(await f.titles(group)).toStrictEqual(["Owner plan"]);
  expect(await f.titles(thread)).toStrictEqual(["Owner plan"]);
  expect(await f.titles(other)).toStrictEqual([]);
  await expect(f.save(group, "Not allowed")).rejects.toThrow(/read-only in this conversation/);
  await expect(f.save(thread, "Not allowed")).rejects.toThrow(/read-only/);
  expect((await f.service.status({}, group)).writesEnabled).toBe(false);
  const tools = new Set(["knowledge_grep", "knowledge_remember"]);
  const prompt = (agentSessionKey: string) =>
    f.capability().promptBuilder({ availableTools: tools, agentSessionKey }).join("\n");
  expect(prompt(GROUP + ":thread:42")).not.toContain("knowledge_remember");
  expect(prompt("agent:main:main")).toContain("knowledge_remember");

  expect((await f.grant(GROUP, "read-write")).outcome).toBe("applied");
  Object.assign(f.api.runtime.state, {
    openKeyedStoreV2: () => ({ lookup: async () => undefined, lookupMany: async () => [] }),
  });
  await expect(
    f.service.memory_import_progress({ operation: "check", files: [] }, group),
  ).resolves.toMatchObject({
    completed: [],
  });
  await f.save(group, "Group decision");
  expect(await f.titles(f.owner)).toStrictEqual(["Group decision", "Owner plan"]);

  await f.save(thread, "Thread fact");
  expect(await f.titles(thread)).toStrictEqual(["Group decision", "Owner plan", "Thread fact"]);

  expect((await f.grant(GROUP, "none")).outcome).toBe("applied");
  expect(await f.titles(group)).toStrictEqual(["Group note"]);
  expect(await f.titles(other)).toStrictEqual([]);
  expect(f.host.config.plugins.entries.knowledge.config).not.toHaveProperty("conversationGrants");
});

it.each(["read", "read-write"] as const)(
  "keeps an admitted import in its conversation after a %s grant",
  async (grant) => {
    const f = await fixture();
    await f.save(f.owner, "Owner plan");
    const stores = new Stores(
      f.api,
      parsePolicy({ operatorRead: true, writesEnabled: true }),
      () => {},
    );
    afterTest(() => stores.stop());
    const context = f.chat(GROUP);
    const workspace = tempDirs.make("knowledge-grant-import-");
    context.tool.workspaceDir = workspace;
    const bytes = Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 7, 65);
    await writeFile(path.join(workspace, "source.txt"), bytes);
    const opened = await stores.open(
      featurePrincipal(context, true, true, "main", stores.grantFor),
      { provision: false },
    );
    if (opened.kind !== "ready") {
      throw new Error("expected a ready store");
    }
    const original = opened.access.scope;
    let changed = false;
    const receipt = await opened.runtime.enqueue(opened.access.assertCurrent, () =>
      attachWorkspaceFile(
        {
          requestId: randomUUID(),
          filePath: "source.txt",
          filename: "source.txt",
          attribution: "Synthetic source",
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
        context,
        opened.access.assertCurrent,
        async (chunk) => {
          const result = await opened.runtime.client.call("attach", opened.access, chunk);
          if (!changed) {
            changed = true;
            await stores.registry.call("grant", GROUP, grant, stores.grants().revision);
          }
          return result;
        },
      ),
    );
    expect(receipt.state).toBe("complete");
    expect(opened.access.scope).toEqual(original);
    expect(original).toEqual({
      visibility: "conversation",
      sessionId: context.tool.memoryAudience.sessionId,
    });
    expect(
      await readFile(
        path.join(
          opened.runtime.client.config.root,
          "conversations",
          context.tool.memoryAudience.sessionId,
          receipt.evidence!.path,
        ),
      ),
    ).toEqual(bytes);
    const fresh = await stores.open(
      featurePrincipal(context, true, false, "main", stores.grantFor),
      { provision: false },
    );
    expect(fresh.kind === "ready" && fresh.access.scope).toEqual({ visibility: "private" });
    const audience = context.tool.memoryAudience;
    context.tool.memoryAudience = { ...audience, sessionId: randomUUID() };
    expect(() => opened.access.assertCurrent()).toThrow(/authority is required/);
    context.tool.memoryAudience = audience;
    if (grant === "read") {
      await expect(
        stores.open(featurePrincipal(context, true, true, "main", stores.grantFor), {
          provision: false,
        }),
      ).rejects.toThrow(/read-only/);
    }
  },
);

it("refuses the first Memory import check when Knowledge writes are disabled", async () => {
  const f = await fixture({ policy: { writesEnabled: false } });
  await expect(
    f.service.memory_import_progress({ operation: "check", files: [] }, f.owner),
  ).rejects.toThrow("Knowledge writes are disabled");
});

it("revoking or narrowing a grant fences work already resolved against it", async () => {
  const f = await fixture();
  await f.save(f.owner, "Owner plan");
  const stores = new Stores(
    f.api,
    parsePolicy({ operatorRead: true, writesEnabled: true }),
    () => {},
  );
  afterTest(() => stores.stop());
  await stores.ensure();
  const setGrant = (access: string) =>
    stores.registry.call("grant", GROUP, access as "read", stores.grants().revision);
  await setGrant("read-write");
  const open = async (write: boolean) => {
    const opened = await stores.open(
      featurePrincipal(f.chat(GROUP), true, write, "main", stores.grantFor),
      { provision: false },
    );
    if (opened.kind !== "ready") {
      throw new Error("expected a ready store");
    }
    expect(opened.access.scope).toStrictEqual({ visibility: "private" });
    return opened.access;
  };
  const [reading, writing] = [await open(false), await open(true)];
  await setGrant("read");
  reading.assertCurrent();
  expect(() => writing.assertCurrent()).toThrow(/read-only/);
  await setGrant("none");
  expect(() => reading.assertCurrent()).toThrow(/authority is required/);
});

it("grant changes need operator admin and the current revision, and persist in the registry", async () => {
  const f = await fixture();
  await f.save(f.owner, "Owner plan");
  const writer = operatorContext(f.api, ["operator.write"]);
  expect((await f.grant(GROUP, "read", writer)).outcome).toBe("forbidden");
  const stale = (await f.service.stores_snapshot({}, f.admin)).grants.revision;
  expect((await f.grant(GROUP, "read")).outcome).toBe("applied");
  const conflict = await f.service.stores_grant(
    { expectedRevision: stale, sessionKey: GROUP, access: "none" },
    f.admin,
  );
  expect(conflict.outcome).toBe("conflict");
  expect(conflict.snapshot!.grants.entries).toStrictEqual([
    { sessionKey: GROUP, agent: "main", access: "read" },
  ]);
  expect((await f.grant("agent:ghost:discord:channel:1", "read")).outcome).toBe("invalid");
  let allowsMain = true;
  const roleScoped = operatorContext(f.api, ["operator.admin"]);
  roleScoped.action.client.allowsAgent = (agent: string) => agent !== "main" || allowsMain;
  const pending = f.service.stores_grant(
    {
      expectedRevision: (await f.service.stores_snapshot({}, f.admin)).grants.revision,
      sessionKey: "agent:main:discord:channel:777",
      access: "read-write",
    },
    roleScoped,
  );
  allowsMain = false;
  expect((await pending).outcome).toBe("forbidden");
  expect(
    (await f.service.stores_snapshot({}, f.admin)).grants.entries.map((e) => e.sessionKey),
  ).toStrictEqual([GROUP]);
  let checks = 0;
  const disconnecting = operatorContext(f.api, ["operator.admin"], () => {
    if (++checks > 1) {
      throw new Error("connection closed");
    }
  });
  const late = await f.service.stores_grant(
    {
      expectedRevision: (await f.service.stores_snapshot({}, f.admin)).grants.revision,
      sessionKey: "agent:main:discord:channel:888",
      access: "read",
    },
    disconnecting,
  );
  expect(late.outcome).toBe("forbidden");
  expect(
    (await f.service.stores_snapshot({}, f.admin)).grants.entries.map((e) => e.sessionKey),
  ).toStrictEqual([GROUP]);
  expect(await f.titles(f.chat("agent:main:discord:channel:888"))).toStrictEqual([]);
  expect(f.host.config.plugins.entries.knowledge.config).not.toHaveProperty("conversationGrants");
  await Promise.all(f.services.map((s: any) => s.stop()));
  const restarted = createKnowledgeService(f.api);
  expect(
    (await restarted.records_detail({}, f.chat(GROUP))).records.map((r) => r.title),
  ).toStrictEqual(["Owner plan"]);
});

it("a memory-provider lease opened first after a restart sees the persisted grant", async () => {
  const f = await fixture();
  await f.save(f.owner, "Owner plan");
  await f.grant(GROUP, "read");
  await Promise.all(f.services.map((s: any) => s.stop()));
  createKnowledgeService(f.api);
  const lease = await f.capability().providerRuntime.open({
    cfg: {},
    agentId: "main",
    context: {
      authority: {
        kind: "session",
        sessionKey: GROUP,
        sandboxed: false,
        audience: {
          kind: "conversation",
          agentId: "main",
          sessionKey: GROUP,
          sessionId: randomUUID(),
        },
      },
      assertCurrent() {},
    },
  });
  expect((await lease.provider.search({ query: "Owner plan" })).hits.length).toBeGreaterThan(0);
});

it("conversations granted saves can approve automatic recall; read-only and ungranted ones cannot", async () => {
  const f = await fixture();
  const saved = await f.save(f.owner, "Standing preference");
  const recall = async (ctx: FeatureInvocationContext) => {
    const record = (await f.service.record_detail({ id: saved.id }, f.owner)).record!;
    return f.service.recall(
      {
        requestId: randomUUID(),
        id: record.id,
        expectedRevision: record.revision,
        expectedHash: record.hash,
        set: { summary: "Prefers short answers." },
      },
      ctx,
    );
  };
  await expect(recall(f.chat(GROUP))).rejects.toThrow(/owner grant to read and save/);
  await f.grant(GROUP, "read");
  await expect(recall(f.chat(GROUP))).rejects.toThrow(/read-only/);
  await f.grant(GROUP, "read-write");
  const record = (await f.service.record_detail({ id: saved.id }, f.owner)).record!;
  await Promise.all(f.services.map((s: any) => s.stop()));
  const restarted = createKnowledgeService(f.api);
  const approved = await restarted.recall(
    {
      requestId: randomUUID(),
      id: record.id,
      expectedRevision: record.revision,
      expectedHash: record.hash,
      set: { summary: "Prefers short answers." },
    },
    f.chat(GROUP + ":thread:3"),
  );
  expect(approved.state).toBe("published");
  const raw = (await restarted.record_detail({ id: saved.id, view: "raw" }, f.owner)).record!.raw!;
  expect(raw).toContain("Prefers short answers.");
  expect(raw).toContain("approved_by: owner-private");
});
