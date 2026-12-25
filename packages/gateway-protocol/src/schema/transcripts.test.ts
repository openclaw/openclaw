import { describe, it } from "vitest";
import {
  validateTranscriptsGetParams,
  validateTranscriptsListParams,
} from "../validator-registry.js";
import { accepts, rejects, acceptsParams, rejectsParams } from "./schema.test-support.js";
import { TranscriptsListResultSchema } from "./transcripts.js";

describe("meeting transcript contracts", () => {
  it("validates additive read inputs and rejects unrelated keys", () => {
    acceptsParams(validateTranscriptsListParams, {});
    acceptsParams(validateTranscriptsListParams, { limit: 200, providerId: "voice" });
    acceptsParams(validateTranscriptsGetParams, {
      selector: "date/meeting",
      includeUtterances: true,
    });
    rejectsParams(validateTranscriptsGetParams, { selector: "" });
    rejectsParams(validateTranscriptsGetParams, { selector: "meeting", sessionId: "meeting" });
  });
  it("closes the locator boundary and bounds overview previews", () => {
    const session = {
      selector: "date/meeting",
      sessionId: "meeting",
      providerId: "voice",
      source: { providerId: "voice" },
      startedAt: "2026-08-02T00:00:00Z",
      active: false,
      activeSubscription: false,
      agentId: null,
      updatedAt: "2026-08-02T00:00:00Z",
      lastUtteranceAt: null,
      utteranceCount: 0,
      participants: [],
      hasSummary: false,
    };
    accepts(TranscriptsListResultSchema, { sessions: [session], nextCursor: null });
    rejects(TranscriptsListResultSchema, {
      nextCursor: null,
      sessions: [{ ...session, source: { ...session.source, private: "hidden" } }],
    });
    rejects(TranscriptsListResultSchema, {
      nextCursor: null,
      sessions: [{ ...session, overview: "x".repeat(281) }],
    });
  });
});
