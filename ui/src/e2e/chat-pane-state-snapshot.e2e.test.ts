import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Cached session state presentation" });

type SessionStatePaint = {
  archived: boolean;
  readOnly: boolean;
  parent: string | null;
  height: number;
};

suite.define(() => {
  it.each(["archived", "read-only", "active", "deleted-parent"] as const)(
    "restores %s session presentation before reconnect and accepts changed live state",
    async (mode) => {
      await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
        const archived = mode === "archived" || mode === "deleted-parent";
        const parent = createControlUiSessionRow(
          "agent:main:chat:parent",
          "Previous conversation",
          1,
        );
        const session = createControlUiSessionRow(
          "agent:main:chat:archived",
          "Archived conversation",
          2,
          {
            archived,
            visibility: mode === "read-only" ? "read-only" : "shared",
            sharingRole: mode === "read-only" ? "viewer" : "owner",
            parentSessionKey: parent.key,
          },
        );
        const text = "Synthetic archived conversation content.";
        const gateway = await installMockGateway(page, {
          sessionKey: session.key,
          sessions: [parent, session],
          historyMessages: [{ role: "assistant", content: text }],
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          deferredMethods: ["connect"],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, session.key));
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        const pane = page.locator(".chat-pane-cache__pane--active");
        const unarchive = pane.getByRole("button", { name: "Unarchive", exact: true });
        const breadcrumb = pane.locator(".chat-pane__parent-session");
        const appearance = () =>
          unarchive.evaluate((button) => {
            const style = getComputedStyle(button);
            return {
              opacity: style.opacity,
              cursor: style.cursor,
              height: button.getBoundingClientRect().height,
            };
          });
        await page.getByText(text, { exact: true }).waitFor();
        await expect.poll(() => breadcrumb.textContent()).toBe(parent.displayName);
        if (archived) {
          await unarchive.waitFor();
        } else if (mode === "read-only") {
          await pane
            .getByText("Only the session owner and members can act in this session.", {
              exact: true,
            })
            .waitFor();
        } else {
          await expect.poll(() => pane.locator("textarea").isEnabled()).toBe(true);
        }
        const liveAppearance = archived ? await appearance() : undefined;
        const flushSnapshot = () =>
          page.evaluate(async () => {
            await Reflect.get(
              document.querySelector(".chat-pane-cache__pane--active")!,
              "sessionSnapshotStore",
            ).flush();
          });
        await flushSnapshot();
        if (mode === "deleted-parent") {
          await gateway.setSessionsListResponse({ sessions: [session] });
          await gateway.emitGatewayEvent("sessions.changed", {
            sessionKey: parent.key,
            agentId: "main",
            sessionId: parent.sessionId,
            reason: "delete",
          });
          await expect.poll(() => breadcrumb.count()).toBe(0);
          await flushSnapshot();
        }
        await page.addInitScript(() => {
          const frames: SessionStatePaint[] = [];
          let active = true;
          const sample = () => {
            if (!active) {
              return;
            }
            const cachedPane = document.querySelector(".chat-pane-cache__pane--active");
            const composer = cachedPane?.querySelector(".agent-chat__composer-shell");
            if (composer?.checkVisibility()) {
              frames.push({
                archived: Boolean(
                  cachedPane?.querySelector(".agent-chat__disabled-banner--replacement"),
                ),
                readOnly:
                  cachedPane?.textContent?.includes(
                    "Only the session owner and members can act in this session.",
                  ) === true,
                parent:
                  cachedPane?.querySelector(".chat-pane__parent-session")?.textContent ?? null,
                height: composer.getBoundingClientRect().height,
              });
            }
            requestAnimationFrame(sample);
          };
          Reflect.set(window, "cachedSessionStatePaints", () => {
            active = false;
            return frames;
          });
          requestAnimationFrame(sample);
        });
        await page.reload();
        await gateway.waitForRequest("connect");
        await page.getByText(text, { exact: true }).waitFor();
        const paints = await page.evaluate(async () => {
          await new Promise(requestAnimationFrame);
          return Reflect.get(window, "cachedSessionStatePaints")() as SessionStatePaint[];
        });
        expect(paints.length).toBeGreaterThan(0);
        expect(paints.every((paint) => paint.archived === archived)).toBe(true);
        expect(paints.every((paint) => paint.readOnly === (mode === "read-only"))).toBe(true);
        expect(
          paints.every((paint) =>
            mode === "deleted-parent" ? paint.parent === null : paint.parent === parent.displayName,
          ),
        ).toBe(true);
        expect(new Set(paints.map((paint) => paint.height)).size).toBe(1);
        expect(await unarchive.count()).toBe(archived ? 1 : 0);
        if (mode === "read-only") {
          expect(await pane.locator("textarea").isDisabled()).toBe(true);
          expect(
            await pane
              .getByText("Only the session owner and members can act in this session.", {
                exact: true,
              })
              .count(),
          ).toBe(1);
        }
        if (mode === "deleted-parent") {
          expect(await breadcrumb.count()).toBe(0);
          await gateway.resolveDeferred("connect");
          return;
        }
        expect(await breadcrumb.textContent()).toBe(parent.displayName);
        if (archived) {
          expect(await appearance()).toEqual(liveAppearance);
          expect(await unarchive.getAttribute("aria-disabled")).toBe("true");
          await page.screenshot({ path: `${suite.artifactDir}/archived-cached.png` });
          await unarchive.click({ force: true });
          await unarchive.press("Enter");
        }
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
        const live = {
          ...session,
          archived: mode === "active",
          visibility: "shared" as const,
          sharingRole: "owner" as const,
          updatedAt: 3,
          parentSessionKey: undefined,
        };
        await gateway.setSessionsListResponse({ sessions: [live] });
        await gateway.setMethodResponse("sessions.describe", { session: live });
        await gateway.resolveDeferred("connect");
        await expect.poll(() => unarchive.count()).toBe(mode === "active" ? 1 : 0);
        await expect.poll(() => breadcrumb.count()).toBe(0);
        if (mode !== "active") {
          await expect.poll(() => pane.locator("textarea").isEnabled()).toBe(true);
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );
  it("keeps opaque Matrix replies and compaction in their own restored conversation", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const first = createControlUiSessionRow("agent:main:main:thread:$Ab", "First thread", 3);
      const second = createControlUiSessionRow("agent:main:main:thread:$ab", "Second thread", 2);
      const other = createControlUiSessionRow("agent:main:other", "Other conversation", 1);
      const message = (text: string, id: string, seq = 1) => ({
        role: "assistant",
        content: [{ type: "text", text }],
        __openclaw: { id, seq },
      });
      const gateway = await installMockGateway(page, {
        sessionKey: first.key,
        sessions: [first, second, other],
        sessionTranscripts: {
          [first.key]: { messages: [message("Original first-thread reply", "first")] },
          [second.key]: { messages: [message("Original second-thread reply", "second")] },
          [other.key]: { messages: [message("Other conversation reply", "other")] },
        },
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        deferredMethods: ["connect"],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const compactionStatus = pane.locator(".chat-compaction-activity").getByRole("status");
      const expectReply = async (text: string) => {
        const reply = pane.locator(".chat-group.assistant .chat-text").filter({ hasText: text });
        await reply.waitFor();
        await browserExpect(reply).toHaveText(text);
      };
      await expectReply("Original first-thread reply");
      await navigateToControlUiSession(page, second.key);
      await expectReply("Original second-thread reply");
      await page.screenshot({
        path: join(suite.artifactDir, "matrix-second-thread.png"),
        fullPage: true,
      });
      await navigateToControlUiSession(page, other.key);
      await expectReply("Other conversation reply");
      const secondFinal = message("New second-thread reply", "second-final", 2);
      const otherFinal = message("Other conversation event barrier", "other-final", 2);
      for (const method of ["chat.startup", "chat.history"]) {
        await gateway.setMethodResponse(method, {
          cases: [
            {
              match: { sessionKey: second.key },
              response: {
                sessionId: second.sessionId,
                sessionInfo: second,
                thinkingLevel: null,
                messages: [message("Original second-thread reply", "second"), secondFinal],
              },
            },
            {
              match: { sessionKey: other.key },
              response: {
                sessionId: other.sessionId,
                sessionInfo: other,
                thinkingLevel: null,
                messages: [message("Other conversation reply", "other"), otherFinal],
              },
            },
          ],
        });
      }
      await gateway.emitGatewayEvent("chat", {
        sessionKey: second.key,
        runId: "second-final",
        state: "final",
        message: secondFinal,
      });
      await gateway.emitGatewayEvent("chat", {
        sessionKey: other.key,
        runId: "other-final",
        state: "final",
        message: otherFinal,
      });
      await expectReply("Other conversation event barrier");
      await pane.evaluate(async (element) => {
        await Reflect.get(element, "sessionSnapshotStore").flush();
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, first.key));
      await gateway.waitForRequest("connect");
      try {
        expect(await gateway.getRequests("connect")).toHaveLength(1);
        await expectReply("Original first-thread reply");
        expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
        expect(await getInitialHistoryRequests(gateway)).toHaveLength(0);
        await page.screenshot({
          path: join(suite.artifactDir, "matrix-cached-first-thread.png"),
          fullPage: true,
        });
      } finally {
        await gateway.resolveDeferred("connect");
      }
      await expect
        .poll(async () => (await getInitialHistoryRequests(gateway, first.key)).length)
        .toBeGreaterThan(0);
      await navigateToControlUiSession(page, second.key);
      await expectReply("New second-thread reply");
      const operation = {
        sessionKey: second.key,
        agentId: "main",
        operationId: "second-compaction",
        operation: "compact",
        ts: Date.now(),
      };
      await gateway.emitGatewayEvent("session.operation", { ...operation, phase: "start" });
      await compactionStatus.filter({ hasText: /^Compacting$/ }).waitFor();
      await navigateToControlUiSession(page, other.key);
      await expectReply("Other conversation reply");
      expect(await compactionStatus.filter({ hasText: /^Compacting$/ }).count()).toBe(0);
      expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      await gateway.emitGatewayEvent("session.operation", {
        ...operation,
        phase: "end",
        completed: true,
      });
      await navigateToControlUiSession(page, second.key);
      await compactionStatus.filter({ hasText: /^Compacted context$/ }).waitFor();
      await navigateToControlUiSession(page, first.key);
      await expectReply("Original first-thread reply");
      expect(await pane.getByText("New second-thread reply", { exact: true }).count()).toBe(0);
      expect(await compactionStatus.filter({ hasText: /^Compacted context$/ }).count()).toBe(0);
      const requests = (await getInitialHistoryRequests(gateway)).map(({ params }) => params.key);
      expect(requests).toContain(first.key);
      expect(requests).toContain(second.key);
      const build = await page.evaluate(async () => {
        const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
        if (!script) {
          throw new Error("Built UI entry is missing");
        }
        const bytes = await (await fetch(script.src)).arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return {
          buildId: document.documentElement.getAttribute("data-openclaw-control-ui-build-id"),
          sourceCommit: Reflect.get(globalThis, "OPENCLAW_CONTROL_UI_BUILD_INFO")?.commit,
          dirty: Reflect.get(globalThis, "OPENCLAW_CONTROL_UI_BUILD_INFO")?.dirty,
          entry: new URL(script.src).pathname,
          sha256: Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
        };
      });
      expect(build.buildId).toBeTruthy();
      await writeFile(
        join(suite.artifactDir, "matrix-live-identity.json"),
        JSON.stringify(
          {
            build,
            browser: page.context().browser()?.version(),
            requests,
            first: first.key,
            second: second.key,
            restoredBeforeReconnect: true,
            foregroundEventBarrier: "other-final",
            foreignFinalAbsent: true,
            foreignCompactionAbsent: true,
          },
          null,
          2,
        ),
      );
    });
  });
});
