import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { getSessionActorStorageBinding } from "../../config/sessions/session-actor-storage-binding.js";
import type { SessionActorStorageAuthority } from "../../config/sessions/session-actor-storage-contract.js";
import { SessionActorStorageAdmissionEndedError } from "../../infra/session-actor-storage-admission-error.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { runChatSendWithStorage } from "./chat-send-storage.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

const sessionKey = "agent:main:dashboard:incognito-storage-admission-ended";
const authority: SessionActorStorageAuthority = { assertCurrent() {}, authorize() {} };

afterEach(() => {
  memorySessionActorOwners.reset();
  vi.unstubAllEnvs();
});

it("expires a retained incognito chat admission when its storage handle is released", async () => {
  const stateDir = `/tmp/openclaw-chat-storage-admission-${randomUUID()}`;
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const path = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main" });
  const owner = memorySessionActorOwners.get({ agentId: "main", path });
  const actor = await owner.acquire(
    { database: owner.identity, sessionKey },
    { assertCurrent() {}, assertReadable() {} },
  );
  const created = await actor.storage!.mutate(
    {
      type: "session.entry.create",
      input: {
        entry: {
          sessionId: "admission-ended",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          incognito: true,
        },
      },
    },
    authority,
  );
  expect(created.kind).toBe("committed");
  await actor.release();

  const handlerOptions = {
    params: { sessionKey },
    context: { getRuntimeConfig: () => ({}), logGateway: { warn: vi.fn() } },
    respond: vi.fn(),
  } as unknown as GatewayRequestHandlerOptions;
  let observedError: unknown;
  await runChatSendWithStorage(handlerOptions, async (storage) => {
    expect(storage).toBeDefined();
    storage!.retain();
    const binding = getSessionActorStorageBinding({ sessionKey });
    expect(binding).toBeDefined();
    expect(() => binding!.authority.assertCurrent()).not.toThrow();
    storage!.release();
    try {
      binding!.authority.assertCurrent();
    } catch (error) {
      observedError = error;
    }
  });

  expect(observedError).toBeInstanceOf(SessionActorStorageAdmissionEndedError);
  expect(observedError).toMatchObject({ message: "Chat session storage admission ended" });
});
