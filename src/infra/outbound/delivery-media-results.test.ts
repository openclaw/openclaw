import { expect, it } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { resolveMediaReceipt } from "./delivery-media-results.js";
import { captureDeliveryPlacementEvidence } from "./delivery-placement-evidence.js";

it.each(["group", "singleton", "missing room", "compound progress"])(
  "separates each file and caption page (%s)",
  (mode) => {
    const singleton = mode === "singleton";
    const photo = {
      channel: "matrix",
      messageId: "photo",
      ...(mode === "missing room" ? {} : { roomId: "A" }),
    };
    const results = [photo, { messageId: "page1", roomId: "B" }, { messageId: "page2" }];
    const receipt = createMessageReceiptFromOutboundResults({ results, kind: "text" });
    receipt.parts[0]!.kind = "media";
    const placement = captureDeliveryPlacementEvidence({ ...photo, receipt });
    const plan = resolveMediaReceipt({
      channel: photo.channel,
      receipt,
      progress: mode === "compound progress" ? [{ ...photo, receipt }] : [photo],
      placement,
      priorMedia: singleton ? [placement] : undefined,
      mediaProgress: { accepted: 1, attempted: singleton ? 1 : 2 },
      fileCount: singleton ? 1 : 2,
    });
    expect(plan).toMatchObject({
      media: [mode === "missing room" ? "rejected" : { targets: ["A"] }],
      captionPages: [{ targets: ["B"] }, "unknown"],
    });
  },
);
