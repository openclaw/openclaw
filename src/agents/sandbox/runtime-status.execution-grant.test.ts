import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveSandboxRuntimeStatusAsync } from "./runtime-status.js";

const sessionKey = "agent:main:main";
// A direct message sharing the main session classifies its mode under this rowless peer key.
const peerKey = "agent:main:telegram:default:direct:guest-peer";

it.each([
  {
    mode: "off" as const,
    sandbox: "required" as const,
    expected: {
      sandboxed: true,
      sandboxRequired: true,
      isolationSubject: { kind: "profile", profileId: "guest" },
    },
  },
  {
    mode: "off" as const,
    sandbox: undefined,
    expected: { sandboxed: false, sandboxRequired: false },
  },
  {
    mode: "non-main" as const,
    sandbox: undefined,
    expected: { sandboxed: true, sandboxRequired: false },
  },
])(
  "classifies a peer key over a $sandbox session in mode $mode",
  async ({ mode, sandbox, expected }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode } } } };
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: "main-session",
          updatedAt: 1,
          ...(sandbox ? { sandbox } : {}),
          createdActor: { type: "human", source: "profile", id: "guest" },
        },
      );
      expect(
        await resolveSandboxRuntimeStatusAsync({
          cfg,
          agentId: "main",
          sessionKey,
          classificationSessionKey: peerKey,
        }),
      ).toMatchObject(expected);
    });
  },
);
