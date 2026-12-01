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
import { readPersonalGitHubPublicationInDatabase } from "./github-personal-publication-store.worker.js";
import { createPersonalPublicationFixture } from "./github-personal-publication.test-support.js";
import { createGitHubPublicationRequesterFixture } from "./github-publication-requester.test-support.js";

const mocks = githubPublicationTestMocks();

describe("publication as the requesting person", () => {
  installGitHubPublicationTestHarness({ creatorEmail: "bob@example.test" });
  afterEach(() => vi.unstubAllGlobals());

  it("publishes the agent's title and body as the requester, not the session creator", async () => {
    const fixture = await createPersonalPublicationFixture();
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

    const published = await fixture.coordinator.requestForSessionV2(input);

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
      readPersonalGitHubPublicationInDatabase(openOpenClawStateDatabase().db, fixture.otherOwner, {
        requestId: published.requestId,
      }),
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
  });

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
