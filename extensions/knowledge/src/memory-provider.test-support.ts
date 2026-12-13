import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  adopt,
  hostApi,
  bindKnowledgeMemoryRuntimeForTest,
  createKnowledgeServiceForTest as createKnowledgeService,
} from "./test-support.js";

export async function memoryFixture(
  tempDirs: { make(prefix: string): string },
  overrides = {},
  policy: Record<string, unknown> = {},
) {
  const base = tempDirs.make("knowledge-memory-");

  const root = path.join(base, "vault");
  await mkdir(root);
  const vaultId = randomUUID(),
    publicationId = randomUUID(),
    sessionId = randomUUID();
  await mkdir(path.join(root, "private"));
  await mkdir(path.join(root, "conversations", sessionId), { recursive: true });
  await writeFile(
    path.join(root, "vault.json"),
    JSON.stringify({ format: "knowledge-vault-v2", vaultId, generation: 0, publicationId }),
  );
  let capability: any,
    active = true;
  const services: any = [];
  const hooks: Record<string, any> = {};
  const hookList: Record<string, any[]> = {};
  const config = {
    root,
    statePath: path.join(base, "state.sqlite"),
    vaultId,
    publicationId,
    operatorRead: true,
    writesEnabled: true,
    ...overrides,
  };
  const host = hostApi(base, {
    extra: {
      registerMemoryCapability(c: any) {
        capability = {
          ...c,
          providerRuntime: bindKnowledgeMemoryRuntimeForTest(host.workAccess, c.providerRuntime),
        };
      },
      registerService(s: any) {
        services.push(s);
      },
      on(name: string, handler: any) {
        const bound = (...args: unknown[]) => host.workAccess.run(async () => handler(...args));
        hooks[name] = bound;
        (hookList[name] ??= []).push(bound);
      },
    },
    policy: { operatorRead: config.operatorRead, writesEnabled: config.writesEnabled, ...policy },
  });
  const api = host.api;
  adopt(host.stateRoot, "agent:main", config);
  const service = createKnowledgeService(api, host.workAccess);
  const assertCurrent = () => {
    if (!active) {
      throw new Error("caller revoked");
    }
  };
  const audience = { kind: "owner-private", agentId: "main" };
  const context: any = {
    authority: {
      kind: "session",
      sessionKey: "agent:main:test",
      sessionId,
      sandboxed: false,
      audience,
    },
    assertCurrent,
  };
  const tool: any = {
    source: "tool",
    api,
    tool: {
      agentId: "main",
      memoryAudience: audience,
      assertInvocationCurrent: assertCurrent,
      assertMemoryAudienceCurrent: assertCurrent,
    },
  };
  const open = (ctx = context, agentId = "main", purpose?: any) =>
    capability.providerRuntime.open({
      cfg: {},
      agentId,
      context: ctx,
      ...(purpose ? { purpose } : {}),
    });
  const save = (title: any, body = "Evidence-backed durable note", ctx = tool) =>
    service.save_page(
      { requestId: randomUUID(), expectedVaultId: vaultId, type: "note", title, body },
      ctx,
    );
  const current = async (id: string, extra = {}, ctx = tool) =>
    (await service.record_detail({ id, ...extra }, ctx)).record!;
  const fence = (record: { id: string; revision: number; hash: string }) => ({
    requestId: randomUUID(),
    id: record.id,
    expectedRevision: record.revision,
    expectedHash: record.hash,
  });
  const recall = async (target: any, set: any, ctx = tool) =>
    service.recall({ ...fence(await current(target.id, {}, ctx)), set }, ctx);
  return {
    api,
    workAccess: host.workAccess,
    service,
    services,
    hooks,
    hookList,
    open,
    save,
    recall,
    current,
    fence,
    tool,
    context,
    sessionId,
    conversation: {
      kind: "conversation",
      agentId: "main",
      sessionKey: "agent:main:group",
      sessionId,
    },
    vaultId,
    root,
    capability,
    revoke() {
      active = false;
    },
    setAudience(value: any) {
      context.authority.audience = value;
      tool.tool.memoryAudience = value;
    },
  };
}
