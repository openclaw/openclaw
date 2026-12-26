import { randomUUID } from "node:crypto";
import type { OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import { expect } from "vitest";
import { HASH_PREFIX_CHARS } from "./hash-fence.js";
import plugin from "./index.js";
import type { Evidence } from "./model.js";
import { KnowledgeStorage } from "./storage.js";
import {
  accessFor,
  sessionActions,
  storeFixture,
  toolContext,
  useTestTempDirs,
} from "./test-support.js";

export const sourcedEvent = { claim_kind: "event", assertion_origin: "source" };
export type ClaimRevision = { id: string; revision: number; hash: string };
export const fence = (r: ClaimRevision) => ({
  id: r.id,
  expectedRevision: r.revision,
  expectedHash: r.hash,
});
export const prefix = (hash: string) => hash.slice(0, HASH_PREFIX_CHARS);

export function captureToolFactories() {
  const factories = new Map<string, OpenClawPluginToolFactory>();
  const registerTool = (factory: OpenClawPluginToolFactory<1 | 2>, options: { name: string }) => {
    factories.set(
      options.name,
      typeof factory === "function"
        ? factory
        : (ctx) =>
            factory.create({
              ...ctx,
              assertInvocationCurrent: ctx.assertInvocationCurrent ?? (() => {}),
            }),
    );
  };
  return { factories, registerTool };
}

export function createToolResultsFixture() {
  const dirs = useTestTempDirs();
  return async function registered(memoryFlush?: { flushId: string }) {
    const { factories, registerTool } = captureToolFactories();
    const actions = new Map<string, any>();
    const f = await storeFixture(dirs.make("knowledge-lean-"), {
      policy: { writesEnabled: true, operatorRead: true },
      extra: {
        ...sessionActions((action: any) => actions.set(action.id, action)),
        registerTool,
      },
    });
    plugin.register(f.api);
    const context = { ...toolContext(f.api).tool, memoryFlush };
    const invocationContext = () => ({
      ...context,
      toolBindings: {
        knowledge_retirement_allowed: () => true,
        ...context.toolBindings,
      },
    });
    const call = async (
      name: string,
      input: Record<string, unknown> = {},
      toolCallId: string = randomUUID(),
    ) => {
      const tool = factories.get(name)?.(invocationContext());
      if (!tool || Array.isArray(tool)) {
        throw new Error("Expected registered tool " + name);
      }
      const args = tool.prepareArguments ? tool.prepareArguments(input) : input;
      const result = await tool.execute(toolCallId, args);
      const [content] = result.content as { type: "text"; text: string }[];
      const value: any = result.details;
      return { value, chars: content!.text.length };
    };
    const tool = async (name: string, input: Record<string, unknown> = {}) =>
      (await call(name, input)).value;
    const ui = async (operation: string, payload: Record<string, unknown>) => {
      const response = await actions
        .get(operation)
        .handler({ payload, client: { connId: "lean", scopes: ["operator.write"] } });
      expect(response.ok, response.error).toBe(true);
      return response.result;
    };
    const write = (name: string, args: Record<string, unknown>) =>
      tool(name, { requestId: randomUUID(), ...args });
    const attach = async (
      text: string,
      attribution: string,
      filename = "minutes.txt",
    ): Promise<Evidence> =>
      (
        await write("knowledge_attach", {
          filename,
          mediaType: "text/plain",
          attribution,
          offset: 0,
          data: Buffer.from(text).toString("base64"),
          final: true,
        })
      ).evidence;
    const detail = async (id: string) =>
      (await ui("record_detail", { id, metadataView: "full" })).record;
    const correctEvent = (
      r: ClaimRevision,
      fingerprint: string,
      replacement: Record<string, unknown>,
    ) =>
      write("knowledge_correct", {
        ...fence(r),
        expectedOntologyFingerprint: fingerprint,
        reason: "Resolve the opening date.",
        replacement: { kind: "claim", ...sourcedEvent, ...replacement },
      });
    const registeredTools = () =>
      [...factories.values()].flatMap((factory) => factory(invocationContext()) ?? []);
    const interruptConversation = async (
      input: Parameters<KnowledgeStorage["finishConversation"]>[0],
    ) => {
      const access = accessFor({ source: "tool", api: f.api, tool: context }, true);
      const storage = new KnowledgeStorage(f.config, undefined, (stage) => {
        if (stage === "after-accept") {
          throw new Error("interrupted conversation publication");
        }
      });
      await expect(storage.finishConversation(input, access, input.through)).rejects.toThrow(
        "interrupted conversation publication",
      );
      const pending = storage
        .history(access, { limit: 1 })
        .mutations.find((receipt) => receipt.state === "accepted");
      expect(pending).toBeDefined();
      return pending!.requestId;
    };
    return {
      actions,
      attach,
      f,
      call,
      tool,
      ui,
      context,
      detail,
      write,
      correctEvent,
      registeredTools,
      interruptConversation,
    };
  };
}
