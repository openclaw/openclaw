import { describe, expect, it } from "vitest";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import {
  projectAgentEndInputAuthors,
  projectAgentHarnessEndInputAuthors,
} from "./agent-end-input-authors.js";
import { createUserTranscriptContextRegistry } from "./attempt-user-transcript-context-registry.js";

function runtime(key = "accepted-1") {
  return {
    role: "user",
    content: "same prompt",
    timestamp: 1,
    idempotencyKey: key,
  } as PersistedUserTurnMessage;
}
function accepted(key = "accepted-1", id = "profile-alice") {
  return {
    ...runtime(key),
    provenance: { kind: "external_user" },
    __openclaw: {
      senderId: id,
      senderIdentity: { type: "profile", id },
      transport: { clients: [{ id: "openclaw-android", mode: "ui" }] },
    },
  } as PersistedUserTurnMessage;
}

describe("trusted accepted-input authors", () => {
  it("preserves separate accepted authors across queued runtime messages by exact reference", () => {
    const first = runtime("first");
    const second = runtime("second");
    const result = projectAgentEndInputAuthors(
      [first, second],
      [
        { runtimeMessage: first, transcriptMessage: accepted("first", "profile-alice") },
        { runtimeMessage: second, transcriptMessage: accepted("second", "profile-bob") },
      ],
    );
    expect(result.inputs).toHaveLength(2);
    expect(result.inputs[0]).toEqual({
      message: first,
      author: { type: "profile", id: "profile-alice" },
    });
    expect(result.inputs[1]).toEqual({
      message: second,
      author: { type: "profile", id: "profile-bob" },
    });
    expect(result.inputs[0]?.message).toBe(first);
    expect(result.inputs[1]?.message).toBe(second);
  });

  it("rebinds a replay only from its recorder-owned committed row", () => {
    const message = runtime();
    const result = projectAgentHarnessEndInputAuthors([message], {
      getPersistedMessage: () => accepted(),
    });
    expect(result.inputs).toEqual([{ message, author: { type: "profile", id: "profile-alice" } }]);
    expect(result.inputs[0]?.message).toBe(message);
    expect(projectAgentHarnessEndInputAuthors([accepted()], undefined).inputs).toEqual([]);
  });

  it("keeps the upstream recorder when rebinding a settled runtime snapshot", () => {
    const initial = runtime();
    const settled = runtime();
    const row = accepted();
    const recorder = { getPersistedMessage: () => row } as UserTurnTranscriptRecorder;
    const registry = createUserTranscriptContextRegistry();
    registry.record(initial, row, recorder);
    const contexts = registry.list(undefined, undefined, undefined, [settled]);
    expect(contexts.find((context) => context.runtimeMessage === settled)?.recorder).toBe(recorder);
  });

  it("leaves identical display names without verified profiles unattributed", () => {
    const first = runtime("first");
    const second = runtime("second");
    const rows = [accepted("first"), accepted("second")];
    for (const row of rows) {
      Reflect.set(row, "__openclaw", {
        senderId: "openclaw-android",
        senderName: "Alex",
        transport: { clients: [{ id: "openclaw-android", mode: "ui" }] },
      });
    }
    expect(
      projectAgentEndInputAuthors(
        [first, second],
        [
          { runtimeMessage: first, transcriptMessage: rows[0]! },
          { runtimeMessage: second, transcriptMessage: rows[1]! },
        ],
      ).inputs.map((input) => input.author),
    ).toEqual([null, null]);
  });

  it("does not infer an author from text or forged runtime metadata", () => {
    const message = accepted("wrong-key", "profile-mallory");
    expect(
      projectAgentHarnessEndInputAuthors([message], { getPersistedMessage: () => accepted() })
        .inputs,
    ).toEqual([]);
  });

  it("refuses duplicate runtime admissions and conflicting durable authors", () => {
    const message = runtime();
    expect(
      projectAgentHarnessEndInputAuthors([message, runtime()], {
        getPersistedMessage: () => accepted(),
      }).inputs,
    ).toEqual([]);
    const registry = createUserTranscriptContextRegistry();
    registry.record(message, accepted());
    registry.record(runtime(), accepted("accepted-1", "profile-bob"));
    expect(
      projectAgentEndInputAuthors(
        [message],
        registry.list(undefined, undefined, undefined, [message]),
      ).inputs,
    ).toEqual([]);
  });

  it("uses null for an unverified native author, never an ambient/default peer", () => {
    const message = runtime();
    const row = accepted();
    row["__openclaw"]!.senderId = "openclaw-android";
    expect(
      projectAgentEndInputAuthors([message], [{ runtimeMessage: message, transcriptMessage: row }])
        .inputs,
    ).toEqual([{ message, author: null }]);
  });

  it.each(["hidden", "inter_session", "not-in-snapshot"])(
    "excludes nonadmitted input: %s",
    (kind) => {
      const message = runtime();
      const row = accepted();
      if (kind === "hidden") {
        Reflect.set(row, "display", false);
      }
      if (kind === "inter_session") {
        Reflect.set(row, "provenance", { kind });
      }
      expect(
        projectAgentEndInputAuthors(kind === "not-in-snapshot" ? [] : [message], [
          { runtimeMessage: message, transcriptMessage: row },
        ]).inputs,
      ).toEqual([]);
    },
  );
});
