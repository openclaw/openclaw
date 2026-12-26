import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { onAgentEventForRun } from "../infra/agent-events.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { waitForTestChatRun } from "./test-helpers.e2e.js";

const timing = vi.hoisted(() => ({ approvalTimeoutMs: 120_000 }));

vi.mock("../infra/plugin-approvals.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/plugin-approvals.js")>();
  return {
    ...actual,
    get DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS() {
      return timing.approvalTimeoutMs;
    },
  };
});

type GatewayEvent = { event?: string; payload?: unknown };

const RELEASED_ANDROID_PLUGIN_PRESENTATION_KEYS = new Set([
  "kind",
  "title",
  "description",
  "detail",
  "severity",
  "pluginId",
  "toolName",
  "agentId",
  "scope",
  "allowedDecisions",
  "externalResolution",
]);

type Requested = { id: string; canDecide?: boolean; request: Record<string, unknown> };

function writeToolCalls(response: ServerResponse, calls: [string, Record<string, unknown>][]) {
  const items = calls.map(([name, args], index) => ({
    type: "function_call",
    id: `fc_parallel_${index}`,
    call_id: `call_parallel_${index}`,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  }));
  writeOpenAiResponsesSse(response, [
    ...items.flatMap((item, index) => [
      {
        type: "response.output_item.added",
        output_index: index,
        item: { ...item, status: "in_progress", arguments: "" },
      },
      {
        type: "response.function_call_arguments.done",
        item_id: item.id,
        output_index: index,
        arguments: item.arguments,
      },
      { type: "response.output_item.done", output_index: index, item },
    ]),
    {
      type: "response.completed",
      response: {
        id: "resp_parallel",
        status: "completed",
        output: items,
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    },
  ]);
}

it("holds a participant's call outside their access for the session creator", async ({
  signal,
}) => {
  const requests: Requested[] = [];
  const outputsSeen: string[] = [];
  const resolved: string[] = [];
  let notifyRequested: (() => void) | undefined;
  const nextRequest = async (count: number, terminal: Promise<unknown>) => {
    while (requests.length < count) {
      const raised = new Promise<void>((resolve) => {
        notifyRequested = resolve;
      });
      await awaitGateBeforeSettlement(
        raised,
        terminal.then((value) => {
          throw new Error(
            `Run ended before access request ${count}: ${JSON.stringify(value)} ${JSON.stringify(outputsSeen)}`,
          );
        }),
        `Run ended before access request ${count}`,
      );
    }
    return requests[count - 1]!;
  };
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { sender, invited, gateway, carol, providerReplies, state, events } = fixture;
      const updatedEvents: GatewayEvent[] = [];
      const updated = await fixture.connectCreator(
        "creator-updated-device",
        [GATEWAY_CLIENT_CAPS.APPROVALS, GATEWAY_CLIENT_CAPS.APPROVAL_REVIEW_EVIDENCE],
        (event) => updatedEvents.push(event),
      );
      const { key } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Access requests", visibility: "shared", permissionMode: "full" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: key };
      await sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      const outputs: string[] = [];
      let script: ((response: ServerResponse) => void)[] = [];
      providerReplies.reply = (body, response) => {
        const input = (JSON.parse(body) as { input: { type?: string; output?: string }[] }).input;
        for (const { type, output } of input) {
          if (type === "function_call_output" && output && !outputs.includes(output)) {
            outputs.push(output);
            outputsSeen.push(output);
          }
        }
        const next = body.includes("Generate a concise session title") ? undefined : script.shift();
        if (next) {
          next(response);
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: "access-reply",
          responseId: "access-response",
        });
      };
      const participantTurn = async (runId: string) => {
        await invited.request(
          "chat.send",
          { ...target, message: `Participant turn ${runId}`, idempotencyKey: runId },
          { signal },
        );
        return waitForTestChatRun(sender, runId, signal);
      };
      const fileA = path.join(state.workspaceDir, "allowed-once.txt");
      const fileB = path.join(state.workspaceDir, "denied.txt");
      const longContent = `ALLOWED_ONCE\u2066a\u202Eb${"x".repeat(20_000)}\u202E`;

      script = [
        (response) => writeToolCall(response, "write", { path: fileA, content: longContent }),
        (response) => writeToolCall(response, "write", { path: fileB, content: "DENIED" }),
      ];
      const first = participantTurn("access-allow-then-deny");
      const allowCard = await nextRequest(1, first);
      expect(allowCard).toMatchObject({
        canDecide: true,
        request: { toolName: "write", turnActor: { id: carol.id } },
      });
      const detail = String(allowCard.request.detail);
      expect(detail).toContain("ALLOWED_ONCE\\u{2066}a\\u{202E}b");
      expect(detail).not.toMatch(/[\u2066\u202E]/u);
      expect(Array.from(detail).length).toBeLessThanOrEqual(16_384);
      expect(detail.endsWith("…[truncated]")).toBe(true);
      expect(allowCard.request.allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(allowCard.request).not.toHaveProperty("scope");
      expect(allowCard.request).not.toHaveProperty("hasReviewEvidence");
      const updatedCard = await vi.waitFor(() =>
        expectDefined(
          updatedEvents.find(
            (event) =>
              event.event === "plugin.approval.requested" &&
              isRecord(event.payload) &&
              event.payload.id === allowCard.id,
          ),
          "updated creator card",
        ),
      );
      expect(updatedCard.payload).toMatchObject({
        canDecide: true,
        request: {
          detail,
          hasReviewEvidence: true,
          scope: { kind: "participant-session-grant", participant: "Carol", tool: "write" },
          allowedDecisions: ["allow-once", "allow-always", "deny"],
        },
      });
      type Listed = { id: string; request: Record<string, unknown> }[];
      const releasedList = await sender.request<Listed>("plugin.approval.list", {}, { signal });
      const updatedList = await updated.request<Listed>("plugin.approval.list", {}, { signal });
      const releasedListed = releasedList.find(({ id }) => id === allowCard.id)?.request;
      expect(releasedListed).not.toHaveProperty("hasReviewEvidence");
      expect(releasedListed).not.toHaveProperty("scope");
      expect(releasedListed?.allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(updatedList.find(({ id }) => id === allowCard.id)?.request).toMatchObject({
        hasReviewEvidence: true,
        scope: { kind: "participant-session-grant", participant: "Carol", tool: "write" },
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      });
      const released = await sender.request<{
        approval: { presentation: Record<string, unknown> };
      }>("approval.get", { id: allowCard.id }, { signal });
      expect(Object.keys(released)).toEqual(["approval"]);
      expect(
        Object.keys(released.approval.presentation).filter(
          (field) => !RELEASED_ANDROID_PLUGIN_PRESENTATION_KEYS.has(field),
        ),
      ).toEqual([]);
      expect(released.approval.presentation).toMatchObject({
        detail,
        allowedDecisions: ["allow-once", "deny"],
      });
      expect(released.approval.presentation).not.toHaveProperty("scope");
      type Replay = {
        approvalReplay?: { approvals: { id: string; presentation: Record<string, unknown> }[] };
      };
      const replayed = async (client: typeof sender) =>
        (
          await client.request<Replay>(
            "sessions.messages.subscribe",
            { key, includeApprovals: true },
            { signal },
          )
        ).approvalReplay?.approvals.find(({ id }) => id === allowCard.id)?.presentation;
      const releasedReplay = await replayed(sender);
      expect(releasedReplay).toMatchObject({ detail });
      expect(releasedReplay).not.toHaveProperty("hasReviewEvidence");
      expect(releasedReplay).not.toHaveProperty("scope");
      expect(releasedReplay?.allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(await replayed(updated)).toMatchObject({
        detail,
        hasReviewEvidence: true,
        scope: { kind: "participant-session-grant", participant: "Carol", tool: "write" },
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      });
      expect(events.invited.some((event) => event.event === "plugin.approval.requested")).toBe(
        false,
      );
      for (const client of [invited, gateway.client]) {
        for (const [method, params] of [
          ["plugin.approval.resolve", { id: allowCard.id, decision: "allow-once" }],
          ["approval.resolve", { id: allowCard.id, decision: "allow-once" }],
        ] as const) {
          await expect(client.request(method, params, { signal })).rejects.toThrow();
        }
      }
      await expect(fs.access(fileA)).rejects.toThrow();
      type Read = {
        approval: { presentation: { detail?: string; hasReviewEvidence?: boolean } };
        reviewEvidence?: string;
      };
      const pending = await sender.request<Read & { canDecide?: boolean }>(
        "approval.get",
        { id: allowCard.id, includeReviewEvidence: true, includeParticipation: true },
        { signal },
      );
      expect(pending.approval.presentation).toMatchObject({
        detail,
        hasReviewEvidence: true,
        scope: { kind: "participant-session-grant", participant: "Carol", tool: "write" },
      });
      expect(pending.canDecide).toBe(true);
      const shown = JSON.parse(expectDefined(pending.reviewEvidence, "full arguments")) as {
        content: string;
      };
      expect(shown).toEqual({ path: fileA, content: longContent });
      const other = await invited.request<Read>(
        "approval.get",
        { id: allowCard.id, includeReviewEvidence: true, includeParticipation: true },
        { signal },
      );
      expect(other.approval.presentation.detail).toBe(
        "Only the session creator can see the arguments of this call.",
      );
      expect(other).not.toHaveProperty("reviewEvidence");
      expect(other.approval.presentation).not.toHaveProperty("hasReviewEvidence");
      expect(other).toMatchObject({ canDecide: false });
      expect(JSON.stringify(other)).not.toContain("ALLOWED_ONCE");
      await sender.request(
        "plugin.approval.resolve",
        { id: allowCard.id, decision: "allow-once" },
        { signal },
      );
      const denyCard = await nextRequest(2, first);
      expect(denyCard.id).not.toBe(allowCard.id);
      expect(await fs.readFile(fileA, "utf8")).toBe(shown.content);
      await sender.request(
        "plugin.approval.resolve",
        { id: denyCard.id, decision: "deny" },
        { signal },
      );
      await expect(first).resolves.toMatchObject({ status: "ok" });
      await expect(fs.access(fileB)).rejects.toThrow();
      expect(outputs.at(-1)).toMatch(/session creator denied this call to write/);

      const fileC = path.join(state.workspaceDir, "exec-once.txt");
      script = [
        (response) =>
          writeToolCall(response, "exec", {
            command: `touch ${fileC}`,
          }),
      ];
      const execTurn = participantTurn("access-exec");
      const execCard = await nextRequest(3, execTurn);
      expect(execCard.request.toolName).toBe("exec");
      await sender.request(
        "plugin.approval.resolve",
        { id: execCard.id, decision: "allow-once" },
        { signal },
      );
      const execApproval = await vi.waitFor(
        () => {
          const event = events.sender.find((item) => item.event === "exec.approval.requested");
          if (!event || !isRecord(event.payload) || typeof event.payload.id !== "string") {
            throw new Error("exec approval not requested");
          }
          return event.payload.id;
        },
        { timeout: 30_000 },
      );
      await sender.request(
        "exec.approval.resolve",
        { id: execApproval, decision: "allow-once" },
        { signal },
      );
      await expect(execTurn).resolves.toMatchObject({ status: "ok" });
      expect(requests).toHaveLength(3);
      await fs.access(fileC);

      script = [(response) => writeToolCall(response, "openclaw", { message: "Restart." })];
      await expect(participantTurn("access-not-grantable")).resolves.toMatchObject({
        status: "ok",
      });
      expect(outputs.at(-1)).toMatch(/^openclaw is outside the tools this run allows/);
      expect(requests).toHaveLength(3);

      script = [
        (response) =>
          writeToolCalls(response, [
            ["ls", { path: state.workspaceDir }],
            ["ls", { path: state.workspaceDir }],
          ]),
      ];
      // Denying on the first card alone can release the pending slot before the other ls arrives.
      const runId = "access-coalesced";
      const duplicate = createDeferred<unknown>();
      const unsubscribe = onAgentEventForRun(runId, ({ stream, data }) => {
        if (stream === "tool" && data.phase === "result" && data.name === "ls") {
          duplicate.resolve(data.result);
        }
      });
      const coalesced = participantTurn(runId);
      const [lsCard, duplicateResult] = await Promise.all([
        nextRequest(4, coalesced),
        awaitGateBeforeSettlement(
          duplicate.promise,
          coalesced,
          "Run ended before the duplicate ls result",
        ),
      ]).finally(unsubscribe);
      expect(lsCard.request.toolName).toBe("ls");
      expect(duplicateResult).toMatchObject({
        details: { participation: { access: "pending", approvalId: lsCard.id } },
      });
      await sender.request(
        "plugin.approval.resolve",
        { id: lsCard.id, decision: "deny" },
        { signal },
      );
      await expect(coalesced).resolves.toMatchObject({ status: "ok" });
      expect(requests).toHaveLength(4);
      const lsOutputs = outputs.slice(-2).join("\n");
      expect(lsOutputs).toMatch(/already asked the session creator for access to ls/);
      expect(lsOutputs).toMatch(/releases only that earlier call; it grants no access/);

      script = [
        (response) => writeToolCall(response, "write", { path: fileB, content: "STOPPED" }),
      ];
      const stopped = participantTurn("access-stopped");
      const stopCard = await nextRequest(5, stopped);
      await sender.request("chat.abort", { ...target, runId: "access-stopped" }, { signal });
      await stopped;
      await expect.poll(() => resolved.includes(stopCard.id), { timeout: 10_000 }).toBe(true);
      await expect(
        sender.request(
          "plugin.approval.resolve",
          { id: stopCard.id, decision: "allow-once" },
          {
            signal,
          },
        ),
      ).rejects.toThrow();
      await expect(fs.access(fileB)).rejects.toThrow();

      timing.approvalTimeoutMs = 1_500;
      script = [(response) => writeToolCall(response, "write", { path: fileB, content: "LATE" })];
      const timedOut = participantTurn("access-timeout");
      const timeoutCard = await nextRequest(6, timedOut);
      await expect(timedOut).resolves.toMatchObject({ status: "ok" });
      expect(outputs.at(-1)).toMatch(/there was no response, so the call did not run/);
      await expect(
        sender.request(
          "plugin.approval.resolve",
          { id: timeoutCard.id, decision: "allow-once" },
          { signal },
        ),
      ).rejects.toThrow();
      await expect(fs.access(fileB)).rejects.toThrow();
    },
    {
      maxInvitedAccess: "send",
      invitedTools: ["read"],
      tools: {
        allow: ["read", "write", "ls", "exec", "openclaw"],
        codeMode: { enabled: false },
        toolSearch: false,
      },
      onSenderEvent: (event) => {
        if (!isRecord(event.payload) || typeof event.payload.id !== "string") {
          return;
        }
        if (event.event === "plugin.approval.requested") {
          requests.push(event.payload as Requested);
          notifyRequested?.();
        } else if (event.event === "plugin.approval.resolved") {
          resolved.push(event.payload.id);
        }
      },
    },
  );
});

type ToolGrantRow = { identityId: string; tool: string; grantedBy: string; actions: string[] };

it("allows a participant's tool for the session from their next message", async ({ signal }) => {
  const requests: Requested[] = [];
  let notifyRequested: (() => void) | undefined;
  const nextRequest = async (count: number, terminal: Promise<unknown>) => {
    while (requests.length < count) {
      const raised = new Promise<void>((resolve) => {
        notifyRequested = resolve;
      });
      await awaitGateBeforeSettlement(
        raised,
        terminal.then((value) => {
          throw new Error(`Run ended before access request ${count}: ${JSON.stringify(value)}`);
        }),
        `Run ended before access request ${count}`,
      );
    }
    return requests[count - 1]!;
  };
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const { sender, invited, alice, carol, providerReplies, state } = fixture;
      const { key } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Session grants", visibility: "shared", permissionMode: "full" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: key };
      const invite = () =>
        sender.request(
          "session.members.add",
          { ...target, identityId: carol.id, access: "send" },
          { signal },
        );
      await invite();
      const outputs: string[] = [];
      let script: ((response: ServerResponse) => void)[] = [];
      providerReplies.reply = (body, response) => {
        const input = (JSON.parse(body) as { input: { type?: string; output?: string }[] }).input;
        const output = input.findLast((item) => item.type === "function_call_output")?.output;
        if (output && !outputs.includes(output)) {
          outputs.push(output);
        }
        const next = body.includes("Generate a concise session title") ? undefined : script.shift();
        if (next) {
          next(response);
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: "grant-reply",
          responseId: "grant-response",
        });
      };
      const send = (runId: string) =>
        invited.request(
          "chat.send",
          { ...target, message: `Participant turn ${runId}`, idempotencyKey: runId },
          { signal },
        );
      const wait = (runId: string) => waitForTestChatRun(sender, runId, signal);
      const participantTurn = async (runId: string) => {
        await send(runId);
        return wait(runId);
      };
      const listGrants = async () =>
        (
          await sender.request<{ toolGrants?: ToolGrantRow[]; members: { identityId: string }[] }>(
            "session.members.listEvidence",
            target,
            { signal },
          )
        ).toolGrants ?? [];
      const file = (name: string) => path.join(state.workspaceDir, name);
      const grantWrite = async (runId: string, name: string) => {
        script = [
          (response) => writeToolCall(response, "write", { path: file(name), content: name }),
        ];
        const turn = participantTurn(runId);
        const card = await nextRequest(requests.length + 1, turn);
        await sender.request(
          "plugin.approval.resolve",
          { id: card.id, decision: "allow-always" },
          { signal },
        );
        await expect(turn).resolves.toMatchObject({ status: "ok" });
        expect(await fs.readFile(file(name), "utf8")).toBe(name);
      };
      const heldAgain = async (runId: string, name: string) => {
        const before = requests.length;
        script = [
          (response) => writeToolCall(response, "write", { path: file(name), content: name }),
        ];
        const turn = participantTurn(runId);
        const card = await nextRequest(before + 1, turn);
        type Resolved = { applied: boolean; approval: { presentation: Record<string, unknown> } };
        const resolve = () =>
          sender.request<Resolved>(
            "approval.resolve",
            { id: card.id, kind: "plugin", decision: "deny" },
            { signal },
          );
        for (const applied of [true, false]) {
          const reply = await resolve();
          expect(reply.applied).toBe(applied);
          expect(reply.approval.presentation).not.toHaveProperty("scope");
        }
        await expect(turn).resolves.toMatchObject({ status: "ok" });
        await expect(fs.access(file(name))).rejects.toThrow();
      };

      script = [
        (response) =>
          writeToolCall(response, "write", { path: file("granted.txt"), content: "GRANTED" }),
        (response) =>
          writeToolCall(response, "write", { path: file("same-turn.txt"), content: "SAME" }),
      ];
      const granting = participantTurn("grant-allow-session");
      const grantCard = await nextRequest(1, granting);
      await sender.request(
        "plugin.approval.resolve",
        { id: grantCard.id, decision: "allow-always" },
        { signal },
      );
      await expect(granting).resolves.toMatchObject({ status: "ok" });
      expect(await fs.readFile(file("granted.txt"), "utf8")).toBe("GRANTED");
      await expect(fs.access(file("same-turn.txt"))).rejects.toThrow();
      expect(
        outputs.filter((output) => output.includes("applies from the participant's next message")),
      ).toHaveLength(1);
      expect(requests).toHaveLength(1);
      expect(await listGrants()).toEqual([
        expect.objectContaining({
          identityId: carol.id,
          tool: "write",
          grantedBy: alice.id,
          actions: ["revoke", "makePermanent"],
        }),
      ]);
      const updated = await fixture.connectCreator(
        "creator-updated-device",
        [GATEWAY_CLIENT_CAPS.APPROVALS, GATEWAY_CLIENT_CAPS.APPROVAL_REVIEW_EVIDENCE],
        () => {},
      );
      type History = {
        items: { id: string; decision?: string; presentation: Record<string, unknown> }[];
      };
      const granted = async (client: typeof sender) =>
        (await client.request<History>("approval.history", {}, { signal })).items.find(
          ({ id }) => id === grantCard.id,
        );
      const releasedHistory = await granted(sender);
      expect(releasedHistory).toMatchObject({
        decision: "allow-always",
        presentation: { allowedDecisions: ["allow-once", "allow-always", "deny"] },
      });
      expect(releasedHistory?.presentation).not.toHaveProperty("scope");
      expect((await granted(updated))?.presentation).toMatchObject({
        scope: { kind: "participant-session-grant", participant: "Carol", tool: "write" },
      });

      script = [
        (response) => writeToolCall(response, "write", { path: file("next.txt"), content: "NEXT" }),
      ];
      await expect(participantTurn("grant-next-turn")).resolves.toMatchObject({ status: "ok" });
      expect(await fs.readFile(file("next.txt"), "utf8")).toBe("NEXT");
      expect(requests).toHaveLength(1);

      await expect(
        invited.request(
          "session.members.revokeToolGrant",
          { ...target, identityId: carol.id, tool: "write" },
          { signal },
        ),
      ).rejects.toThrow();
      expect(await listGrants()).toHaveLength(1);

      let releaseProvider: ((response: ServerResponse) => void) | undefined;
      const paused = new Promise<ServerResponse>((resolve) => {
        releaseProvider = resolve;
      });
      script = [(response) => releaseProvider?.(response)];
      await send("grant-running");
      const pausedResponse = await paused;
      await expect(
        sender.request(
          "session.members.revokeToolGrant",
          { ...target, identityId: carol.id, tool: "write" },
          { signal },
        ),
      ).resolves.toMatchObject({ ok: true, revoked: true, tool: "write", workStop: "stopped" });
      await expect(wait("grant-running")).resolves.not.toMatchObject({ status: "ok" });
      pausedResponse.destroy();
      expect(await listGrants()).toEqual([]);
      await heldAgain("grant-after-revoke", "after-revoke.txt");

      await grantWrite("grant-before-remove", "before-remove.txt");
      expect(await listGrants()).toHaveLength(1);
      await sender.request(
        "session.members.remove",
        { ...target, identityId: carol.id },
        { signal },
      );
      await invite();
      expect(await listGrants()).toEqual([]);
      await heldAgain("grant-after-reinvite", "after-reinvite.txt");

      await grantWrite("grant-before-reset", "before-reset.txt");
      expect(await listGrants()).toHaveLength(1);
      await sender.request("sessions.reset", { key, agentId: "main", reason: "reset" }, { signal });
      expect(await listGrants()).toEqual([]);

      script = [
        (response) =>
          writeToolCall(response, "write", { path: file("pending-reset.txt"), content: "RESET" }),
      ];
      const pendingTurn = participantTurn("grant-pending-reset");
      const pendingCard = await nextRequest(requests.length + 1, pendingTurn);
      await sender.request("sessions.reset", { key, agentId: "main", reason: "reset" }, { signal });
      const lateGrant = await sender
        .request(
          "plugin.approval.resolve",
          { id: pendingCard.id, decision: "allow-always" },
          { signal },
        )
        .then(
          () => "accepted",
          () => "refused",
        );
      await pendingTurn.catch(() => undefined);
      expect({ lateGrant, grants: await listGrants() }).toEqual({
        lateGrant: "refused",
        grants: [],
      });
      await expect(fs.access(file("pending-reset.txt"))).rejects.toThrow();

      await grantWrite("grant-before-role", "before-role.txt");
      let releaseCovered: ((response: ServerResponse) => void) | undefined;
      const coveredPause = new Promise<ServerResponse>((resolve) => {
        releaseCovered = resolve;
      });
      script = [(response) => releaseCovered?.(response)];
      await send("grant-covered-running");
      const coveredResponse = await coveredPause;
      const before = await sender.request<{ hash: string }>("config.get", {}, { signal });
      await sender.request(
        "config.patch",
        {
          baseHash: before.hash,
          raw: JSON.stringify({
            gateway: {
              roles: {
                definitions: { invited: { sessions: { invitedTools: ["read", "write"] } } },
              },
            },
          }),
        },
        { signal },
      );
      const covered = await sender.request(
        "session.members.revokeToolGrant",
        { ...target, identityId: carol.id, tool: "write", coveredByRole: true },
        { signal },
      );
      expect(covered).toMatchObject({ ok: true, revoked: true, tool: "write" });
      expect(covered).not.toHaveProperty("workStop");
      writeOpenAiResponsesText(coveredResponse, {
        text: "Done.",
        messageId: "covered-reply",
        responseId: "covered-response",
      });
      await expect(wait("grant-covered-running")).resolves.toMatchObject({ status: "ok" });
      expect(await listGrants()).toEqual([]);
      const requestsBeforeRole = requests.length;
      script = [
        (response) =>
          writeToolCall(response, "write", { path: file("through-role.txt"), content: "ROLE" }),
      ];
      await expect(participantTurn("grant-through-role")).resolves.toMatchObject({ status: "ok" });
      expect(await fs.readFile(file("through-role.txt"), "utf8")).toBe("ROLE");
      expect(requests).toHaveLength(requestsBeforeRole);
    },
    {
      maxInvitedAccess: "send",
      invitedTools: ["read"],
      tools: {
        allow: ["read", "write"],
        codeMode: { enabled: false },
        toolSearch: false,
      },
      onSenderEvent: (event) => {
        if (
          event.event === "plugin.approval.requested" &&
          isRecord(event.payload) &&
          typeof event.payload.id === "string"
        ) {
          requests.push(event.payload as Requested);
          notifyRequested?.();
        }
      },
    },
  );
});

it("never grants or runs a sender-denied tool, even from a stored session grant", async ({
  signal,
}) => {
  const requested: string[] = [];
  await withInvitedGuestGateway(
    signal,
    async ({ sender, invited, alice, carol, providerReplies, providerRequests, state }) => {
      const { key } = await sender.request<{ key: string }>(
        "sessions.create",
        {
          agentId: "main",
          label: "Sender-denied grant",
          visibility: "shared",
          permissionMode: "full",
        },
        { signal },
      );
      const target = { agentId: "main", sessionKey: key };
      await sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      let script: ((response: ServerResponse) => void)[] = [];
      providerReplies.reply = (body, response) => {
        const next = body.includes("Generate a concise session title") ? undefined : script.shift();
        if (next) {
          next(response);
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: "sender-grant-reply",
          responseId: "sender-grant-response",
        });
      };
      const turn = async (runId: string) => {
        await invited.request(
          "chat.send",
          { ...target, message: `Participant turn ${runId}`, idempotencyKey: runId },
          { signal },
        );
        await expect(waitForTestChatRun(sender, runId, signal)).resolves.toMatchObject({
          status: "ok",
        });
        return (
          JSON.parse(providerRequests.at(-1)!) as { input: { type?: string; output?: string }[] }
        ).input
          .filter((item) => item.type === "function_call_output")
          .map((item) => item.output ?? "");
      };
      const written = path.join(state.workspaceDir, "sender-denied.txt");

      script = [(response) => writeToolCall(response, "write", { path: written, content: "RAN" })];
      expect(await turn("sender-denied-request")).toEqual([
        "write is outside the tools this run allows. Do not retry write.",
      ]);
      expect(requested).toEqual([]);

      await patchSessionEntryCore(target, (entry) => ({
        participantToolGrants: {
          sessionId: entry.sessionId,
          grants: ["write", "ls"].map((tool) => ({
            profileId: carol.id,
            tool,
            grantedBy: alice.id,
            grantedAt: 1,
          })),
        },
      }));
      expect(
        (
          await sender.request<{ toolGrants?: { tool: string }[] }>(
            "session.members.listEvidence",
            target,
            { signal },
          )
        ).toolGrants?.map((grant) => grant.tool),
      ).toEqual(["write", "ls"]);

      script = [
        (response) => writeToolCall(response, "ls", { path: "." }),
        (response) => writeToolCall(response, "write", { path: written, content: "RAN" }),
      ];
      const granted = (await turn("sender-denied-granted")).slice(-2);
      expect(granted[0]).not.toMatch(/outside|session creator/);
      expect(granted[1]).toBe("write is outside the tools this run allows. Do not retry write.");
      expect(requested).toEqual([]);
      await expect(fs.access(written)).rejects.toThrow();
    },
    {
      maxInvitedAccess: "send",
      invitedTools: ["read"],
      tools: {
        allow: ["read", "ls", "write"],
        codeMode: { enabled: false },
        toolSearch: false,
        toolsBySender: { "*": { deny: ["write"] } },
      },
      onSenderEvent: (event) => {
        if (
          event.event === "plugin.approval.requested" &&
          isRecord(event.payload) &&
          typeof event.payload.id === "string"
        ) {
          requested.push(event.payload.id);
        }
      },
    },
  );
});
