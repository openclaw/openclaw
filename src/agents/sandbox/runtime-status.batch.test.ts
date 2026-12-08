import { afterEach, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  readSandboxRuntimeStatusesForDelivery,
  type SandboxRuntimeStatusParams,
  withSandboxRuntimeStatusInWorker,
} from "./runtime-status.js";

afterEach(() => memorySessionActorOwners.reset());

type Request = Omit<SandboxRuntimeStatusParams, "preparedSessionEntry">;

async function readBoth(requests: Request[], env: NodeJS.ProcessEnv, cwd: string) {
  const source = { env, cwd, assertCurrent() {} };
  const single = await Promise.all(
    requests.map((request) => withSandboxRuntimeStatusInWorker(request, source, async (s) => s)),
  );
  // Only the batch read carries a delivery policy key; toEqual skips undefined fields.
  const batch = (await readSandboxRuntimeStatusesForDelivery(requests, env, () => {})).map(
    (status) => Object.assign(status, { deliveryPolicyKey: undefined }),
  );
  return { single, batch };
}

it("applies the run session's own-row grant in the batch read as in the singular read", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode: "off" } } } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:main";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey, env: state.env },
      {
        sessionId: "main-session",
        updatedAt: 1,
        sandbox: "required",
        createdActor: { type: "human", source: "profile", id: "guest" },
      },
    );
    // A direct message sharing the main session classifies under this rowless peer key.
    const { single, batch } = await readBoth(
      [
        {
          cfg,
          agentId: "main",
          sessionKey,
          classificationSessionKey: "agent:main:telegram:default:direct:guest-peer",
        },
      ],
      state.env,
      state.workspaceDir,
    );
    expect(single).toMatchObject([
      {
        sandboxed: true,
        sandboxRequired: true,
        isolationSubject: { kind: "profile", profileId: "guest" },
      },
    ]);
    expect(batch).toEqual(single);
  });
});

it("classifies native-read rows in the batch read as in the singular read", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode: "all" } } } };
    setRuntimeConfigSnapshot(cfg);
    const storePath = resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
    const present = "agent:main:dashboard:incognito-present";
    await replaceSessionEntry(
      { agentId: "main", sessionKey: present, storePath, env: state.env },
      { sessionId: "present", updatedAt: 1, incognito: true, sandboxMode: "off" },
    );
    const { single, batch } = await readBoth(
      [
        // Incognito store path with a memory owner.
        { cfg: { ...cfg, session: { store: storePath } }, agentId: "main", sessionKey: present },
        // Incognito key whose memory owner was never created.
        { cfg, agentId: "main", sessionKey: "agent:main:dashboard:incognito-absent" },
      ],
      state.env,
      state.workspaceDir,
    );
    expect(single).toMatchObject([{ sandboxed: false }, { sandboxed: true }]);
    expect(batch).toEqual(single);
  });
});
