import { describe, expect, it } from "vitest";
import { TranscriptAnnouncementState } from "./chat-transcript-announcement.ts";

const reply = (key: string, text: string, attachments: string[] = []) => ({
  reply: { key, text, attachments, spokenAttachments: attachments },
  messages: [],
});
const named = (attachments: string[]) => reply("reply", attachments.join(" "), attachments);

// Starts with an earlier reply already on screen, as when chat opens on a session.
function opened() {
  const state = new TranscriptAnnouncementState();
  state.sync(reply("earlier", "Earlier answer."), true);
  return state;
}

describe("TranscriptAnnouncementState", () => {
  it("keeps restored history quiet", () => {
    const state = new TranscriptAnnouncementState();
    state.sync(named(["Attached file: report.pdf"]), false);
    state.sync(named(["Attached file: report.pdf"]), true);
    expect(state.current).toBeNull();
  });

  it("speaks a stream's first prose after a media-only snapshot", () => {
    const state = opened();
    state.sync(reply("stream", ""), true);
    expect(state.current).toBeNull();
    state.sync(reply("stream", "Your report is ready."), true);
    expect(state.current?.text).toBe("Your report is ready.");
  });

  it("does not reread an earlier reply while a media-only stream holds", () => {
    const state = opened();
    state.sync(reply("stream", ""), true);
    state.sync(reply("earlier", "Earlier answer."), true);
    expect(state.current).toBeNull();
  });

  it("does not let a quiet refresh consume a media-only stream", () => {
    const state = opened();
    state.sync(reply("stream", ""), false);
    state.sync(reply("stream", "Your report is ready."), true);
    expect(state.current?.text).toBe("Your report is ready.");
  });

  it("names an attachment that arrived during a quiet refresh of the same reply", () => {
    const state = opened();
    state.sync(named(["Attached file: report.pdf"]), true);
    expect(state.current?.text).toBe("Attached file: report.pdf");
    state.sync(named(["Attached file: report.pdf", "Attached file: summary.pdf"]), false);
    state.sync(named(["Attached file: report.pdf", "Attached file: summary.pdf"]), true);
    expect(state.current?.text).toBe("Attached file: summary.pdf");
  });

  it("keeps prose-only changes to a spoken reply quiet", () => {
    const state = opened();
    state.sync(reply("reply", "Your report"), true);
    state.sync(reply("reply", "Your report is ready."), true);
    expect(state.current?.text).toBe("Your report");
  });
});
