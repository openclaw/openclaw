import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type {
  WorktreeRecord,
  WorktreesRemoveResult,
  WorktreesListResult,
} from "../../../packages/gateway-protocol/src/schema/worktrees.ts";
import {
  connectGatewayClient,
  disconnectGatewayClient,
} from "../../../src/gateway/test-helpers.e2e.ts";
import {
  git,
  initializeRepository,
} from "../../../test/e2e/qa-lab/runtime/managed-worktrees-product-proof-fixture.ts";
import { withinTest } from "../../../test/helpers/promise.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { createLocalNetworkControlUiContextOptions } from "./control-ui-browser-options.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { createDeviceGateway } from "./device-gateway.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Worktree restore across repositories",
  startServerBeforeBrowser: true,
});

suite.define(() => {
  it("restores separate Git snapshots while the first Gateway receipt is held", async ({
    signal,
  }) => {
    const token = "worktree-restore-fixture";
    const gateway = await createDeviceGateway("worktree-restore-proof", suite.server.baseUrl, {
      mode: "token",
      token,
    });
    let client: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    try {
      await gateway.configure();
      await gateway.start();
      const url = new URL("worktrees", suite.server.baseUrl);
      const ws = `ws://127.0.0.1:${gateway.port}`;
      client = await connectGatewayClient({ url: ws, token, scopes: ["operator.admin"] });
      const setup = client;
      const snapshot = async (name: string) => {
        const { repo, baseCommit } = await initializeRepository(
          gateway.state.path(name),
          async (source) => {
            await writeFile(path.join(source, "README.md"), name);
          },
        );
        const checkout = await setup.request<WorktreeRecord>("worktrees.create", {
          repoRoot: repo,
          name,
          baseRef: "main",
        });
        expect(checkout.path.startsWith(gateway.state.root + path.sep)).toBe(true);
        await writeFile(path.join(checkout.path, "draft.txt"), name + " draft");
        const removed = await setup.request<WorktreesRemoveResult>("worktrees.remove", {
          id: checkout.id,
        });
        expect(removed.removed).toBe(true);
        await expect(access(checkout.path)).rejects.toMatchObject({ code: "ENOENT" });
        return { name, checkout, baseCommit };
      };
      const mobile = await snapshot("mobile");
      const website = await snapshot("website");
      await suite.withPage(createLocalNetworkControlUiContextOptions(), async ({ page }) => {
        const requests: string[] = [];
        const held = Promise.withResolvers<() => void>();
        await page.routeWebSocket(ws + "/**", (socket) => {
          const server = socket.connectToServer();
          let firstId: string | undefined;
          socket.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (frame.type === "req" && frame.method === "worktrees.restore") {
              requests.push(frame.params.id);
              if (frame.params.id === mobile.checkout.id) {
                firstId = frame.id;
              }
            }
            server.send(message);
          });
          server.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (firstId && frame.type === "res" && frame.id === firstId) {
              // Git has finished. Delay only delivery of this real response to the browser.
              held.resolve(() => socket.send(message));
            } else {
              socket.send(message);
            }
          });
        });
        url.searchParams.set("gatewayUrl", ws);
        url.hash = `token=${token}`;
        await page.goto(url.href);
        await page.getByRole("button", { name: /^Switch to /u }).click();
        await waitForControlUiGatewayReady(page);
        const button = (verb: string, name: string) =>
          page.getByRole("button", { name: verb + ": " + name, exact: true });
        const first = button("Restore", mobile.name);
        await first.click();
        const release = await withinTest(held.promise, signal);
        const details = page
          .locator(".settings-row")
          .filter({ has: button("Delete", website.name) })
          .locator("details");
        try {
          expect(await first.isDisabled()).toBe(true);
          await first.press("Enter");
          expect(await page.getByRole("button", { name: "Clean up now" }).isDisabled()).toBe(true);
          await button("Restore", website.name).click();
          await button("Delete", website.name).waitFor();
          expect(await readFile(path.join(website.checkout.path, "draft.txt"), "utf8")).toBe(
            "website draft",
          );
          await details.locator("summary").click();
          expect(await details.getAttribute("open")).not.toBeNull();
        } finally {
          release();
        }
        await expect
          .poll(() => page.getByRole("button", { name: "Clean up now" }).isEnabled())
          .toBe(true);
        expect(await details.getAttribute("open")).not.toBeNull();
        const inventory = await setup.request<WorktreesListResult>("worktrees.list", {});
        for (const { name, checkout, baseCommit } of [mobile, website]) {
          const row = inventory.worktrees.find((entry) => entry.id === checkout.id);
          expect(row?.path).toBe(checkout.path);
          expect(row?.removedAt).toBeUndefined();
          await button("Delete", name).waitFor();
          expect(await git(checkout.path, "rev-parse", "HEAD")).toBe(baseCommit);
          expect(await readFile(path.join(checkout.path, "draft.txt"), "utf8")).toBe(
            name + " draft",
          );
        }
        expect(requests).toEqual([mobile.checkout.id, website.checkout.id]);
      });
    } finally {
      try {
        if (client) {
          await disconnectGatewayClient(client);
        }
        await gateway.close();
      } finally {
        await gateway.state.cleanup();
      }
    }
  });
});
