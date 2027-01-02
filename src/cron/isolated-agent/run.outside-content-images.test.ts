import { beforeEach, describe, expect, it } from "vitest";
import { detectImageReferences } from "../../agents/embedded-agent-runner/run/images.js";
import { mockCall } from "../../test-utils/mock-call-assertions.js";
import { cronEventPayload } from "../event-source.js";
import { makeIsolatedAgentJobFixture, makeIsolatedAgentParamsFixture } from "./job-fixtures.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./run.suite-helpers.js";
import * as h from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await h.loadRunCronIsolatedAgentTurn();
const image = "/tmp/openclaw-outside-content/secret.png";
const authorImage = "/tmp/openclaw-outside-content/author.png";

function scannedImagePaths(): string[] {
  const params = mockCall(h.runEmbeddedAgentMock)[0] as {
    prompt?: unknown;
    imageScanPrompt?: unknown;
  };
  const text = typeof params.imageScanPrompt === "string" ? params.imageScanPrompt : params.prompt;
  return detectImageReferences(typeof text === "string" ? text : "").map((ref) => ref.resolved);
}

async function runEventJob() {
  const message = `Summarize the event next to ${authorImage}`;
  const job = makeIsolatedAgentJobFixture({
    schedule: { kind: "event", source: "outside-content-images" },
    payload: { kind: "agentTurn", message },
  });
  await runCronIsolatedAgentTurn(
    makeIsolatedAgentParamsFixture({
      job: {
        ...(job as object),
        payload: cronEventPayload(job, {
          jobId: "test-job",
          sourceIdentity: "outside-content-images",
          eventId: "event-1",
          receivedAtMs: 1,
          payload: { attachment: image },
        }),
      },
      authorMessage: message,
      trigger: "event",
      sessionKey: "cron:outside-content-images",
    }),
  );
}

describe("runCronIsolatedAgentTurn local image paths in outside content", () => {
  setupRunCronIsolatedAgentTurnSuite();
  beforeEach(() => {
    h.mockRunCronFallbackPassthrough();
    h.resolveCronDeliveryPlanMock.mockReturnValue({ requested: false, mode: "none" });
  });

  it("scans a path the job author wrote", async () => {
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        job: makeIsolatedAgentJobFixture({
          payload: { kind: "agentTurn", message: `Describe ${image}` },
        }),
        sessionKey: "cron:outside-content-images",
      }),
    );
    expect(scannedImagePaths()).toEqual([image]);
  });

  it("does not scan a path named in a webhook message", async () => {
    await runCronIsolatedAgentTurn(
      makeIsolatedAgentParamsFixture({
        job: makeIsolatedAgentJobFixture({
          payload: {
            kind: "agentTurn",
            message: `Describe ${image}`,
            externalContentSource: "webhook",
          },
        }),
        sessionKey: "hook:webhook:outside-content-images",
      }),
    );
    expect(scannedImagePaths()).toEqual([]);
  });

  it("scans the author's path in an event-triggered job", async () => {
    await runEventJob();
    expect(scannedImagePaths()).toContain(authorImage);
  });

  it("does not scan a path named in an event payload", async () => {
    await runEventJob();
    expect(scannedImagePaths()).not.toContain(image);
  });

  it("replays the full event prompt on a CLI backend while scanning only the author's text", async () => {
    h.isCliProviderMock.mockReturnValue(true);
    h.runCliAgentMock.mockResolvedValue({
      payloads: [{ text: "done" }],
      meta: { agentMeta: { usage: { input: 1, output: 1 } } },
    });
    await runEventJob();
    const params = mockCall(h.runCliAgentMock)[0] as {
      prompt?: string;
      imagePrompt?: string;
      imageScanPrompt?: string;
    };
    const replayed = params.imagePrompt ?? params.prompt ?? "";
    expect(replayed).toContain(image);
    expect(replayed).toContain(authorImage);
    expect(
      detectImageReferences(params.imageScanPrompt ?? replayed).map((ref) => ref.resolved),
    ).toEqual([authorImage]);
  });
});
