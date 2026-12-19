import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createFixture = useBrowserFollowupFixture();

it("refuses a projected user anchor on a sibling branch even when its parent remains active", async () => {
  await using fixture = await createFixture({ active: false, preserveContent: true });
  const { scope } = fixture;
  const seed = fixture.activeTranscript.at(-1);
  assert(isRecord(seed) && typeof seed.id === "string");
  for (const eventId of ["input", "sibling"]) {
    await appendTranscriptMessage(scope, {
      eventId,
      parentId: seed.id,
      message: { role: "user", content: "Which train?" },
    });
  }
  await waitForSessionTranscriptIndexReconcile(toDatabaseOptions(resolveSqliteScope(scope)));
  const active = async (id: string) =>
    (await readSessionTranscriptAnchorsAsync(scope, { entryIds: [], activePathEntryId: id }))
      .onActivePath;
  expect(await active(seed.id)).toBe(true);
  expect(await active("sibling")).toBe(true);
  expect(await active("input")).toBe(false);
  const before = fixture.readTranscript();
  const result = await fixture.send(undefined, undefined, {
    ...fixture.params,
    queueMode: "interrupt",
    expectedLeafEntryId: "input",
  });
  expect(result.mock.calls[0]?.[2]?.details).toMatchObject({ reason: "active-leaf-changed" });
  expect(fixture.readTranscript()).toEqual(before);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});
