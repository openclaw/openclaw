import { it } from "vitest";
import { validateChatInjectParams } from "../index.js";
import { validation } from "./protocol-validation.test-support.js";

it("validates optional chat.inject session and lifecycle fences", () => {
  const contract = validation(validateChatInjectParams);
  const base = { sessionKey: "agent:main:main", message: "note" };
  contract.accepts(
    base,
    { ...base, sessionId: "session-1" },
    { ...base, expectedLifecycleRevision: "revision-1" },
    { ...base, sessionId: "session-1", expectedLifecycleRevision: "revision-1" },
    { ...base, expectedLifecycleRevision: null },
  );
  contract.rejects(
    { ...base, sessionId: "" },
    { ...base, sessionId: null },
    { ...base, expectedLifecycleRevision: "" },
    { ...base, expectedLifecycleRevision: 1 },
    { ...base, unknown: true },
    {
      ...base,
      expectedTarget: { agentId: "main", storePath: "/tmp/store", sessionId: "session-1" },
    },
  );
});
