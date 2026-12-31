import { afterEach, describe, expect, it, vi } from "vitest";
import { validateToolArguments } from "../../../packages/agent-core/src/validation.js";
import * as gateway from "./in-process-gateway.js";
import { createProgressCardTool } from "./progress-card-tool.js";
import { resolveProgressCardVisibleInChat } from "./progress-card-visibility.js";

afterEach(() => vi.restoreAllMocks());

describe("progress_card tool", () => {
  it("replaces the card and returns compact progress receipts", async () => {
    const steps = [
      { step: "Inspect", status: "completed" as const },
      { step: "Patch", status: "in_progress" as const },
      { step: "Verify", status: "pending" as const },
    ];
    const callGateway = vi
      .spyOn(gateway, "callInProcessGatewayTool")
      .mockResolvedValueOnce({
        card: {
          sessionKey: "agent:main:main",
          markdown: "Implementation underway",
          steps,
          revision: 3,
          updatedAt: 1,
        },
      })
      .mockResolvedValueOnce({
        card: {
          sessionKey: "agent:main:main",
          markdown: "A note",
          revision: 4,
          updatedAt: 2,
        },
      })
      .mockResolvedValueOnce({ card: null });
    const savedPlans: boolean[] = [];
    const tool = createProgressCardTool({
      agentSessionKey: "agent:main:main",
      onPlanSaved: (unfinished) => savedPlans.push(unfinished),
    });

    expect(tool.requiredClientCaps).toBeUndefined();
    const planned = await tool.execute("call-1", {
      markdown: "Implementation underway",
      plan: steps,
    });
    expect(callGateway).toHaveBeenNthCalledWith(1, "progressCard.put", {
      sessionKey: "agent:main:main",
      markdown: "Implementation underway",
      plan: steps,
    });
    expect(planned.details).toEqual({ revision: 3, steps: { completed: 1, total: 3 } });
    expect(planned.content[0]).toEqual({
      type: "text",
      text: "Progress card updated (rev 3, 1/3 done)",
    });

    const note = await tool.execute("call-2", { markdown: "A note" });
    expect(note.details).toEqual({ revision: 4, steps: null });
    expect(note.content).toHaveLength(1);
    const receipt = note.content[0];
    expect(receipt?.type === "text" && JSON.parse(receipt.text)).toMatchObject({
      revision: 4,
      steps: null,
      next: expect.stringMatching(/\S/),
    });

    const cleared = await tool.execute("call-3", {});
    expect(callGateway).toHaveBeenNthCalledWith(3, "progressCard.put", {
      sessionKey: "agent:main:main",
    });
    expect(cleared.details).toEqual({ revision: null, steps: null });
    expect(cleared.content[0]).toEqual({ type: "text", text: "Progress card cleared" });
    expect(savedPlans).toEqual([true, false, false]);

    callGateway.mockRejectedValueOnce(new Error("save rejected"));
    await expect(tool.execute("call-failed", { plan: steps })).rejects.toThrow("save rejected");
    expect(savedPlans).toEqual([true, false, false]);
  });

  it.each([
    {
      name: "too many steps",
      args: {
        plan: Array.from({ length: 51 }, (_, index) => ({
          step: `Step ${index}`,
          status: "pending",
        })),
      },
      message: "at most 50 steps",
    },
    {
      name: "empty step",
      args: { plan: [{ step: " \u200b ", status: "pending" }] },
      message: "must not be empty",
    },
    {
      name: "oversized step",
      args: { plan: [{ step: "é".repeat(257), status: "pending" }] },
      message: "512 UTF-8 bytes",
    },
    {
      name: "oversized markdown",
      args: { markdown: "é".repeat(4097) },
      message: "8192 UTF-8 bytes",
    },
  ])("rejects $name before writing", async ({ args, message }) => {
    const callGateway = vi.spyOn(gateway, "callInProcessGatewayTool");
    const tool = createProgressCardTool({ agentSessionKey: "agent:main:main" });

    await expect(tool.execute("call-invalid", args)).rejects.toThrow(message);
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("fails before calling the gateway without a session", async () => {
    const callGateway = vi.spyOn(gateway, "callInProcessGatewayTool");
    const tool = createProgressCardTool();

    await expect(tool.execute("call-1", { markdown: "Working" })).rejects.toMatchObject({
      name: "ToolInputError",
    });
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("keeps the bound global owner when model arguments name another session", async () => {
    const callGateway = vi
      .spyOn(gateway, "callInProcessGatewayTool")
      .mockResolvedValue({ card: null });
    const options = { agentSessionKey: "global", agentId: "research" };
    const tool = createProgressCardTool(options);

    await tool.execute("call-owner", { sessionKey: "agent:main:main", agentId: "main" });

    expect(callGateway).toHaveBeenCalledWith("progressCard.put", {
      sessionKey: "global",
      agentId: "research",
    });
    expect(tool.parameters).not.toHaveProperty("properties.agentId");
    expect(tool.parameters).not.toHaveProperty("properties.sessionKey");
  });

  it("exposes a flat string enum for plan step status and normalizes common aliases", async () => {
    const callGateway = vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue({
      card: {
        sessionKey: "agent:main:main",
        markdown: "Checking aliases",
        steps: [
          { step: "First", status: "completed" },
          { step: "Second", status: "in_progress" },
          { step: "Third", status: "pending" },
        ],
        revision: 1,
        updatedAt: 1,
      },
    });
    const tool = createProgressCardTool({ agentSessionKey: "agent:main:main" });

    const planSchema = (tool.parameters as { properties?: Record<string, unknown> }).properties
      ?.plan as { items?: { properties?: Record<string, Record<string, unknown>> } };
    const statusSchema = planSchema?.items?.properties?.status;
    expect(statusSchema).toMatchObject({
      type: "string",
      enum: ["pending", "in_progress", "completed"],
    });
    expect(statusSchema).not.toHaveProperty("anyOf");

    const rawArgs = {
      markdown: "Checking aliases",
      plan: [
        { step: "First", status: "done" },
        { step: "Second", status: "in-progress" },
        { step: "Third", status: "TODO" },
      ],
    };
    const prepared = tool.prepareArguments?.(rawArgs) ?? rawArgs;
    const validated = validateToolArguments(tool, {
      type: "toolCall",
      id: "call-aliases",
      name: tool.name,
      arguments: prepared as Record<string, unknown>,
    });
    await tool.execute("call-aliases", validated);
    expect(callGateway).toHaveBeenCalledWith("progressCard.put", {
      sessionKey: "agent:main:main",
      markdown: "Checking aliases",
      plan: [
        { step: "First", status: "completed" },
        { step: "Second", status: "in_progress" },
        { step: "Third", status: "pending" },
      ],
    });

    for (const badStatus of ["bogus", "constructor", "__proto__"]) {
      const badArgs = { plan: [{ step: "Bad", status: badStatus }] };
      const preparedBad = tool.prepareArguments?.(badArgs) ?? badArgs;
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: `call-${badStatus}`,
          name: tool.name,
          arguments: preparedBad as Record<string, unknown>,
        }),
      ).toThrow();
    }
  });

  it("reports internal-only storage when progress cards are not visible in chat", async () => {
    const steps = [
      { step: "Build", status: "in_progress" as const },
      { step: "Verify", status: "pending" as const },
    ];
    vi.spyOn(gateway, "callInProcessGatewayTool")
      .mockResolvedValueOnce({
        card: {
          sessionKey: "agent:main:main",
          markdown: "Running build",
          steps,
          revision: 1,
          updatedAt: 1,
        },
      })
      .mockResolvedValueOnce({
        card: {
          sessionKey: "agent:main:main",
          markdown: "Waiting on build",
          revision: 2,
          updatedAt: 2,
        },
      })
      .mockResolvedValueOnce({ card: null });
    const tool = createProgressCardTool({
      agentSessionKey: "agent:main:main",
      visibleInChat: false,
    });

    const planned = await tool.execute("call-1", { markdown: "Running build", plan: steps });
    expect(planned.details).toEqual({
      revision: 1,
      steps: { completed: 0, total: 2 },
      visibleInChat: false,
    });
    expect(planned.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining("Progress card saved internally (rev 1, 0/2 done)"),
    });
    expect(planned.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining("not visible in this chat surface"),
    });

    const note = await tool.execute("call-2", { markdown: "Waiting on build" });
    expect(note.details).toEqual({ revision: 2, steps: null, visibleInChat: false });
    const noteReceipt = note.content[0];
    expect(noteReceipt?.type === "text" && JSON.parse(noteReceipt.text)).toMatchObject({
      revision: 2,
      steps: null,
      visibleInChat: false,
      next: expect.stringContaining("not visible in this chat surface"),
    });

    const cleared = await tool.execute("call-3", {});
    expect(cleared.details).toEqual({ revision: null, steps: null });
    expect(cleared.content[0]).toEqual({ type: "text", text: "Progress card cleared" });
  });

  it.each([
    {
      name: "internal webchat channel",
      params: { channel: "webchat", explicitVisibleInChat: false },
      expected: true,
    },
    {
      name: "telegram with streaming.mode off",
      params: {
        channel: "telegram",
        config: { channels: { telegram: { streaming: { mode: "off" as const } } } },
        explicitVisibleInChat: true,
      },
      expected: false,
    },
    {
      name: "telegram account streaming.mode off overriding channel progress",
      params: {
        channel: "telegram",
        accountId: "bot-a",
        config: {
          channels: {
            telegram: {
              streaming: { mode: "progress" as const },
              accounts: { "bot-a": { streaming: { mode: "off" as const } } },
            },
          },
        },
        explicitVisibleInChat: true,
      },
      expected: false,
    },
    {
      name: "telegram account streaming.mode progress overriding channel off",
      params: {
        channel: "telegram",
        accountId: "bot-a",
        config: {
          channels: {
            telegram: {
              streaming: { mode: "off" as const },
              accounts: { "bot-a": { streaming: { mode: "progress" as const } } },
            },
          },
        },
        explicitVisibleInChat: true,
      },
      expected: true,
    },
    {
      name: "external non-progress channel with no live plan handler",
      params: { channel: "whatsapp", explicitVisibleInChat: false },
      expected: false,
    },
    {
      name: "external channel exec completion wake",
      params: {
        channel: "telegram",
        config: { channels: { telegram: { streaming: { mode: "progress" as const } } } },
        inputProvenance: { kind: "internal_system" as const, sourceTool: "exec" },
      },
      expected: false,
    },
  ])("resolves chat visibility for $name", ({ params, expected }) => {
    expect(resolveProgressCardVisibleInChat(params)).toBe(expected);
  });
});
