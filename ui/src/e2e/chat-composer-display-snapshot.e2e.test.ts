import { expect, it } from "vitest";
import type { AppSidebarElement } from "../components/app-sidebar.tsx";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Cached composer display reconciliation" });

suite.define(() => {
  it("withholds saved history and keeps composer controls stable as current settings arrive", async () => {
    await suite.withPage(
      { viewport: { width: 1719, height: 1000 }, serviceWorkers: "block" },
      async ({ page }) => {
        const sessionKey = "agent:main:chat:aabbccdd-1234-4321-9876-123456789abc";
        const text = "The synthetic conversation stays in place while its settings refresh.";
        const cached = createControlUiSessionRow(sessionKey, "Cached composer example", 1, {
          worktree: { id: "example", branch: "feature/composer", repoRoot: "/workspace/example" },
          model: "reasoning-example",
          modelProvider: "openai",
          modelOverrideSource: "user",
          thinkingLevel: "high",
          fastMode: true,
          effectiveFastMode: true,
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["synthetic-active-run"],
          lastRunId: "synthetic-active-run",
          permissionMode: undefined,
          totalTokens: 14_000,
          contextTokens: 100_000,
          totalTokensFresh: true,
          contextWindow: "large",
          contextWindowDefault: "standard",
          contextWindows: [
            { id: "standard", label: "Standard", contextWindow: 100_000 },
            { id: "large", label: "Large", contextWindow: 200_000 },
          ],
        });
        const thinkingLevels = [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ];
        const gateway = await installMockGateway(page, {
          sessionKey,
          authMethod: "trusted-proxy",
          authMode: "trusted-proxy",
          deferredMethods: ["connect", "sessions.describe", "sessions.list", "agents.list"],
          methodResponses: {
            "talk.catalog": {
              modes: [],
              transports: [],
              brains: [],
              speech: { providers: [] },
              transcription: { providers: [] },
              realtime: { ready: false, providers: [] },
            },
          },
          agentModel: "openai/reasoning-example",
          sessions: [cached],
          historyMessages: [{ role: "assistant", content: text }],
          models: [
            {
              id: "reasoning-example",
              name: "Reasoning example",
              provider: "openai",
              reasoning: true,
              thinkingDefault: "medium",
              thinkingLevels,
            },
            {
              id: "alternate-example",
              name: "Alternate example",
              provider: "openai",
              reasoning: true,
              thinkingDefault: "medium",
              thinkingLevels,
            },
          ],
        });
        const setAgentDefault = (defaultPermissionMode?: "full" | "guarded") =>
          gateway.setMethodResponse("agents.list", {
            agents: [
              { id: "main", model: { primary: "openai/reasoning-example" }, defaultPermissionMode },
            ],
            defaultId: "main",
            mainKey: "main",
            scope: "per-sender",
          });
        const releaseAgents = async (after = 0) => {
          await gateway.waitForRequest("agents.list", { after });
          await gateway.resolveDeferred("agents.list");
        };
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await setAgentDefault("full");
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        const releaseSessionRow = async () => {
          await gateway.waitForRequest("sessions.describe");
          await gateway.resolveDeferred("sessions.describe");
        };
        await releaseAgents();
        await releaseSessionRow();
        await gateway.waitForRequest("sessions.list");
        await gateway.resolveDeferred("sessions.list");
        await page.getByText(text, { exact: true }).waitFor();
        const pane = page.locator(".chat-pane-cache__pane--active");
        const model = pane.locator("[data-chat-model-select]");
        const effort = pane.locator("[data-chat-thinking-select]");
        const permission = pane.locator("[data-chat-permission-select]");
        const ring = pane.locator(".context-ring");
        const stop = pane.getByRole("button", { name: "Stop", exact: true });
        const stopAppearance = () =>
          stop.evaluate((element) => {
            const style = getComputedStyle(element);
            return [style.color, style.backgroundColor, style.opacity];
          });
        const flushSnapshot = () =>
          page.evaluate(async () => {
            const active = document.querySelector(".chat-pane-cache__pane--active");
            await Reflect.get(active!, "sessionSnapshotStore").flush();
          });
        await expect.poll(() => model.getAttribute("aria-disabled")).toBe("false");
        await expect
          .poll(() => model.getAttribute("data-chat-select-value"))
          .toBe("openai/reasoning-example");
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("high");
        await expect.poll(() => permission.getAttribute("data-chat-select-value")).toBe("");
        await expect.poll(() => permission.textContent()).toContain("Full access");
        await openChatDetails(page);
        await flushSnapshot();
        await page.locator('aside.sidebar[data-snapshot-saved="true"]').waitFor();
        expect(
          await page
            .locator("openclaw-app-sidebar")
            .evaluate((element: AppSidebarElement) => element.snapshotCaptureStatus()),
        ).toBe("saved");

        const appearance = () =>
          pane
            .locator(
              "[data-chat-model-select], [data-chat-thinking-select], [data-chat-permission-select]",
            )
            .evaluateAll((controls) =>
              controls.map((control) => {
                const style = getComputedStyle(control);
                return {
                  class: control.className,
                  opacity: style.opacity,
                  color: style.color,
                  cursor: style.cursor,
                };
              }),
            );
        const liveAppearance = await appearance();
        const liveStopAppearance = await stopAppearance();
        await expect.poll(() => ring.getAttribute("aria-label")).toContain("14%");
        const expectWithheld = async () => {
          await twoFrames(page);
          expect(await page.getByText(text, { exact: true }).count()).toBe(0);
          expect(await ring.count()).toBe(0);
          expect(await stop.count()).toBe(0);
          expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
          expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
          expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        };
        const holdHistory = async (mode: "reload" | "reconnect" = "reload") => {
          const reload = mode === "reload";
          const prior = reload ? 0 : (await getInitialHistoryRequests(gateway, sessionKey)).length;
          const connect = reload ? 0 : await gateway.deferNext("connect");
          let agentsAfter = 0;
          if (reload) {
            await page.reload();
          } else {
            await gateway.deferNext("sessions.describe");
            await gateway.deferNext("sessions.list");
            agentsAfter = await gateway.deferNext("agents.list");
            await gateway.closeLatest(4000, "Reconnecting the same session");
          }
          await gateway.waitForRequest("connect", { after: connect });
          await page
            .locator(".loading-skeleton, .chat-thread .lazy-view-state--loading")
            .first()
            .waitFor();
          await expectWithheld();
          await gateway.deferNext("chat.startup", { sessionKey });
          await gateway.resolveDeferred("connect");
          await expect
            .poll(() => getInitialHistoryRequests(gateway, sessionKey))
            .toHaveLength(prior + 1);
          await pane.locator(".chat-thread .lazy-view-state--loading").waitFor();
          await expectWithheld();
          return agentsAfter;
        };
        const admitHistory = async () => {
          await gateway.resolveDeferred("chat.startup", undefined, { match: { sessionKey } });
          await page.getByText(text, { exact: true }).waitFor();
        };
        const sampleControls = (reload: boolean) => {
          const frames: {
            at: number;
            controls: { selector: string; x: number; width: number; text: string }[];
          }[] = [];
          Reflect.set(window, "composerControlFrames", frames);
          let previous = "";
          const sample = () => {
            if (
              reload &&
              !frames.length &&
              !document.querySelector(".chat-thread .chat-virtual-row")
            ) {
              requestAnimationFrame(sample);
              return;
            }
            const selectors = [
              ...(reload
                ? [".agent-chat__composer-trail", ".context-usage", ".agent-chat__composer-actions"]
                : []),
              ".agent-chat__composer-controls",
              "[data-chat-model-select]",
              "[data-chat-thinking-select]",
              "[data-chat-permission-select]",
            ];
            const controls = selectors.flatMap((selector) => {
              const element = document.querySelector(selector);
              const box = element?.getBoundingClientRect();
              return element && box?.width
                ? [
                    {
                      selector,
                      x: box.x,
                      width: box.width,
                      text: element.textContent?.trim() ?? "",
                    },
                  ]
                : [];
            });
            const signature = JSON.stringify(controls);
            if (controls.length && signature !== previous) {
              frames.push({ at: performance.now(), controls });
              previous = signature;
            }
            if (reload && document.querySelector(".agent-chat__input")) {
              const sampledRing = document.querySelector(".context-ring");
              if (!Reflect.has(window, "firstComposerContext")) {
                Reflect.set(window, "firstComposerContext", {
                  label: sampledRing?.getAttribute("aria-label"),
                  opacity: sampledRing ? getComputedStyle(sampledRing).opacity : null,
                });
              }
            }
            if (!Reflect.get(window, "composerControlFramesStopped")) {
              requestAnimationFrame(sample);
            }
          };
          requestAnimationFrame(sample);
        };
        const expectStableControls = async (count: number) => {
          const frames = await page.evaluate(async () => {
            await new Promise(requestAnimationFrame);
            Reflect.set(window, "composerControlFramesStopped", true);
            return Reflect.get(window, "composerControlFrames");
          });
          expect(frames.length).toBeGreaterThan(0);
          expect(frames[0].controls).toHaveLength(count);
          for (const frame of frames) {
            expect(frame.controls).toHaveLength(frames[0].controls.length);
            for (const [index, control] of frame.controls.entries()) {
              expect(
                Math.abs(control.x - frames[0].controls[index].x),
                control.selector,
              ).toBeLessThanOrEqual(1);
              expect(
                Math.abs(control.width - frames[0].controls[index].width),
                control.selector,
              ).toBeLessThanOrEqual(1);
              expect(control.text, control.selector).toBe(frames[0].controls[index].text);
            }
          }
        };
        const freshHistory = "Current history from the Gateway.";
        const settingsAfter = await holdHistory("reconnect");
        await gateway.waitForRequest("agents.list", { after: settingsAfter });
        await page.evaluate(sampleControls, false);
        const pendingPermissionBox = await permission.boundingBox();
        expect(pendingPermissionBox).not.toBeNull();
        await pane
          .locator(".agent-chat__input")
          .screenshot({ path: `${suite.artifactDir}/cached-composer.png` });
        expect(await appearance()).toEqual(liveAppearance);
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("high");
        expect(await model.textContent()).toContain("Reasoning example");
        expect(await model.getAttribute("aria-busy")).toBe("false");
        expect(await permission.getAttribute("data-chat-select-value")).toBe("");
        expect(await permission.isDisabled()).toBe(true);
        for (const control of [model, effort, permission]) {
          expect(await control.getAttribute("aria-disabled")).toBe("true");
          expect(await control.getAttribute("aria-description")).toContain("Refreshing");
          await control.click({ force: true });
          await control.press("Enter");
          await control.press("Space");
        }
        expect(await pane.locator(".agent-chat__input details[open], :popover-open").count()).toBe(
          0,
        );
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
        const messages = [
          { role: "assistant", content: text },
          { role: "assistant", content: freshHistory },
        ];
        await gateway.resolveDeferred(
          "chat.startup",
          { sessionId: cached.sessionId, messages },
          { match: { sessionKey } },
        );
        await expect
          .poll(() => pane.evaluate((element) => Reflect.get(element, "state").chatMessages))
          .toContainEqual(expect.objectContaining({ content: freshHistory }));
        await expectWithheld();
        expect(await pane.getByText(freshHistory, { exact: true }).count()).toBe(0);
        expect(await permission.getAttribute("data-chat-select-value")).toBe("");
        expect(await permission.textContent()).toContain("Full access");
        expect(await permission.isDisabled()).toBe(true);
        await releaseSessionRow();
        await expect.poll(() => permission.isEnabled()).toBe(true);
        await expect.poll(() => stop.isEnabled()).toBe(true);
        expect(await stopAppearance()).toEqual(liveStopAppearance);
        expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
        expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect(await ring.getAttribute("aria-label")).toContain("14%");
        await gateway.resolveDeferred("sessions.list");
        await releaseAgents(settingsAfter);
        await expect.poll(() => permission.isEnabled()).toBe(true);
        await expect.poll(() => model.getAttribute("aria-disabled")).toBe("false");
        await expect.poll(() => effort.getAttribute("aria-disabled")).toBe("false");
        await twoFrames(page);
        expect(await permission.textContent()).toContain("Full access");
        expect(await permission.boundingBox()).toEqual(pendingPermissionBox);
        await expectStableControls(4);
        await page.addInitScript(sampleControls, true);
        await holdHistory();
        expect(
          await pane.evaluate(
            (element) => Reflect.get(element, "state").sessions.state.resultCached,
          ),
        ).toBe(false);
        await releaseAgents();
        await releaseSessionRow();
        const details = pane.locator(".chat-details--docked[data-open]");
        await details.waitFor({ state: "attached" });
        await waitForLayoutSettled(page, ".agent-chat__composer-trail, .chat-details--docked");
        expect(await page.getByText(text, { exact: true }).count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.setHistoryMessages(messages);
        await admitHistory();
        await pane.locator("p").getByText(freshHistory, { exact: true }).waitFor();
        await details.waitFor();
        expect(
          await page.evaluate(async () => {
            await new Promise(requestAnimationFrame);
            return Reflect.get(window, "firstComposerContext");
          }),
        ).toEqual({
          label: "Session context usage: 14k of 100k (14%)",
          opacity: "1",
        });
        expect(await ring.getAttribute("aria-label")).toContain("14%");
        expect(await stopAppearance()).toEqual(liveStopAppearance);
        await gateway.waitForRequest("sessions.list");
        await expect.poll(() => permission.isEnabled()).toBe(true);
        await expect.poll(() => model.getAttribute("aria-disabled")).toBe("false");
        expect(await stop.isEnabled()).toBe(true);
        expect(await permission.textContent()).toContain("Full access");
        await flushSnapshot();
        await pane
          .locator(".agent-chat__input")
          .screenshot({ path: `${suite.artifactDir}/live-composer.png` });
        await expectStableControls(7);
        expect(await appearance()).toEqual(liveAppearance);
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);

        const live = {
          ...cached,
          updatedAt: 2,
          model: "alternate-example",
          thinkingLevel: "low",
          permissionMode: "workspace",
          totalTokens: 42_000,
        };
        const retainedRing = await ring.elementHandle();
        await gateway.setSessionsListResponse({ sessions: [live] });
        await gateway.setMethodResponse("sessions.describe", { session: live });
        await gateway.waitForRequest("sessions.list");
        await gateway.resolveDeferred("sessions.list");
        await expect
          .poll(() => model.getAttribute("data-chat-select-value"))
          .toBe("openai/alternate-example");
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("low");
        await expect
          .poll(() => permission.getAttribute("data-chat-select-value"))
          .toBe("workspace");
        await expect.poll(() => permission.isEnabled()).toBe(true);
        await expect.poll(() => ring.getAttribute("aria-label")).toContain("42%");
        expect(
          await retainedRing!.evaluate(
            (element) => element === document.querySelector(".context-ring"),
          ),
        ).toBe(true);
        await setAgentDefault("guarded");
        await holdHistory();
        await releaseAgents();
        await admitHistory();
        await releaseSessionRow();
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("low");
        expect(await permission.getAttribute("data-chat-select-value")).toBe("workspace");
        await flushSnapshot();

        const cleared = {
          ...cached,
          updatedAt: 3,
          modelOverrideSource: null,
          thinkingLevel: undefined,
          permissionMode: undefined,
        };
        const offline = async () => {
          await gateway.setOnline(false);
          await page.locator(".agent-chat__input--offline").waitFor();
          await expectWithheld();
          expect(await permission.isDisabled()).toBe(true);
        };
        const reconnect = async () => {
          const after = await gateway.deferNext("agents.list");
          await gateway.setOnline(true);
          await page.getByText(text, { exact: true }).waitFor();
          await expect.poll(() => permission.isEnabled()).toBe(true);
          return after;
        };
        await offline();
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("low");
        expect(await permission.getAttribute("data-chat-select-value")).toBe("workspace");
        await gateway.setSessionsListResponse({ sessions: [cleared] });
        await gateway.setMethodResponse("sessions.describe", { session: cleared });
        const agentsAfter = await reconnect();
        await expect.poll(() => model.textContent()).toContain("Reasoning example");
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("");
        await expect.poll(() => effort.textContent()).toContain("Medium");
        await expect.poll(() => permission.getAttribute("data-chat-select-value")).toBe("");
        await expect.poll(() => permission.isEnabled()).toBe(true);
        await releaseAgents(agentsAfter);
        await expect.poll(() => permission.textContent()).toContain("Ask me");
        await flushSnapshot();
        for (const [next, previousLabel, nextLabel] of [
          ["full", "Ask me", "Full access"],
          [undefined, "Full access", "Default"],
        ] as const) {
          await offline();
          await setAgentDefault(next);
          await expect.poll(() => permission.textContent()).toContain(previousLabel);
          const retainedPermission = await permission.elementHandle();
          const before = await permission.boundingBox();
          const after = await reconnect();
          expect(await permission.textContent()).toContain(previousLabel);
          expect(await permission.boundingBox()).toEqual(before);
          await releaseAgents(after);
          await expect.poll(() => permission.textContent()).toContain(nextLabel);
          expect(
            await retainedPermission!.evaluate(
              (element) => element === document.querySelector("[data-chat-permission-select]"),
            ),
          ).toBe(true);
          await flushSnapshot();
        }
        await holdHistory();
        await releaseAgents();
        await admitHistory();
        expect(await permission.textContent()).toBe("Default");
        expect(await gateway.getRequests("sessions.abort")).toHaveLength(0);
        expect(await gateway.getRequests("chat.abort")).toHaveLength(0);
        expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      },
    );
  });
});
