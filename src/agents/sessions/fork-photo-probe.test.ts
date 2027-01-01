import { expect, it } from "vitest";
import { IMAGE_OMISSION_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/image-omission.js";
import { makeUserMessage as userMessage } from "../../../test/helpers/user-message.js";
import { importSqliteSessionRows } from "../../config/sessions/session-accessor.sqlite-import.test-support.js";
import { waitForSessionTranscriptProjection } from "../../config/sessions/session-transcript-reconcile.js";
import { projectCopiedForkMessages } from "../embedded-agent-runner/run/fork-working-context.js";
import { sessionManagerOpenTranscriptCohort } from "./session-manager-core.js";
import {
  sessionManagerInheritedMessages,
  sessionManagerReadInitialContext,
} from "./session-manager-current-turn.js";
import { assistantText, withTranscriptState } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { CURRENT_SESSION_VERSION, SessionManager } from "./session-manager.js";

it.each([
  ["normal", 200],
  ["over the history limit", 20],
] as const)(
  "recognises an inherited message with an omitted photo on a %s load",
  (name, maxEvents) =>
    withTranscriptState("fork-photo", async ({ scope: target }) => {
      const timestamp = "2026-08-30T00:00:00.000Z";
      const row = (index: number, value: object) => ({
        type: "message",
        id: `r${index}`,
        parentId: index ? `r${index - 1}` : null,
        timestamp,
        message: value,
      });
      await importSqliteSessionRows({
        ...target,
        entry: { sessionId: target.sessionId, updatedAt: 1 },
        readTranscriptEvents: (append) =>
          [
            {
              type: "session",
              version: CURRENT_SESSION_VERSION,
              id: target.sessionId,
              parentSession: "parent",
              inheritedThrough: ["r29"],
            },
            row(0, {
              role: "user",
              content: [
                { type: "text", text: "photo" },
                { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
              ],
              timestamp: 1,
            }),
            ...Array.from({ length: 29 }, (_, index) =>
              row(
                index + 1,
                index % 2 ? userMessage(`old ${index + 1}`, 1) : assistantText(`old ${index + 1}`),
              ),
            ),
            {
              type: "custom",
              id: "omission",
              parentId: "r29",
              timestamp,
              customType: IMAGE_OMISSION_CUSTOM_TYPE,
              data: { omissions: [{ id: "r0", savedBytes: 8 }] },
            },
            { ...row(30, userMessage("own", 1)), parentId: "omission" },
          ].forEach(append),
      });
      await waitForSessionTranscriptProjection(target);
      await withSelectedTranscriptReader(
        target,
        async () => {
          const limits = { maxBytes: 1_000_000, maxEvents };
          const manager = await SessionManager[sessionManagerOpenTranscriptCohort](
            target,
            limits,
            { sessionKey: target.sessionKey, entryIds: [] },
            () => {},
          );
          const historyGuard = name !== "normal";
          expect(manager.getHistoryGuardPressure(limits).shouldCompact).toBe(historyGuard);
          const { messages } = await manager[sessionManagerReadInitialContext]({ historyGuard });
          expect(JSON.stringify(messages[0])).toContain("image omitted");
          const inherited = manager[sessionManagerInheritedMessages]?.();
          expect(inherited).toBeDefined();
          const recognised = projectCopiedForkMessages(messages, inherited!).map(
            (message) => Object.getOwnPropertySymbols(message).length > 0,
          );
          expect(recognised).toEqual(messages.map((_, index) => index < messages.length - 1));
        },
        true,
      );
    }),
);
