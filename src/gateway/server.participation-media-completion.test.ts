import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getActiveMediaGenerationRunCount } from "../agents/media-generation-activity.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { generatedMediaGateway, onGenerating } from "./generated-media-gateway.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import { operatorRefusalText } from "./operator-refusal.js";
import * as operatorAdmission from "./operator-run-recovery.js";
import * as sessionSharing from "./session-sharing-authorization-async.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";

type Gateway = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];

const imageGateway = {
  ...generatedMediaGateway,
  maxInvitedAccess: "send",
} satisfies Parameters<typeof withInvitedGuestGateway>[2];

async function prepareImages(
  { sender, carol, providerReplies, state }: Gateway,
  signal: AbortSignal,
  invitation: { access?: "send" } = { access: "send" },
) {
  const cwd = path.dirname(await state.writeText("shared/plan.txt", "shared plan"));
  const elsewhere = await state.writeText("elsewhere/note.txt", "creator note");
  const generate = async (
    client: typeof sender,
    label: string,
    tool: { name: string; args: Record<string, string> } = {
      name: "read",
      args: { path: elsewhere },
    },
    direct = false,
  ) => {
    const { key } = await sender.request<{ key: string }>(
      "sessions.create",
      { agentId: "main", label, visibility: "shared", permissionMode: "full", cwd },
      { signal },
    );
    const target = { agentId: "main", sessionKey: key };
    await sender.request(
      "session.members.add",
      { ...target, identityId: carol.id, ...invitation },
      { signal },
    );
    const generating = createDeferred<() => void>();
    onGenerating(generating.resolve);
    const started = createDeferred();
    const result = createDeferred<string>();
    let step = direct ? 2 : 0;
    providerReplies.reply = (body, response) => {
      step += 1;
      const id = `${label}-${step}`;
      const say = (text: string) =>
        writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}-r` });
      if (step === 1) {
        writeToolCall(response, "image_generate", { prompt: "a red square" });
      } else if (step === 2) {
        say("Started.");
        started.resolve();
      } else if (step === 3) {
        writeToolCall(response, tool.name, tool.args);
      } else {
        const { input } = JSON.parse(body) as { input: { output?: unknown }[] };
        result.resolve(JSON.stringify(input.at(-1)?.output));
        say("Here it is.");
      }
    };
    if (direct) {
      const call = { ...target, name: "image_generate", args: { prompt: "a red square" } };
      expect(await client.request("tools.invoke", call, { signal })).toMatchObject({ ok: true });
      started.resolve();
    } else {
      await client.request(
        "chat.send",
        { ...target, message: "Draw a red square", idempotencyKey: label },
        { signal },
      );
    }
    const finish = await withinTest(generating.promise, signal);
    await withinTest(started.promise, signal);
    return { target, finish, result };
  };

  const filesIn = async (target: { agentId: string; sessionKey: string }) => {
    await expect.poll(() => getActiveMediaGenerationRunCount(), { timeout: 60_000 }).toBe(0);
    const { messages } = await sender.request<{ messages: unknown[] }>("chat.history", target, {
      signal,
    });
    return messages.filter((message) => /generated[^"]*\.png/u.test(JSON.stringify(message)));
  };
  return { generate, filesIn };
}

it("replies to a finished image with its requester's current tools and folder", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (gateway) => {
      const { sender, invited, carol, providerRequests } = gateway;
      const { generate, filesIn } = await prepareImages(gateway, signal);
      const own = await generate(sender, "Own image");
      own.finish();
      expect(await withinTest(own.result.promise, signal)).toContain("creator note");

      const shared = await generate(invited, "Shared image");
      shared.finish();
      const refused = await withinTest(shared.result.promise, signal);
      expect(refused).toContain("escapes sandbox root");
      expect(refused).not.toContain("creator note");

      const left = await generate(invited, "Left image");
      await sender.request(
        "session.members.remove",
        { ...left.target, identityId: carol.id },
        { signal },
      );
      const requestsBefore = providerRequests.length;
      left.finish();
      const files = await filesIn(left.target);
      expect(files).toHaveLength(1);
      expect(JSON.stringify(files)).not.toContain("retained here");
      expect(providerRequests).toHaveLength(requestsBefore);
    },
    {
      ...imageGateway,
      invitedScopes: ["operator.sessions.read"],
      invitedTools: ["read", "image_generate"],
    },
  );
});

it("replies to a finished image after its owner disconnects", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (gateway) => {
      const { generate, filesIn } = await prepareImages(gateway, signal);
      const laptop = await gateway.connectCreator("laptop", [], () => {});
      const away = await generate(laptop, "Away image");
      await disconnectGatewayClient(laptop);
      away.finish();
      expect(await withinTest(away.result.promise, signal)).toContain("creator note");
      expect(await filesIn(away.target)).toHaveLength(1);
    },
    imageGateway,
  );
});

it.for([
  { request: "a chat message", direct: false },
  { request: "a direct tool call", direct: true },
])(
  "refuses administrator tools in the reply to an image from $request after its requester loses the role",
  async ({ direct }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (gateway) => {
        const { sender, invited, carol } = gateway;
        const { generate, filesIn } = await prepareImages(gateway, signal, {});
        const lookup = {
          name: "gateway",
          args: { action: "config.schema.lookup", path: "session" },
        };
        const kept = await generate(invited, "Administrator image", lookup, direct);
        kept.finish();
        expect(await withinTest(kept.result.promise, signal)).toMatch(/ok\W+true/u);

        const lost = await generate(invited, "Former administrator image", lookup, direct);
        await sender.request("users.setRole", { profileId: carol.id, role: "creator" }, { signal });
        lost.finish();
        expect(await withinTest(lost.result.promise, signal)).toContain(
          operatorRefusalText("owner-only", "run gateway"),
        );
        expect(await filesIn(lost.target)).toHaveLength(1);
      },
      {
        ...imageGateway,
        tools: { ...imageGateway.tools, allow: ["read", "image_generate", "gateway"] },
        carolRole: "administrator",
        invitedScopes: ["operator.admin"],
      },
    );
  },
);

function onSignInCheck(beforeRead: () => void) {
  const read = operatorAdmission.restoreGatewayQueuedOperatorRecovery;
  return vi
    .spyOn(operatorAdmission, "restoreGatewayQueuedOperatorRecovery")
    .mockImplementation(async (...args) => {
      beforeRead();
      return await read(...args);
    });
}

function onChatAccessCheck(beforeRead: () => void) {
  const read = sessionSharing.prepareSessionPrincipalRunAuthority;
  return vi
    .spyOn(sessionSharing, "prepareSessionPrincipalRunAuthority")
    .mockImplementation(async (...args) => {
      beforeRead();
      return await read(...args);
    });
}

it.for([
  { check: "before the reply starts", watch: onSignInCheck },
  { check: "while the reply is admitted", watch: onChatAccessCheck },
])(
  "replies once after access could not be read for a moment $check",
  async ({ watch }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (gateway) => {
        const { generate, filesIn } = await prepareImages(gateway, signal);
        const later = await generate(gateway.sender, "Later image");
        const requestsBefore = gateway.providerRequests.length;
        let reads = 0;
        const admission = watch(() => {
          reads += 1;
          if (reads === 1) {
            throw new GatewayOperatorAccessUnavailableError();
          }
        });
        try {
          later.finish();
          expect(await withinTest(later.result.promise, signal)).toContain("creator note");
          expect(reads).toBeGreaterThan(1);
          expect(await filesIn(later.target)).toHaveLength(1);
          expect(gateway.providerRequests).toHaveLength(requestsBefore + 2);
        } finally {
          admission.mockRestore();
        }
      },
      imageGateway,
    );
  },
);

it.for([
  { access: "can be read", readable: true },
  { access: "cannot be read", readable: false },
])(
  "starts no reply when the conversation is reset while access $access",
  async ({ readable }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (gateway) => {
        const { generate } = await prepareImages(gateway, signal);
        const pending = await generate(gateway.sender, "Reset image");
        const requestsBefore = gateway.providerRequests.length;
        const read = operatorAdmission.restoreGatewayQueuedOperatorRecovery;
        let reset = false;
        const admission = vi
          .spyOn(operatorAdmission, "restoreGatewayQueuedOperatorRecovery")
          .mockImplementation(async (...args) => {
            if (reset) {
              return await read(...args);
            }
            reset = true;
            await gateway.sender.request(
              "sessions.reset",
              { key: pending.target.sessionKey },
              { signal },
            );
            if (readable) {
              return await read(...args);
            }
            throw new GatewayOperatorAccessUnavailableError();
          });
        try {
          pending.finish();
          await expect.poll(() => getActiveMediaGenerationRunCount(), { timeout: 60_000 }).toBe(0);
          expect(reset).toBe(true);
          expect(gateway.providerRequests).toHaveLength(requestsBefore);
        } finally {
          admission.mockRestore();
        }
      },
      imageGateway,
    );
  },
);
