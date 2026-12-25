import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { vi } from "vitest";
import { createKnowledgeService } from "./service.js";
import { StorageClient } from "./storage-client.js";
import { KnowledgeStorage } from "./storage.js";
import { apiFor } from "./test-support.js";

export function interruptImportPublication(root: string, kind: "history" | "note") {
  const descriptor: TypedPropertyDescriptor<StorageClient["call"]> | undefined =
    Object.getOwnPropertyDescriptor(StorageClient.prototype, "call");
  const original = descriptor?.value;
  if (!original) {
    throw new Error("Storage call implementation is unavailable");
  }
  return vi.spyOn(StorageClient.prototype, "call").mockImplementation(function (
    this: StorageClient,
    op,
    access,
    ...args
  ) {
    const input = args[0];
    if (this.config.root === root && input) {
      const stopped = () =>
        new KnowledgeStorage(this.config, undefined, (stage) => {
          if (stage === "after-accept") {
            throw new Error("interrupted " + kind + " publication");
          }
        });
      if (
        kind === "history" &&
        op === "finishConversation" &&
        "recoverOnly" in input &&
        input.sourceWindow
      ) {
        return stopped().finishConversation(
          input.input,
          access,
          input.listedAt,
          input.recoverOnly,
          input.sourceWindow,
          input.lessonAttributions,
        );
      }
      if (kind === "note" && op === "remember" && "value" in input && "items" in input.value) {
        return stopped().remember(
          input.value,
          access,
          "agent",
          "legacyFlushRequestId" in input ? input.legacyFlushRequestId : undefined,
          "authoredExcerpt" in input ? input.authoredExcerpt : undefined,
          "workspace" in input ? input.workspace : undefined,
        );
      }
    }
    return original.call(this, op, access, ...args);
  });
}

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
  const api = apiFor(
    base,
    {
      root,
      statePath: path.join(base, "state.sqlite"),
      vaultId,
      publicationId,
      operatorRead: true,
      writesEnabled: true,
      ...overrides,
    },
    {
      extra: {
        registerMemoryCapability(c: any) {
          capability = c;
        },
        registerService(s: any) {
          services.push(s);
        },
        on(name: string, handler: any) {
          hooks[name] = handler;
          (hookList[name] ??= []).push(handler);
        },
      },
      policy,
    },
  );
  const service = createKnowledgeService(api);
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
    interruptHistory: () => interruptImportPublication(root, "history"),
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
