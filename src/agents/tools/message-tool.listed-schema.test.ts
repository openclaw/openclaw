import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareResolvedToolCall } from "../../../packages/agent-core/src/agent-loop-tool-execution.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { applyCodeModeCatalog, createCodeModeTools } from "../code-mode.js";
import { runUntilCompleted } from "../code-mode.test-support.js";
import {
  applyToolSearchCatalog,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  createToolSearchTools,
} from "../tool-search.js";
import { type AnyAgentTool, jsonResult } from "./common.js";
import { listMessageToolBriefly } from "./message-tool-listing.js";
import { buildMessageToolSchemaFromActions } from "./message-tool-schema.js";

const actions = ["send", "read", "react", "poll", "set-presence"];
const schema = buildMessageToolSchemaFromActions(actions, {
  clawHub: "cards",
  includePresentation: true,
  includeDeliveryPin: true,
  includeBestEffort: false,
});
const refs: ReturnType<typeof createToolSearchCatalogRef>[] = [];

afterEach(() => {
  for (const ref of refs.splice(0)) {
    clearToolSearchCatalog({ catalogRef: ref });
  }
});

function messageTool() {
  const execute = vi.fn(async (_id: string, params: unknown) => jsonResult({ params }));
  const tool: AnyAgentTool = {
    name: "message",
    label: "Message",
    description: "Send messages.",
    parameters: schema,
    execute,
  };
  return { tool, execute };
}

function catalogRef() {
  const ref = createToolSearchCatalogRef();
  refs.push(ref);
  return ref;
}

function compact(selectors: object, tool = messageTool().tool) {
  const ref = catalogRef();
  const config = { tools: { toolSearch: { mode: "tools" as const, ...selectors } } };
  const { tools } = applyToolSearchCatalog({
    tools: [...createToolSearchTools({ config, catalogRef: ref }), tool],
    config,
    catalogRef: ref,
    directToolNames: ["message"],
  });
  return {
    ref,
    message: listMessageToolBriefly(tools, ref).find(({ name }) => name === "message"),
  };
}

const propertiesOf = (tool: AnyAgentTool | undefined) =>
  Object.keys((tool?.parameters as typeof schema | undefined)?.properties ?? {});

describe("listed message tool", () => {
  it("lists everyday fields and returns the full schema on lookup", async () => {
    const ref = catalogRef();
    const config = { tools: { toolSearch: true } } as const;
    const { tool, execute } = messageTool();
    const { tools: compacted } = applyToolSearchCatalog({
      tools: [...createToolSearchTools({ config, catalogRef: ref }), tool],
      config,
      catalogRef: ref,
      directToolNames: ["message"],
    });
    const tools = listMessageToolBriefly(compacted, ref);
    const listed = tools.find(({ name }) => name === "message");

    expect(propertiesOf(listed)).toEqual(
      expect.arrayContaining(["action", "message", "media", "target", "final"]),
    );
    expect(JSON.stringify(listed?.parameters)).not.toContain("rowHeaderColumnIndex");
    expect(listed?.description).toContain("pollOptionIndexes");

    const described = await tools
      .find(({ name }) => name === "tool_describe")!
      .execute("describe", { id: "message" });
    expect(JSON.stringify(described.content)).toContain("rowHeaderColumnIndex");

    const args = { action: "send", message: "Backup done", silent: true };
    await listed!.execute("call", args);
    expect(execute).toHaveBeenCalledWith("call", args);
    expect(tool.parameters).toBe(schema);

    const prepare = (params: Record<string, unknown>) =>
      prepareResolvedToolCall(listed as never, {
        type: "toolCall",
        id: "call",
        name: "message",
        arguments: params,
      });
    expect(prepare({ action: "send", message: "Hi", silent: "true" })).toMatchObject({
      kind: "prepared",
      args: { silent: true },
    });
    const refused = prepare({
      action: "send",
      presentation: { blocks: [{ type: "no-such-block" }] },
    });
    expect(refused).toMatchObject({ kind: "immediate", errorKind: "argument-validation" });
    expect(JSON.stringify(refused)).toContain("presentation");
  });

  it("returns the full schema through Code Mode", async () => {
    const ref = catalogRef();
    const config = { tools: { codeMode: true } } as const;
    const ctx = { config, catalogRef: ref, runId: "listed-message", sessionId: "listed-message" };
    const controls = createCodeModeTools(ctx);
    const { tools: compacted } = applyCodeModeCatalog({
      ...ctx,
      tools: [...controls, messageTool().tool],
      directToolNames: ["message"],
    });
    const tools = listMessageToolBriefly(compacted, ref);
    expect(JSON.stringify(tools.find(({ name }) => name === "message")?.parameters)).not.toContain(
      "rowHeaderColumnIndex",
    );
    const result = await runUntilCompleted({
      execTool: tools.find(({ name }) => name === "exec")!,
      waitTool: tools.find(({ name }) => name === "wait")!,
      code: `const [hit] = await catalog.search("message", { limit: 1 });
        return JSON.stringify(await hit.describe()).includes("rowHeaderColumnIndex");`,
    });
    expect(result).toMatchObject({ status: "completed", value: true });
  });

  it("lists only the actions policy leaves", () => {
    const ref = catalogRef();
    const config = {
      tools: {
        toolSearch: true,
        gatewayPolicy: { allow: ["message"], actions: { message: ["send"] } },
      },
    };
    const { tools: compacted } = applyToolSearchCatalog({
      tools: [...createToolSearchTools({ config, catalogRef: ref }), messageTool().tool],
      config,
      catalogRef: ref,
      directToolNames: ["message"],
    });
    const tools = listMessageToolBriefly(compacted, ref);
    const enumOf = (value: unknown) =>
      (value as { properties: { action: { enum?: string[] } } } | undefined)?.properties.action
        .enum;
    expect(enumOf(tools.find(({ name }) => name === "message")?.parameters)).toEqual(["send"]);
    expect(enumOf(ref.current?.entries.find(({ name }) => name === "message")?.parameters)).toEqual(
      ["send"],
    );
  });

  it("keeps the full schema when policy removes tool_describe", () => {
    const ref = catalogRef();
    const config = { tools: { toolSearch: true } } as const;
    const { tools: compacted } = applyToolSearchCatalog({
      tools: [
        ...createToolSearchTools({ config, catalogRef: ref }).filter(
          ({ name }) => name === "tool_search",
        ),
        messageTool().tool,
      ],
      config,
      catalogRef: ref,
      directToolNames: ["message"],
    });
    const tools = listMessageToolBriefly(compacted, ref);
    expect(tools.find(({ name }) => name === "message")?.parameters).toBe(schema);
  });

  it("keeps the full schema where no lookup is available", () => {
    const ref = catalogRef();
    const { tool } = messageTool();
    const { tools: compacted } = applyToolSearchCatalog({
      tools: [tool],
      config: { tools: { toolSearch: false } },
      catalogRef: ref,
      directToolNames: ["message"],
    });
    const tools = listMessageToolBriefly(compacted, ref);
    expect(tools[0]?.parameters).toBe(schema);
    expect(tools[0]?.description).toBe("Send messages.");
  });

  it("keeps fields a channel requires in the list", () => {
    const required = buildMessageToolSchemaFromActions(["send"], {
      includePresentation: false,
      includeDeliveryPin: false,
      includeBestEffort: false,
      extraProperties: { workspace: Type.String() },
    });
    const { message } = compact({}, { ...messageTool().tool, parameters: required });
    expect(message?.parameters).toMatchObject({
      properties: { workspace: { type: "string" } },
      required: expect.arrayContaining(["action", "workspace"]),
    });
  });

  it.each([{ exclude: [{ name: "message" }] }, { include: [{ source: "mcp" as const }] }])(
    "keeps the full schema when selectors leave message out of the catalog (%o)",
    (selectors) => {
      const { message, ref } = compact(selectors);
      expect(ref.current).toBeDefined();
      expect(message?.parameters).toBe(schema);
    },
  );

  it.each([
    { invited: ["message", "tool_search"], full: true },
    { invited: ["message", "tool_search", "tool_describe"], full: false },
  ])("keeps the full schema for a guest without lookup ($invited)", ({ invited, full }) => {
    const ref = catalogRef();
    const config = { tools: { codeMode: true } } as const;
    const ctx = { config, catalogRef: ref, runId: "guest", sessionId: "guest" };
    const { tools } = applyCodeModeCatalog({
      ...ctx,
      tools: [...createCodeModeTools(ctx), messageTool().tool],
      directToolNames: ["message"],
    });
    const listed = listMessageToolBriefly(tools, ref, {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:guest",
      tools: invited,
    });
    expect(listed.find(({ name }) => name === "message")?.parameters === schema).toBe(full);
  });

  it("leaves a plugin's own message tool alone", () => {
    const { tool } = messageTool();
    setPluginToolMeta(tool, { pluginId: "chat", optional: false });
    expect(compact({}, tool).message?.parameters).toBe(schema);
  });
});
