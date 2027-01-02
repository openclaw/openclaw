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

  it("carries projectMoveMedia preferring inputAttachmentMedia over media", () => {
    const fallback = [{ staged: true, path: "a.txt", url: "media://inbound/a" }];
    const hydrated = [{ staged: true, path: "b.txt", url: "media://inbound/b" }];
    expect(
      captureHarnessToolConstructionFacts({ media: fallback, inputAttachmentMedia: hydrated })
        .projectMoveMedia,
    ).toEqual(hydrated);
    expect(captureHarnessToolConstructionFacts({ media: fallback }).projectMoveMedia).toEqual(
      fallback,
    );
  });
});
