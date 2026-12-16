import { describe, expect, it } from "vitest";
import { TranscriptAnnouncementState } from "./chat-transcript-announcement.ts";

const reply = (attachments: string[]) => ({
  reply: { key: "reply", text: attachments.join(" "), attachments, spokenAttachments: attachments },
  messages: [],
});

describe("TranscriptAnnouncementState", () => {
  it("names an attachment that arrived during a quiet refresh of the same reply", () => {
    const state = new TranscriptAnnouncementState();
    state.sync({ reply: { key: "earlier", text: "Earlier answer." }, messages: [] }, true);
    state.sync(reply(["Attached file: report.pdf"]), true);
    expect(state.current?.text).toBe("Attached file: report.pdf");
    state.sync(reply(["Attached file: report.pdf", "Attached file: summary.pdf"]), false);
    state.sync(reply(["Attached file: report.pdf", "Attached file: summary.pdf"]), true);
    expect(state.current?.text).toBe("Attached file: summary.pdf");
  });

  it("keeps restored history quiet", () => {
    const state = new TranscriptAnnouncementState();
    state.sync(reply(["Attached file: report.pdf"]), false);
    state.sync(reply(["Attached file: report.pdf"]), true);
    expect(state.current).toBeNull();
  });
});
