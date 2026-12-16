import { describe, expect, it } from "vitest";
import { TranscriptAnnouncementState } from "./chat-transcript-announcement.ts";

const reply = (key: string, text: string, attachments: string[] = []) => ({
  reply: { key, text, attachments },
  messages: [],
});
const named = (attachments: string[]) => reply("reply", "", attachments);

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

  it("bounds late attachment cues beside a new model status and records only spoken cues", () => {
    const state = opened();
    state.sync(reply("reply", "Here they are."), true);
    const names = Array.from(
      { length: 12 },
      (_, index) => `Attached file: annual-ledger-${String(index).padStart(2, "0")}-final.pdf`,
    );
    state.sync(
      {
        ...reply("reply", "Here they are.", names),
        attempt: {
          runId: "run",
          model: "replay/spare",
          text: "Waiting for a response: replay/spare",
        },
      },
      true,
    );
    const text = state.current?.text ?? "";
    expect(text).toMatch(/^Waiting for a response: replay\/spare Attached file: annual-ledger-00/u);
    const cues = text.slice("Waiting for a response: replay/spare ".length);
    expect(cues.length).toBeLessThanOrEqual(500);
    const spoken = names.filter((name) => cues.includes(name));
    expect(spoken.length).toBeLessThan(names.length);
    state.sync(reply("reply", "Here they are.", names.slice(spoken.length)), true);
    expect(state.current?.text).toBe(names.slice(spoken.length).join(" "));
  });
});
