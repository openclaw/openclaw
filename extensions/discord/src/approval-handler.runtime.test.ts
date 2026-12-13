import assert from "node:assert/strict";
import { createLazyChannelApprovalNativeRuntimeAdapterAsync } from "openclaw/plugin-sdk/approval-handler-adapter-runtime";
import { createChannelApprovalHandlerFromCapability } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { ExecApprovalActionDescriptor } from "openclaw/plugin-sdk/approval-reply-runtime";
import { describe, expect, it, vi } from "vitest";
import { parseExecApprovalData } from "./approval-custom-id.js";
import { discordApprovalNativeRuntime } from "./approval-handler.runtime.js";
import { createUserDmChannel } from "./internal/api.users.js";
import { parseCustomId } from "./internal/components.base.js";

vi.mock("./internal/api.users.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./internal/api.users.js")>()),
  createUserDmChannel: vi.fn(async () => ({ id: "dm-channel-1" })),
}));

const handlerContext = {
  cfg: {},
  accountId: "main",
  context: { token: "discord-token", config: {} },
};
type ApprovalRequest = Parameters<
  typeof discordApprovalNativeRuntime.presentation.buildPendingPayload
>[0]["request"];
function request<T extends ApprovalRequest["request"]>(id: string, data: T, expiresAtMs = 1_000) {
  return { id, request: data, createdAtMs: 0, expiresAtMs };
}
function approvalAction(decision: "allow-once" | "deny"): ExecApprovalActionDescriptor {
  return {
    label: decision === "deny" ? "Deny" : "Allow",
    decision,
    style: decision === "deny" ? "danger" : "success",
    command: "/approve",
  };
}

async function buildExecApprovalPayload(commandText: string, commandPreview?: string) {
  const pending = await discordApprovalNativeRuntime.presentation.buildPendingPayload({
    ...handlerContext,
    request: request("approval-1", { command: commandText }),
    approvalKind: "exec",
    nowMs: 0,
    view: {
      approvalKind: "exec",
      phase: "pending",
      approvalId: "approval-1",
      title: "Exec Approval Required",
      commandText,
      commandPreview: commandPreview ?? null,
      expiresAtMs: 1_000,
      metadata: [],
      actions: [approvalAction("allow-once"), approvalAction("deny")],
    },
  });
  expect(pending.body).not.toHaveProperty("nonce");
  expect(pending.body).not.toHaveProperty("enforce_nonce");
  return pending;
}

function approvalTextDisplays(payload: unknown): string[] {
  const contents: string[] = [];
  JSON.stringify(payload, (key, value: unknown) => {
    if (key === "content" && typeof value === "string") {
      contents.push(value);
    }
    return value;
  });
  return contents;
}

async function buildExecApprovalPayloadText(commandText: string): Promise<string> {
  return JSON.stringify(await buildExecApprovalPayload(commandText));
}

async function buildPluginApprovalPayloadText(params?: {
  severity?: "info" | "warning" | "critical";
  expiresAtMs?: number;
}): Promise<string> {
  const expiresAtMs = params?.expiresAtMs ?? 1_000;
  const pending = await discordApprovalNativeRuntime.presentation.buildPendingPayload({
    ...handlerContext,
    request: request(
      "plain-plugin-id",
      { title: "Install plugin", description: "Approve the requested plugin" },
      expiresAtMs,
    ),
    approvalKind: "plugin",
    nowMs: 0,
    view: {
      approvalKind: "plugin",
      phase: "pending",
      approvalId: "plain-plugin-id",
      title: "Install plugin",
      description: "Approve the requested plugin",
      severity: params?.severity ?? "warning",
      metadata: [],
      actions: [approvalAction("deny")],
      expiresAtMs,
    },
  } as never);
  return JSON.stringify(pending);
}

describe("discordApprovalNativeRuntime", () => {
  it.each([
    { phase: "resolved", decisionStatus: 204, detailStatus: 204 },
    { phase: "expired", decisionStatus: 204, detailStatus: 204 },
    { phase: "resolved", decisionStatus: 404, detailStatus: 204 },
    { phase: "expired", decisionStatus: 404, detailStatus: 403 },
  ] as const)(
    "cleans up $phase overflow after decision DELETE=$decisionStatus",
    async ({ phase, decisionStatus, detailStatus }) => {
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        const status = (url instanceof Request ? url.url : url.toString()).endsWith("/3")
          ? decisionStatus
          : detailStatus;
        return status === 204
          ? new Response(null, { status })
          : Response.json({ message: "Unavailable" }, { status });
      });
      try {
        await discordApprovalNativeRuntime.transport.updateEntry?.({
          ...handlerContext,
          context: { token: "discord-token", config: { cleanupAfterResolve: true } },
          request: request("approval-1", { command: "hostname" }),
          approvalKind: "exec",
          entry: { discordChannelId: "123", discordMessageId: "3", detailMessageIds: ["1", "2"] },
          payload: { type: 17, components: [{ type: 10, content: "Approved" }] },
          phase,
        });
        expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual(
          ["3", "1", "2"]
            .map((id) => [`https://discord.com/api/v10/channels/123/messages/${id}`, "DELETE"])
            .concat(
              decisionStatus === 404
                ? [["https://discord.com/api/v10/channels/123/messages/3", "PATCH"]]
                : [],
            ),
        );
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it.each([
    { phase: "detail", failure: "rejected", cleanup: true, deleteFails: false },
    { phase: "detail", failure: "missing", cleanup: true, deleteFails: false },
    { phase: "detail", failure: "ambiguous", cleanup: true, deleteFails: false },
    { phase: "decision", failure: "rejected", cleanup: true, deleteFails: false },
    { phase: "decision", failure: "rejected", cleanup: true, deleteFails: true },
    { phase: "decision", failure: "rejected", cleanup: false, deleteFails: false },
    { phase: "decision", failure: "missing", cleanup: true, deleteFails: false },
    { phase: "decision", failure: "ambiguous", cleanup: true, deleteFails: false },
    { phase: "decision", failure: "ambiguous-then-rejected", cleanup: true, deleteFails: false },
    { phase: "decision", failure: "pre-connect", cleanup: true, deleteFails: false },
    { phase: "decision", failure: "ambiguous-then-pre-connect", cleanup: true, deleteFails: false },
  ] as const)(
    "settles confirmed details after $phase $failure with cleanup=$cleanup/deleteFails=$deleteFails",
    async ({ phase, failure, cleanup, deleteFails }) => {
      const command = "literal command ".repeat(1000);
      const pendingPayload = await buildExecApprovalPayload(command);
      expect(pendingPayload.detailBodies!.length).toBeGreaterThan(1);
      const confirmed: string[] = [];
      const deleted: string[] = [];
      let interruptedNonce: string | undefined;
      let interruptedAttempts = 0;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        if (init?.method === "DELETE") {
          deleted.push((url instanceof Request ? url.url : url.toString()).split("/").at(-1)!);
          return deleteFails
            ? Response.json({ message: "Cleanup forbidden" }, { status: 403 })
            : new Response(null, { status: 204 });
        }
        assert(typeof init?.body === "string");
        const body: { nonce: string } = JSON.parse(init.body);
        const decision = init.body.includes("custom_id");
        if (!interruptedNonce && (phase === "decision" ? decision : confirmed.length === 1)) {
          interruptedNonce = body.nonce;
        }
        if (body.nonce === interruptedNonce) {
          interruptedAttempts += 1;
          if (
            failure === "ambiguous" ||
            ((failure === "ambiguous-then-rejected" || failure === "ambiguous-then-pre-connect") &&
              interruptedAttempts === 1)
          ) {
            throw new Error("socket hang up");
          }
          if (failure === "pre-connect" || failure === "ambiguous-then-pre-connect") {
            throw new TypeError("fetch failed", {
              cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
            });
          }
          return failure === "missing"
            ? Response.json({})
            : Response.json({ message: "Create forbidden" }, { status: 403 });
        }
        const id = String(confirmed.length + 1);
        confirmed.push(id);
        return Response.json({ id });
      });
      const uncertain = vi.fn();
      try {
        const delivery = discordApprovalNativeRuntime.transport.deliverPending({
          ...handlerContext,
          context: { token: "discord-token", config: { cleanupAfterResolve: cleanup } },
          request: request("approval-1", { command }),
          approvalKind: "exec",
          view: {} as never,
          plannedTarget: {
            surface: "approver-dm",
            reason: "preferred",
            target: { to: "user:555" },
          },
          preparedTarget: { discordChannelId: "123", recipientUserId: "555" },
          pendingPayload,
          onDeliveryUncertain: uncertain,
        });
        if (failure === "missing") {
          await expect(delivery).resolves.toBeNull();
        } else {
          await expect(delivery).rejects.toThrow(
            failure === "rejected" || failure === "ambiguous-then-rejected"
              ? "Create forbidden"
              : failure === "pre-connect" || failure === "ambiguous-then-pre-connect"
                ? "fetch failed"
                : "socket hang up",
          );
        }
        const actionableUncertainty =
          phase === "decision" && failure !== "rejected" && failure !== "pre-connect";
        expect(uncertain).toHaveBeenCalledTimes(actionableUncertainty ? 1 : 0);
        expect(deleted).toEqual(cleanup && !actionableUncertainty ? confirmed : []);
        if (actionableUncertainty && cleanup) {
          const entry = { discordChannelId: "123", detailMessageIds: confirmed };
          expect(uncertain).toHaveBeenCalledExactlyOnceWith(entry);
          await discordApprovalNativeRuntime.transport.updateEntry?.({
            ...handlerContext,
            context: { token: "discord-token", config: { cleanupAfterResolve: true } },
            request: request("approval-1", { command }),
            approvalKind: "exec",
            entry,
            payload: { type: 17, components: [{ type: 10, content: "Expired" }] },
            phase: "expired",
          });
          expect(deleted).toEqual(confirmed);
        }
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it.each([
    { phase: "resolved", cleanup: true, deleteStatus: 204, editStatus: 200, methods: ["DELETE"] },
    {
      phase: "resolved",
      cleanup: true,
      deleteStatus: 404,
      editStatus: 200,
      methods: ["DELETE", "PATCH"],
    },
    { phase: "expired", cleanup: true, deleteStatus: 204, editStatus: 200, methods: ["DELETE"] },
    { phase: "resolved", cleanup: false, deleteStatus: 204, editStatus: 403, methods: ["PATCH"] },
  ] as const)(
    "finalizes $phase approvals with cleanup=$cleanup and DELETE=$deleteStatus/PATCH=$editStatus",
    async ({ phase, cleanup, deleteStatus, editStatus, methods }) => {
      const container = { type: 17, components: [{ type: 10, content: "Approved" }] };
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        const status = init?.method === "DELETE" ? deleteStatus : editStatus;
        return status === 204
          ? new Response(null, { status })
          : Response.json(status === 200 ? { id: "456" } : { message: "Unavailable" }, { status });
      });
      try {
        await expect(
          discordApprovalNativeRuntime.transport.updateEntry?.({
            ...handlerContext,
            context: { token: "discord-token", config: { cleanupAfterResolve: cleanup } },
            request: request("approval-1", { command: "hostname" }),
            approvalKind: "exec",
            entry: { discordChannelId: "123", discordMessageId: "456" },
            payload: container,
            phase,
          }),
        ).resolves.toBeUndefined();
        expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(methods);
        for (const [url, init] of fetch.mock.calls) {
          expect(url).toBe("https://discord.com/api/v10/channels/123/messages/456");
          if (init?.method === "PATCH") {
            expect(typeof init.body).toBe("string");
            expect(JSON.parse(typeof init.body === "string" ? init.body : "{}")).toMatchObject({
              components: [container],
              allowed_mentions: { parse: [] },
            });
          }
        }
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it("encodes the explicit owner kind in exec and plugin approval buttons", async () => {
    const execPayload = await buildExecApprovalPayloadText("hostname");
    expect(execPayload).toContain("execapproval:kind=exec;id=approval-1;action=allow-once");
    expect(execPayload).toContain('"allowed_mentions":{"parse":[]}');
    await expect(buildPluginApprovalPayloadText()).resolves.toContain(
      "execapproval:kind=plugin;id=plain-plugin-id;action=deny",
    );
  });

  it("round-trips system-agent buttons emitted by the native approval handler", async () => {
    const buildPendingPayload = vi.fn(
      discordApprovalNativeRuntime.presentation.buildPendingPayload,
    );
    const handler = await createChannelApprovalHandlerFromCapability({
      label: "discord/approval-test",
      clientDisplayName: "Discord approval test",
      channel: "discord",
      channelLabel: "Discord",
      ...handlerContext,
      nowMs: () => 0,
      capability: {
        nativeRuntimeAsync: createLazyChannelApprovalNativeRuntimeAdapterAsync({
          capabilityBoundary: true,
          eventKinds: discordApprovalNativeRuntime.eventKinds,
          isConfigured: () => true,
          shouldHandle: () => true,
          load: async () => ({
            ...discordApprovalNativeRuntime,
            presentation: { ...discordApprovalNativeRuntime.presentation, buildPendingPayload },
          }),
        }),
      },
    });
    assert(handler);
    try {
      await handler.handleRequested(
        request("change-1", {
          title: "Apply proposed change",
          description: "Rewrite the scheduler.",
          command: "rewrite scheduler",
          proposalHash: "hash-1",
          sessionId: "session-1",
          allowedDecisions: ["allow-once", "deny"],
        }),
      );
      expect(buildPendingPayload).toHaveBeenCalledOnce();
      const pending = await buildPendingPayload.mock.results[0]?.value;
      const customIds: string[] = [];
      JSON.stringify(pending, (key, value: unknown) => {
        if (key === "custom_id" && typeof value === "string") {
          customIds.push(value);
        }
        return value;
      });
      expect(customIds.map((id) => parseExecApprovalData(parseCustomId(id).data))).toEqual([
        { approvalId: "change-1", approvalKind: "system-agent", action: "allow-once" },
        { approvalId: "change-1", approvalKind: "system-agent", action: "deny" },
      ]);
    } finally {
      await handler.stop();
    }
  });

  it.each([
    { severity: "info" as const, accentColor: 0x5865f2 },
    { severity: "critical" as const, accentColor: 0xed4245 },
  ])("preserves $severity plugin approval styling and clamps expiry", async (params) => {
    const payload = await buildPluginApprovalPayloadText({
      severity: params.severity,
      expiresAtMs: -1,
    });

    expect(payload).toContain(`"accent_color":${params.accentColor}`);
    expect(payload).toContain("Expires <t:0:R>");
  });

  it.each([
    ["exec", "resolved", "allow-once", "Allowed (once)", 0x57f287],
    ["exec", "resolved", "allow-always", "Allowed (always)", 0x5865f2],
    ["system-agent", "resolved", "deny", "Denied", 0xed4245],
    ["exec", "expired", undefined, "Expired", 0x99aab5],
  ] as const)(
    "preserves %s %s approval components and terminal preview limits (%s)",
    async (approvalKind, phase, decision, label, accentColor) => {
      const systemAgent = approvalKind === "system-agent";
      const commandLimit = 500;
      const secondaryLimit = 300;
      const command = `${"x".repeat(commandLimit)}😀`;
      const secondary = `${"y".repeat(secondaryLimit)}😀`;
      const view = {
        approvalId: "approval-<@123>",
        approvalKind,
        phase,
        title: "Exec Approval Required",
        metadata: [{ label: "agent", value: "crew" }],
        commandText: command,
        commandPreview: secondary,
        ...(phase === "resolved" ? { decision, resolvedBy: "<@456>" } : {}),
        ...(systemAgent
          ? {
              operationSummary: command,
              applicationStatus: "not-applied",
            }
          : {}),
      };
      const args = {
        ...handlerContext,
        view,
      };
      const result =
        phase === "resolved"
          ? await discordApprovalNativeRuntime.presentation.buildResolvedResult(args as never)
          : await discordApprovalNativeRuntime.presentation.buildExpiredResult(args as never);

      assert(result.kind === "update");
      const container = result.payload;
      expect(container).toMatchObject({
        type: 17,
        accent_color: accentColor,
        components: expect.arrayContaining(
          [
            `## ${systemAgent ? "OpenClaw Change" : "Exec"} Approval: ${label}`,
            `### ${systemAgent ? "Change" : "Command"}\n\`\`\`\n${"x".repeat(commandLimit)}...\n\`\`\``,
            `### Shell Preview\n\`\`\`\n${"y".repeat(secondaryLimit)}...\n\`\`\``,
            "- agent: crew",
            "-# ID: approval\\-\\<@123\\>",
            phase === "resolved" ? "Resolved by \\<@456\\>" : "This approval request has expired.",
          ].map((content) => ({ content, type: 10 })),
        ),
      });
      expect(JSON.stringify(container)).not.toContain("custom_id");
    },
  );

  it("keeps ordinary pending command tails and Allow in the same message", async () => {
    const command = `${"a".repeat(3038)}😀🇺🇸; echo \`one\` \`\`two\`\`; echo complete-tail`;
    const pending = await buildExecApprovalPayload(command);
    expect(JSON.stringify(pending.body)).toContain(command);
    expect(JSON.stringify(pending.body)).toContain(
      "execapproval:kind=exec;id=approval-1;action=allow-once",
    );
    expect(pending.detailBodies).toBeUndefined();
  });

  it("renders fence-containing complete evidence as labeled reversible JSON strings", async () => {
    const command = "printf '\\`'\n```sh\n<@123> & \"quoted\"\n```";
    const preview = '```\n\t\\"shell preview\n```';
    const pending = await buildExecApprovalPayload(command, preview);
    expect(pending.detailBodies).toBeUndefined();
    const contents = approvalTextDisplays(pending.body);
    for (const [label, expected] of [
      ["Command", command],
      ["Shell Preview", preview],
    ] as const) {
      const section = contents.find((text) => text.startsWith(`### ${label} (JSON string)\n`));
      assert(section);
      const encoded = section.split("\n```\n")[1]!.split("\n```")[0]!;
      expect(encoded).not.toContain("`");
      expect(encoded).toContain("\\u0060");
      expect(JSON.parse(encoded)).toBe(expected);
    }
    expect(contents.join("").length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(pending.body)).toContain(
      "execapproval:kind=exec;id=approval-1;action=allow-once",
    );
    expect(JSON.stringify(pending.body)).toContain(
      "execapproval:kind=exec;id=approval-1;action=deny",
    );
  });

  it("renders fence-containing overflow with bounded lossless command and preview parts", async () => {
    const command = `\`\`\`${'\u0001`\\"\t\n'.repeat(1800)}COMMAND-TAIL`;
    const preview = `\`\`\`${"preview\t\\`\n".repeat(700)}PREVIEW-TAIL`;
    const pending = await buildExecApprovalPayload(command, preview);
    const parts = pending.detailBodies ?? [];
    expect(parts.length).toBeGreaterThan(1);
    const reconstructed = { Command: "", "Shell Preview": "" };
    for (const [index, body] of parts.entries()) {
      const contents = approvalTextDisplays(body);
      expect(contents.join("").length).toBeLessThanOrEqual(4000);
      expect(contents[0]).toContain(`Exec Approval Detail ${index + 1}/${parts.length}`);
      expect(contents[0]).toContain("ID: approval\\-1");
      const match = /\n(Command|Shell Preview) \(JSON string\)\n```\n([\s\S]*)\n```$/.exec(
        contents[0]!,
      );
      assert(match);
      expect(match[2]).not.toContain("`");
      const value: unknown = JSON.parse(match[2]!);
      assert(typeof value === "string");
      reconstructed[match[1] as keyof typeof reconstructed] += value;
      expect(JSON.stringify(body)).not.toContain("custom_id");
    }
    expect(reconstructed).toEqual({ Command: command, "Shell Preview": preview });
    expect(approvalTextDisplays(pending.body).join("").length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(pending.body)).toContain(
      `Review all ${parts.length} preceding detail messages`,
    );
    expect(JSON.stringify(pending.body)).toContain("approve/approval-1");
    expect(JSON.stringify(pending.body)).toContain(
      "execapproval:kind=exec;id=approval-1;action=allow-once",
    );
    expect(JSON.stringify(pending.body)).toContain(
      "execapproval:kind=exec;id=approval-1;action=deny",
    );
  });

  it.each([
    { phase: "none", failure: "none" },
    { phase: "detail", failure: "missing" },
    { phase: "detail", failure: "ambiguous" },
    { phase: "detail", failure: "rejected" },
    { phase: "decision", failure: "missing" },
    { phase: "decision", failure: "ambiguous" },
    { phase: "decision", failure: "rejected" },
  ] as const)(
    "delivers complete overflow before controls; $phase $failure",
    async ({ phase, failure }) => {
      const command = `${"x`😀".repeat(4000)}TAIL`;
      const pendingPayload = await buildExecApprovalPayload(command);
      const detailText: string[] = [];
      for (const body of pendingPayload.detailBodies ?? []) {
        const contents = approvalTextDisplays(body);
        expect(contents.join("").length).toBeLessThanOrEqual(4000);
        detailText.push(contents[0]!.split("\n```\n")[1]!.split("\n```")[0]!);
        expect(JSON.stringify(body)).not.toContain("custom_id");
      }
      expect(detailText.join("")).toBe(command);
      const bodies: Array<{ nonce: string; enforce_nonce: boolean }> = [];
      let interruptedNonce: string | undefined;
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
        assert(typeof init?.body === "string");
        const body: { nonce: string; enforce_nonce: boolean } = JSON.parse(init.body);
        bodies.push(body);
        const decision = init.body.includes("custom_id");
        if (
          !interruptedNonce &&
          (phase === "decision" ? decision : phase === "detail" && bodies.length === 2)
        ) {
          interruptedNonce = body.nonce;
        }
        if (body.nonce === interruptedNonce) {
          if (failure === "ambiguous") {
            throw new Error("socket hang up");
          }
          return failure === "missing"
            ? Response.json({})
            : Response.json({ message: "Forbidden" }, { status: 403 });
        }
        return Response.json({ id: String(bodies.length) });
      });
      const uncertain = vi.fn();
      try {
        const delivery = discordApprovalNativeRuntime.transport.deliverPending({
          ...handlerContext,
          request: request("approval-1", { command }),
          approvalKind: "exec",
          view: {} as never,
          plannedTarget: { surface: "origin", reason: "preferred", target: { to: "123" } },
          preparedTarget: { discordChannelId: "123" },
          pendingPayload,
          onDeliveryUncertain: uncertain,
        });
        if (phase !== "none") {
          if (failure === "missing") {
            await expect(delivery).resolves.toBeNull();
          } else {
            await expect(delivery).rejects.toThrow();
          }
          const logicalCreates = new Set(bodies.map((body) => body.nonce));
          expect(logicalCreates.size).toBe(phase === "detail" ? 2 : detailText.length + 1);
          if (failure === "ambiguous") {
            expect(bodies.filter((body) => body.nonce === interruptedNonce).length).toBeGreaterThan(
              1,
            );
          }
          if (phase === "detail") {
            expect(JSON.stringify(bodies)).not.toContain("custom_id");
          }
          expect(uncertain).toHaveBeenCalledTimes(
            phase === "decision" && failure !== "rejected" ? 1 : 0,
          );
        } else {
          const entry = await delivery;
          expect(entry?.detailMessageIds).toHaveLength(detailText.length);
          expect(new Set(bodies.map((body) => body.nonce)).size).toBe(detailText.length + 1);
          expect(JSON.stringify(bodies.slice(0, -1))).not.toContain("custom_id");
          expect(JSON.stringify(bodies.at(-1))).toContain(
            "execapproval:kind=exec;id=approval-1;action=allow-once",
          );
        }
        expect(bodies.every((body) => body.enforce_nonce)).toBe(true);
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it("routes origin approval updates to the Discord thread channel when threadId is present", async () => {
    const prepared = await discordApprovalNativeRuntime.transport.prepareTarget({
      ...handlerContext,
      plannedTarget: {
        surface: "origin",
        reason: "preferred",
        target: {
          to: "123456789",
          threadId: "777888999",
        },
      },
      request: request("req-1", { command: "hostname" }),
      approvalKind: "exec",
      view: {} as never,
      pendingPayload: {} as never,
    });

    expect(prepared).toEqual({
      dedupeKey: "777888999",
      target: {
        discordChannelId: "777888999",
      },
    });
  });

  it("opens the approver DM channel from a user direct target", async () => {
    const prepared = await discordApprovalNativeRuntime.transport.prepareTarget({
      ...handlerContext,
      plannedTarget: {
        surface: "approver-dm",
        reason: "preferred",
        target: { to: "user:555555555" },
      },
      request: request("req-1", { command: "hostname" }),
      approvalKind: "exec",
      view: {} as never,
      pendingPayload: {} as never,
    });

    expect(vi.mocked(createUserDmChannel)).toHaveBeenCalledWith(expect.anything(), "555555555");
    expect(prepared).toEqual({
      dedupeKey: "dm-channel-1",
      target: { discordChannelId: "dm-channel-1", recipientUserId: "555555555" },
    });
  });
});
