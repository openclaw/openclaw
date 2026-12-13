// Register the shared Git transport before any publication or run-lease consumer.
// oxfmt-ignore
import {
  SESSION_ID,
  SESSION_KEY,
  commands,
  createRealPublicationWorkspace,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  persistPublicationTestSession,
} from "./github-publication.test-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { readPersonalGitHubPublicationInDatabase as readReceipt } from "./github-personal-publication-store.worker.js";
import {
  callPersonalPublicationRpc,
  createPersonalPublicationFixture,
  personalPublicationAccount as account,
  personalPublicationRequest,
  preparePersonalPublicationFixtureAction,
} from "./github-personal-publication.test-support.js";

const mocks = githubPublicationTestMocks();

describe("personal publication definitive outcomes", () => {
  installGitHubPublicationTestHarness();
  let fixture: Awaited<ReturnType<typeof createPersonalPublicationFixture>>;
  beforeEach(async () => {
    fixture = await createPersonalPublicationFixture();
  });
  afterEach(() => vi.unstubAllGlobals());
  const rpc = (method: string, params?: Record<string, unknown>) =>
    callPersonalPublicationRpc(fixture, `sessions.github.${method}`, params);
  const request = () => personalPublicationRequest(fixture, "personal-publish");
  const read = (requestId?: string) =>
    readReceipt(
      openOpenClawStateDatabase().db,
      fixture.owner,
      requestId
        ? { requestId }
        : { sessionId: SESSION_ID, idempotencyKey: request().idempotencyKey },
    );
  it("retains an accepted open PR response after the requesting connection closes", async () => {
    const workspace = await createRealPublicationWorkspace();
    const transport = mocks.runCommand.getMockImplementation()!;
    mocks.runCommand.mockImplementation(async (argv: string[], options?: { input?: string }) => {
      const response = await transport(argv, options);
      if (argv.includes("POST") && argv.includes("repos/openclaw/openclaw/pulls")) {
        fixture.runtime.live = false;
      }
      return response;
    });

    const published = await fixture.coordinator.requestPersonalForSessionV2(
      request(),
      fixture.action,
    );

    expect(published).toMatchObject({
      status: "published",
      url: "https://github.com/openclaw/openclaw/pull/125200",
    });
    expect(read(published.requestId)).toMatchObject({
      status: "published",
      pull_request_url: "https://github.com/openclaw/openclaw/pull/125200",
    });
    await fixture.coordinator.resumeSessionRequests();
    expect(workspace.effects).toEqual(["push", "pull_request"]);
  });

  it("stops offering a pending confirmation once the session is archived", async () => {
    const { client, context, coordinator, generation } = fixture;
    await persistPublicationTestSession();
    const prepared = await preparePersonalPublicationFixtureAction({ client, context });
    const interruption = new Error("Publication claim preparation interrupted.");
    let preparedSources = 0;
    // Interrupt claim preparation after the request commits, preserving its receipt.
    const stopped = {
      ...prepared,
      prepareSource: (selector: Parameters<typeof prepared.prepareSource>[0]) => {
        if (++preparedSources === 2) {
          throw interruption;
        }
        return prepared.prepareSource(selector);
      },
    };
    await expect(coordinator.requestPersonalForSessionV2(request(), stopped)).rejects.toBe(
      interruption,
    );
    const row = read();
    expect(row).toMatchObject({ status: "requested", execution_id: null });
    const requestId = row!.request_id;
    const pending = await rpc("status", { sessionKey: SESSION_KEY, requestId });
    expect(pending[1]).toMatchObject({
      result: { status: "needs_confirmation" },
      confirmation: { generation, account },
    });
    // Archiving preserves sessionId/lifecycleRevision; archivedAt must retire confirmation.
    await patchSessionEntryCore({ agentId: "main", sessionKey: SESSION_KEY }, () => ({
      archivedAt: Date.now(),
    }));
    const stoppedSession = {
      result: { status: "failed", code: "session_changed" },
      confirmation: null,
    };
    expect((await rpc("status", { sessionKey: SESSION_KEY, requestId }))[1]).toMatchObject(
      stoppedSession,
    );
    expect((await rpc("options"))[1].pendingPersonal).toMatchObject(stoppedSession);
    expect(commands.some((argv) => argv.includes("push"))).toBe(false);
  });
});
