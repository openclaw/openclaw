import { describe, expect, it } from "vitest";
import {
  buildHarnessHostRequester,
  captureHarnessToolConstructionFacts,
} from "./host-requester.js";

describe("buildHarnessHostRequester", () => {
  it("carries the verified requester device beside the sender facts", () => {
    expect(
      buildHarnessHostRequester({
        messageChannel: "webchat",
        senderId: "openclaw-ios",
        senderIsOwner: false,
        approvalReviewerDeviceId: "device-1",
      }),
    ).toEqual({
      channel: "webchat",
      senderId: "openclaw-ios",
      senderIsOwner: false,
      deviceId: "device-1",
    });
    expect(buildHarnessHostRequester({ senderId: "openclaw-ios" })).toEqual({
      senderId: "openclaw-ios",
    });
  });

  it("captures admitted run trigger and scheduled-run flags for plugin tool construction", () => {
    expect(
      captureHarnessToolConstructionFacts({
        trigger: "event",
        bootstrapContextRunKind: "cron",
      }),
    ).toMatchObject({
      runTrigger: "event",
      scheduledRun: true,
    });
    expect(
      captureHarnessToolConstructionFacts({
        trigger: "user",
        bootstrapContextRunKind: "default",
      }),
    ).toMatchObject({
      runTrigger: "user",
      scheduledRun: undefined,
    });
  });
});
