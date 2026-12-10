import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Warm reconnect transcript" });

suite.define(() => {
  it.each([false, true])(
    "adopts missed rows without a full transcript read (pipeline=%s)",
    async (pipeline) => {
      await suite.withPage({ locale: "en-US" }, async ({ page }) => {
        const sessionKey = "agent:main:main";
        const sessionId = `session:${sessionKey}`;
        const sessionInfo = { key: sessionKey, sessionId, kind: "direct", updatedAt: 1 };
        const message = (seq: number, text: string) => ({
          role: "assistant",
          content: text,
          __openclaw: { id: `entry-${seq}`, seq },
        });
        const cached = message(1, "Retained across the socket replacement.");
        const added = message(2, "Missed while the socket was down.");
        const full = { messages: [cached], sessionId, sessionInfo, deltaCursor: "before-blip" };
        const gateway = await installMockGateway(page, {
          connectCapabilities: pipeline ? ["chat-cursor-subscribe-pipeline-v1"] : [],
          methodResponses: { "chat.startup": full, "chat.history": full },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page
          .locator(".chat-thread .chat-text")
          .getByText(cached.content, { exact: true })
          .waitFor();
        const methods = [
          "connect",
          "sessions.messages.subscribe",
          "chat.startup",
          "chat.history",
        ] as const;
        const before = await Promise.all(methods.map((method) => gateway.getRequests(method)));
        const delta = {
          kind: "delta",
          sessionInfo,
          deltaCursor: "after-blip",
          messages: [{ message: added, messageId: "entry-2", messageSeq: 2 }],
        };
        for (const method of methods) {
          await gateway.setMethodDelay(method, 2400);
        }
        for (const method of ["chat.startup", "chat.history"]) {
          await gateway.setMethodResponse(method, {
            cases: [
              { match: { cursor: "before-blip" }, response: delta },
              { response: { ...full, messages: [cached, added], deltaCursor: "after-blip" } },
            ],
          });
        }
        const started = Date.now();
        await gateway.closeLatest(1001, "simulated warm reconnect");
        await page
          .locator(".chat-thread .chat-text")
          .getByText(added.content, { exact: true })
          .first()
          .waitFor({ timeout: 20_000 });
        const calls = await Promise.all(
          methods.map(async (method, i) =>
            (await gateway.getRequests(method)).slice(before[i]!.length),
          ),
        );
        const elapsedMs = Date.now() - started;
        console.log("warm reconnect", {
          pipeline,
          elapsedMs,
          counts: calls.map((entries) => entries.length),
        });
        expect(calls[0]).toHaveLength(1);
        expect(
          calls[1]?.filter(
            (entry) => (entry.params as { initialHistory?: unknown }).initialHistory,
          ),
        ).toMatchObject([{ params: { initialHistory: { cursor: "before-blip" } } }]);
        expect(calls[2]).toHaveLength(0);
        expect(calls[3]).toHaveLength(0);
        expect(
          await page
            .locator(".chat-thread .chat-text")
            .getByText(cached.content, { exact: true })
            .count(),
        ).toBe(1);
      });
    },
    40_000,
  );
});
