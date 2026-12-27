import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { DesktopSource } from "@openclaw/gateway-protocol";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { observe, sessionsList } from "./desktop-panel.test-support.ts";
import { createRfbRawFrame, installScriptedRfbServer } from "./desktop-rfb-test-support.ts";
import { canvasPixel } from "./panel-fixtures.test-support.ts";
import {
  button,
  expectResolution,
  mainSessionKey,
  questionRecord,
  questionSessionKey,
  showQuestion,
} from "./question-flow.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI question desktop handoff",
  startServerBeforeBrowser: true,
});

const workerDesktopEnvironment = {
  id: "worker-desktop-1",
  type: "worker",
  status: "available",
  desktop: true,
  worker: {
    providerId: "crabbox",
    state: "attached",
    ageMs: 1_000,
    attachedSessionIds: [mainSessionKey],
    tunnelStatus: "connected",
    desktopApps: ["browser", "terminal"],
  },
} as const;

suite.define(() => {
  it.each([
    {
      child: false,
      source: { kind: "environment", environmentId: workerDesktopEnvironment.id },
      target: workerDesktopEnvironment,
    },
    {
      child: true,
      source: { kind: "environment", environmentId: workerDesktopEnvironment.id },
      target: workerDesktopEnvironment,
    },
    {
      child: false,
      source: { kind: "host" },
      target: { id: "gateway", type: "host", status: "available", desktop: true },
    },
    {
      child: true,
      source: { kind: "node", nodeId: "exact-node" },
      target: { id: "node:exact-node", type: "node", status: "available", desktop: true },
    },
    {
      child: true,
      unavailable: "permission",
      source: { kind: "environment", environmentId: workerDesktopEnvironment.id },
      target: workerDesktopEnvironment,
    },
    {
      child: false,
      unavailable: "method",
      source: { kind: "environment", environmentId: workerDesktopEnvironment.id },
      target: workerDesktopEnvironment,
    },
  ] satisfies {
    child: boolean;
    unavailable?: "permission" | "method";
    source: DesktopSource;
    target: { id: string; type: string; status: string; desktop: boolean };
  }[])(
    "keeps the desktop step pending until explicit submission (%j)",
    async ({ child, source, target, unavailable }) => {
      return suite.withPage(
        { viewport: { height: 900, width: 1440 }, locale: "en-US", serviceWorkers: "block" },
        async ({ page }) => {
          const gateway = await installMockGateway(page, {
            operatorScopes:
              unavailable === "permission"
                ? ["operator.read", "operator.write", "operator.questions"]
                : undefined,
            featureMethods: [
              ...(unavailable === "method" ? [] : ["desktop.observe"]),
              "desktop.release",
              "environments.list",
              "environments.status",
              "question.get",
              "question.list",
              "question.resolve",
            ],
            methodResponses: {
              "sessions.list": {
                ...sessionsList("active"),
                count: child ? 2 : 1,
                sessions: [
                  ...sessionsList("active").sessions,
                  ...(child
                    ? [
                        {
                          key: questionSessionKey,
                          kind: "direct",
                          label: "Manual setup",
                          parentSessionKey: mainSessionKey,
                          spawnDepth: 1,
                          status: "running",
                          hasActiveRun: true,
                          updatedAt: Date.now(),
                        },
                      ]
                    : []),
                ],
              },
              "environments.list": { environments: [target] },
              "environments.status": target,
              "desktop.observe": {
                cases: [false, true].map((control) => ({
                  match: {
                    source,
                    control,
                  },
                  response: observe(control ? "control" : "view", control),
                })),
              },
              "question.list": { questions: [] },
              "desktop.release": { released: true },
            },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, mainSessionKey));
          await gateway.waitForRequest("question.list");
          const rfb = await installScriptedRfbServer(page);
          const request = {
            ...questionRecord("required-desktop-request", {
              questionId: "required_action",
              header: "Manual step",
              question: "Complete the manual setup on the selected desktop.",
              desktop: { source },
              options: [{ label: "Ready to recheck" }, { label: "Stop this task" }],
              isOther: false,
            }),
            sessionKey: child ? questionSessionKey : mainSessionKey,
            runId: "original-desktop-task",
          };
          await gateway.setMethodResponse("question.list", { questions: [request] });
          let question = await showQuestion(page, gateway, request);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(
              page,
              question.locator(".chat-question-panel"),
              [question.getByText(request.questions[0]!.question, { exact: true })],
              { animations: "disabled", elements: [question.locator(".chat-question-panel")] },
            );
            await writeFile(
              path.join(
                suite.artifactDir,
                `required-desktop${child ? "-child" : ""}-${process.env.OPENCLAW_DESKTOP_PROOF_STAGE ?? "after"}.png`,
              ),
              frame.png,
            );
            if (unavailable) {
              await writeFile(
                path.join(
                  suite.artifactDir,
                  `desktop-${unavailable}-${process.env.OPENCLAW_DESKTOP_PROOF_STAGE ?? "after"}.png`,
                ),
                frame.elements[0]!.png,
              );
            }
          }
          if (unavailable) {
            const open = button(question, "Open desktop");
            expect(await open.isDisabled()).toBe(true);
            expect(await question.textContent()).toContain(
              "Desktop viewing is unavailable for this connection.",
            );
            await open.dispatchEvent("click");
            expect(await page.evaluate(() => window.openclawControlUi?.snapshot().sessionKey)).toBe(
              mainSessionKey,
            );
            expect(await gateway.getRequests("desktop.observe")).toHaveLength(0);
            expect(await gateway.getRequests("question.resolve")).toHaveLength(0);
            await question.getByRole("radio", { name: /Stop this task/ }).click();
            await button(question, "Submit").click();
            await expectResolution(gateway, {
              id: request.id,
              answers: { answers: { required_action: ["Stop this task"] } },
            });
            return;
          }
          await button(question, "Open desktop").click();
          if (child) {
            await page.waitForFunction(
              (key) =>
                window.openclawControlUi?.snapshot().sessionKey === key &&
                window.openclawControlUi.snapshot().routeReady,
              questionSessionKey,
            );
            question = page
              .getByRole("region", { name: "Chat", exact: true })
              .locator("openclaw-chat-question-panel")
              .filter({ hasText: request.questions[0]!.question });
          }
          const desktop = page.locator("openclaw-desktop-panel").filter({ visible: true });
          await expect.poll(rfb.events).toEqual(["authenticated:1"]);
          expect((await gateway.getRequests("desktop.observe"))[0]?.params).toEqual({
            source,
            control: false,
          });
          await desktop.locator(".desktop-stage__take-control").click();
          await expect.poll(rfb.events).toEqual(["authenticated:1", "authenticated:2", "closed:1"]);
          await rfb.disconnect("temporary desktop transport loss");
          await button(desktop, "Reconnect").click();
          await expect.poll(rfb.events).toContain("authenticated:3");
          await rfb.send([createRfbRawFrame()]);
          await expect
            .poll(() => canvasPixel(desktop.locator(".desktop-surface canvas")))
            .toEqual([24, 180, 160, 255]);
          expect(await gateway.getRequests("question.resolve")).toHaveLength(0);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(
              page,
              desktop.locator("section[aria-label='Desktop']"),
              [
                question.locator(".chat-question-panel"),
                desktop.locator(".desktop-surface canvas"),
              ],
              { animations: "disabled" },
            );
            await writeFile(
              path.join(
                suite.artifactDir,
                `required-desktop${child ? "-child" : ""}-viewer-after.png`,
              ),
              frame.png,
            );
          }
          expect(
            (await gateway.getRequests("desktop.observe")).map(({ params }) => params),
          ).toEqual([
            {
              source,
              control: false,
            },
            {
              source,
              control: true,
            },
            {
              source,
              control: true,
            },
          ]);
          await question.getByRole("radio", { name: /Ready to recheck/ }).click();
          await button(question, "Submit").click();
          await expectResolution(gateway, {
            id: request.id,
            answers: { answers: { required_action: ["Ready to recheck"] } },
          });
        },
      );
    },
  );
});
