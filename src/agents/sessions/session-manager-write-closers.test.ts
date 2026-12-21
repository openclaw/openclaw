import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { assistantText, withSessionState } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { runSessionManagerWrite } from "./session-manager-write-admission.js";
import { SessionManager, sessionManagerDetachPersistence } from "./session-manager.js";

it("keeps the running attempt's context without persisting over the next turn", () =>
  withSessionState("background-attempt", async ({ scope, state }) => {
    const attempt = await SessionManager.openAsync(scope, state.workspaceDir);
    const prompt = { role: "user" as const, content: "Count the stock", timestamp: 1 };
    await runSessionManagerWrite(attempt, async () => {
      expect(attempt[sessionManagerDetachPersistence]()).toBe(false);
      await attempt.appendMessageAsync(prompt);
    });
    expect(attempt[sessionManagerDetachPersistence]()).toBe(true);
    const next = await SessionManager.openAsync(scope, state.workspaceDir);
    const question = { ...prompt, content: "When do we close?", timestamp: 2 };
    await next.appendMessageAsync(question);
    const intermediate = assistantText("Still counting");
    await attempt.appendMessageAsync(intermediate);
    expect(attempt.buildSessionContext().messages).toEqual([prompt, intermediate]);
    const saved = await SessionManager.openAsync(scope, state.workspaceDir);
    expect(saved.buildSessionContext().messages).toEqual([prompt, question]);
  }));

it("drains an actor append holding the write lock before a restore closes its database", () =>
  withSessionState("restore-inflight-append", async ({ scope: target, state }) => {
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(assistantText("seed"));
    const before = await loadTranscriptEvents(target);
    const order: string[] = [];
    let closing: Promise<boolean> | undefined;
    let outcome: "committed" | "refused" | undefined;
    await withSelectedTranscriptReader(
      target,
      async (selected) => {
        const actor = expectDefined(selected, "Expected durable actor");
        const append = actor.appendTranscriptEvent.bind(actor);
        const observed = vi
          .spyOn(actor, "appendTranscriptEvent")
          .mockImplementation((command, authority, observer) =>
            append(
              command,
              {
                ...authority,
                authorize(stage, ...rest) {
                  if (stage === "commit" && !closing) {
                    order.push("restore-drain-started");
                    closing = closeOpenClawAgentDatabaseByPathAsync(target.storePath).finally(() =>
                      order.push("restore-drain-finished"),
                    );
                  }
                  authority.authorize(stage, ...rest);
                },
              },
              observer,
            ),
          );
        try {
          outcome = await manager
            .appendMessageWithTranscriptAnchorAsync(assistantText("in flight"))
            .then(
              () => "committed" as const,
              () => "refused" as const,
            );
          order.push("append-settled");
          await closing;
        } finally {
          observed.mockRestore();
        }
      },
      true,
    );
    expect(order).toEqual(["restore-drain-started", "append-settled", "restore-drain-finished"]);
    const after = await loadTranscriptEvents(target);
    expect(after).toEqual(outcome === "committed" ? [...before, expect.anything()] : before);
    const reopened = await SessionManager.openAsync(target, state.workspaceDir);
    await reopened.appendMessageAsync(assistantText("after restore"));
    expect(await loadTranscriptEvents(target)).toHaveLength(after.length + 1);
  }));
