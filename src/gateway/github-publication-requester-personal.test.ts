// Register the shared Git transport before publication and run-lease consumers.
// oxfmt-ignore
import {
  SESSION_KEY,
  commandCalls,
  commands,
  githubPublicationTestMocks,
  installGitHubPublicationTestHarness,
  publicationRequest,
  systemPublicationRequester,
} from "./github-publication.test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  mutateUserGitHubConnection,
  readUserGitHubConnectionAsync,
} from "../state/user-github-connections.js";
import { withoutMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { readPersonalGitHubPublicationInDatabase } from "./github-personal-publication-store.worker.js";
import {
  callPersonalPublicationRpc,
  createPersonalPublicationFixture,
} from "./github-personal-publication.test-support.js";
import { personalGitHubStatusAsync } from "./github-personal-status.js";
import { createGitHubPublicationRequesterFixture } from "./github-publication-requester.test-support.js";

const mocks = githubPublicationTestMocks();

describe("publication as the requesting person", () => {
  installGitHubPublicationTestHarness({ creatorEmail: "bob@example.test" });
  afterEach(() => vi.unstubAllGlobals());

  it("saves the person's opt-in without changing identity or letting an agent enable it", async () => {
    const f = await createPersonalPublicationFixture();
    const before = await readUserGitHubConnectionAsync(f.owner);
    const rpc = (enabled: boolean, extra = {}) =>
      withoutMainThreadSql(() =>
        callPersonalPublicationRpc(f, "users.github.publishingPreference", {
          allowConversationalPublishing: enabled,
          ...extra,
        }),
      );
    expect((await personalGitHubStatusAsync(f.action)).allowConversationalPublishing).toBe(false);
    expect((await rpc(true))[1]).toMatchObject({ allowConversationalPublishing: true });
    expect(await readUserGitHubConnectionAsync(f.owner)).toEqual({
      ...before,
      allowConversationalPublishing: true,
    });
    expect(await readUserGitHubConnectionAsync(f.otherOwner)).toBeUndefined();
    expect((await rpc(true, { profileId: f.otherOwner }))[0]).toBe(false);
    expect((await rpc(false))[1]).toMatchObject({ allowConversationalPublishing: false });
    f.client.internal = { ...f.client.internal, syntheticClient: true };
    expect((await rpc(true))[0]).toBe(false);
    expect((await readUserGitHubConnectionAsync(f.owner))?.allowConversationalPublishing).toBe(
      false,
    );
  });

  it.each([false, true])(
    "preserves the agent's PR text with conversational publishing=%s",
    async (enabled) => {
      const fixture = await createPersonalPublicationFixture();
      if (enabled) {
        await mutateUserGitHubConnection(
          fixture.owner,
          { kind: "publishingPreference", enabled },
          fixture.action.assertCurrent,
        );
      }
      const { requester } = await createGitHubPublicationRequesterFixture({
        profileId: fixture.owner,
        scopes: ["operator.write", "operator.read"],
        sessionKey: SESSION_KEY,
        agentId: "main",
      });
      const input = {
        ...publicationRequest("requester-personal"),
        requester,
        selection: { source: "requester" as const },
        title: "fix: Preserve the selected lane",
        body: "## What\nPreserve the selected lane.\n\n## Testing\nA focused regression passes.",
      };

      let published = await fixture.coordinator.requestForSessionV2(input);
      if (!enabled) {
        expect(published.status).toBe("needs_confirmation");
        expect(commands.some((argv) => argv.includes("push") || argv.includes("POST"))).toBe(false);
        await expect(fixture.coordinator.requestForSessionV2(input)).resolves.toEqual(published);
        const pending = await fixture.coordinator.personalStatusAsync(
          fixture.action,
          fixture.action,
          published.requestId,
          undefined,
        );
        const respond = await callPersonalPublicationRpc(fixture, "sessions.github.confirm", {
          sessionKey: SESSION_KEY,
          requestId: published.requestId,
          requestDigest: pending.confirmation!.requestDigest,
          generation: fixture.generation,
          account: pending.confirmation!.account,
        });
        expect(respond[0]).toBe(true);
        published = respond[1];
      }

      expect(published).toMatchObject({
        status: "published",
        url: "https://github.com/openclaw/openclaw/pull/125200",
        publisher: { source: "personal", accountId: 101, login: "personal-alice" },
      });
      const receipt = readPersonalGitHubPublicationInDatabase(
        openOpenClawStateDatabase().db,
        fixture.owner,
        { requestId: published.requestId },
      );
      expect(receipt).toMatchObject({ status: "published", title: input.title, body: input.body });
      expect(
        readPersonalGitHubPublicationInDatabase(
          openOpenClawStateDatabase().db,
          fixture.otherOwner,
          {
            requestId: published.requestId,
          },
        ),
      ).toBeUndefined();
      const writes = commandCalls.filter(
        ({ argv }) => argv.includes("POST") && argv.includes("repos/openclaw/openclaw/pulls"),
      );
      expect(writes).toHaveLength(1);
      const posted = JSON.parse(writes[0]!.input!);
      expect(posted.title).toBe(input.title);
      expect(posted.body.slice(0, input.body.length)).toBe(input.body);
      const publishCommand = mocks.runCommand.mock.calls.find(
        ([argv]) => argv.includes("POST") && argv.includes("repos/openclaw/openclaw/pulls"),
      );
      expect(publishCommand?.[1]?.env).toMatchObject({
        GH_TOKEN: `synthetic-personal-credential-${fixture.generation}`,
      });
      await expect(fixture.coordinator.requestForSessionV2(input)).resolves.toEqual(published);
      expect(commands.filter((argv) => argv.includes("POST"))).toHaveLength(1);
    },
  );

  it.each(["disconnected", "system", "read-only"] as const)(
    "does not substitute shared credentials for a %s requester",
    async (kind) => {
      const fixture = await createPersonalPublicationFixture();
      const publish = async () => {
        const requester =
          kind === "system"
            ? systemPublicationRequester
            : (
                await createGitHubPublicationRequesterFixture({
                  profileId: kind === "read-only" ? fixture.owner : fixture.otherOwner,
                  scopes:
                    kind === "read-only" ? ["operator.read"] : ["operator.write", "operator.read"],
                  sessionKey: SESSION_KEY,
                  agentId: "main",
                })
              ).requester;
        return fixture.coordinator.requestForSessionV2({
          ...publicationRequest(`requester-${kind}`),
          requester,
          selection: { source: "requester" },
        });
      };
      await expect(publish()).rejects.toThrow(
        kind === "disconnected"
          ? /Connect My GitHub/
          : kind === "system"
            ? /cannot confirm who you are/
            : /not authorized to publish from this conversation/,
      );
      expect(commands.some((argv) => argv.includes("push") || argv.includes("POST"))).toBe(false);
      expect(mocks.prepareIdentity).not.toHaveBeenCalled();
    },
  );
});
