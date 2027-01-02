import path from "node:path";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { createRequireRecord } from "../../../test/helpers/record.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { editAutomation } from "./cron-fixtures.test-support.ts";

const record = createRequireRecord("record", "expected-object-value");
let instance: OpenClawTestInstance | undefined;
const suite = createControlUiE2eSuite({
  name: "Automation scratch with a real built Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const owner = await createOpenClawTestInstance({
      name: "automation-notes",
      entrypoint: ["dist/index.js"],
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        VITEST: undefined,
        OPENCLAW_SKIP_CRON: "0",
      },
      config: {
        gateway: { controlUi: { enabled: true, root: path.resolve("dist/control-ui") } },
        cron: { enabled: true },
        update: { checkOnStart: false },
      },
    });
    instance = owner;
    try {
      await owner.startGateway();
      return { baseUrl: `http://127.0.0.1:${owner.port}/`, close: () => owner.cleanup() };
    } catch (error) {
      return await runQaGatewayFixture(
        async (): Promise<never> => {
          throw error;
        },
        () => owner.cleanup(),
      );
    }
  },
});

async function createNotes(label: string) {
  const owner = instance;
  if (!owner) {
    throw new Error("Gateway fixture was not started");
  }
  const cliJson = async (args: string[]): Promise<Record<string, unknown>> => {
    const result = await owner.cli(args);
    expect(result.code, result.stderr).toBe(0);
    return record(JSON.parse(result.stdout));
  };
  const added = await cliJson([
    "cron",
    "add",
    "--name",
    `Notes ${label}`,
    "--every",
    "30d",
    "--session",
    "isolated",
    "--message",
    "Synthetic reminder",
    "--disabled",
    "--json",
  ]);
  const id = String(added.id ?? record(added.job).id);
  const before = await cliJson(["cron", "scratch", id, "--set", "Old notes", "--json"]);
  const revision = Number(before.currentRevision);
  const browserUrl = String((await cliJson(["dashboard", "--json"])).browserUrl);
  const url = new URL("cron", browserUrl);
  url.hash = new URL(browserUrl).hash;
  return { owner, cliJson, id, revision, url };
}

suite.define(() => {
  it.each([{ lost: "nothing" }, { lost: "request" }, { lost: "answer" }])(
    "keeps typed scratch when the connection drops with $lost in flight",
    async ({ lost }) => {
      const { owner, cliJson, id, revision, url } = await createNotes(lost);
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        let saves = 0;
        let connections = 0;
        let connectionsAtDrop: number | undefined;
        let lostAnswer: unknown;
        let dropNow: (() => Promise<void>) | undefined;
        await page.routeWebSocket(`ws://127.0.0.1:${owner.port}/**`, (socket) => {
          connections++;
          const server = socket.connectToServer();
          const frames = new ControlUiWebSocketFrames();
          let saveId: unknown;
          const drop = async () => {
            connectionsAtDrop = connections;
            const loss = { code: 3999, reason: "fixture link loss" };
            await server.close(loss);
            await socket.close(loss);
          };
          dropNow = drop;
          socket.onMessage((message) => {
            frames.sent(message);
            const frame = record(JSON.parse(message.toString()));
            if (frame.type === "req" && frame.method === "cron.scratch.set") {
              saves++;
              if (connectionsAtDrop === undefined) {
                saveId = frame.id;
                if (lost === "request") {
                  void drop();
                  return;
                }
              }
            }
            server.send(message);
          });
          server.onMessage((message) => {
            const observed = frames.received(message);
            if (saveId !== undefined && observed?.responseId === saveId) {
              if (observed.complete && connectionsAtDrop === undefined) {
                lostAnswer = JSON.parse(observed.text);
                void drop();
              }
              return;
            }
            socket.send(message);
          });
        });
        expect((await page.goto(url.href))?.status()).toBe(200);
        await waitForControlUiGatewayReady(page);
        await editAutomation(page, id);
        const scratch = page.locator("openclaw-cron-scratch-editor");
        const shot = (step: string) =>
          page.screenshot({
            path: path.join(suite.artifactDir, `notes-${lost}-${step}.png`),
            animations: "disabled",
          });
        await scratch.getByText("Automation scratch", { exact: true }).click();
        await scratch.getByRole("button", { name: "Load scratch" }).click();
        const text = scratch.getByRole("textbox", { name: "Scratch content" });
        await text.fill("My new notes");
        await shot("typed");
        if (lost === "nothing") {
          await dropNow?.();
        } else {
          await scratch.getByRole("button", { name: "Save scratch" }).click();
        }
        await expect.poll(() => connectionsAtDrop, { timeout: 30_000 }).toBeDefined();
        await expect
          .poll(() => connections, { timeout: 60_000 })
          .toBeGreaterThan(connectionsAtDrop!);
        await waitForControlUiGatewayReady(page);
        await expect.poll(() => scratch.getByRole("button").first().isEnabled()).toBe(true);
        const stored = async () => {
          const { scratch: saved, currentRevision } = await cliJson([
            "cron",
            "scratch",
            id,
            "--json",
          ]);
          return { content: record(saved).content, currentRevision };
        };
        expect(await text.inputValue({ timeout: 5_000 })).toBe("My new notes");
        if (lost === "nothing") {
          expect(await stored()).toEqual({ content: "Old notes", currentRevision: revision });
          await scratch.getByRole("button", { name: "Save scratch" }).click();
        }
        await scratch.getByText("Scratch saved.", { exact: true }).waitFor({ timeout: 10_000 });
        await scratch.scrollIntoViewIfNeeded();
        await shot("saved");
        expect(await stored()).toEqual({
          content: "My new notes",
          currentRevision: revision + 1,
        });
        expect(saves).toBe(lost === "nothing" ? 1 : 2);
        if (lost === "answer") {
          expect(lostAnswer).toMatchObject({
            ok: true,
            payload: { ok: true, currentRevision: revision + 1 },
          });
        }
      });
    },
  );

  it("clears loaded scratch when this browser's access is withdrawn", async () => {
    const { cliJson, id, url } = await createNotes("access");
    const browserIds = async () => {
      const { paired } = await cliJson(["devices", "list", "--json"]);
      return (Array.isArray(paired) ? paired : [])
        .map((device) => record(device))
        .filter((device) => device.clientId === "openclaw-control-ui")
        .map((device) => String(device.deviceId));
    };
    const known = await browserIds();
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const closes: number[] = [];
      await page.addInitScript(() => {
        const Native = window.WebSocket;
        const seen: number[] = [];
        Object.assign(window, { scratchCloses: seen });
        window.WebSocket = class extends Native {
          constructor(target: string | URL, protocols?: string | string[]) {
            super(target, protocols);
            this.addEventListener("close", (event) => seen.push(event.code));
          }
        };
      });
      expect((await page.goto(url.href))?.status()).toBe(200);
      await waitForControlUiGatewayReady(page);
      await editAutomation(page, id);
      const scratch = page.locator("openclaw-cron-scratch-editor");
      await scratch.getByText("Automation scratch", { exact: true }).click();
      await scratch.getByRole("button", { name: "Load scratch" }).click();
      const text = scratch.getByRole("textbox", { name: "Scratch content" });
      await expect.poll(() => text.inputValue()).toBe("Old notes");
      const added = (await browserIds()).filter((device) => !known.includes(device));
      expect(added).toHaveLength(1);
      await cliJson(["devices", "remove", added[0]!, "--json"]);
      await expect
        .poll(
          async () => {
            closes.splice(
              0,
              closes.length,
              ...(await page.evaluate(
                () => (window as unknown as { scratchCloses: number[] }).scratchCloses,
              )),
            );
            return closes;
          },
          { timeout: 30_000 },
        )
        .toContain(4001);
      await page.waitForTimeout(3_000);
      const shown = (await text.count()) ? await text.inputValue() : null;
      console.log("NOTES access", JSON.stringify({ closes, shown }));
      await page.screenshot({
        path: path.join(suite.artifactDir, "notes-access-withdrawn.png"),
        animations: "disabled",
      });
      expect(shown).toBeNull();
    });
  });
});
