import type { APIResponse, Page } from "playwright";
import { expect, it } from "vitest";
import {
  controlUiBundledGatewayUrl,
  controlUiSessionUrl,
  installMockGateway,
  type ControlUiMockGatewayScenario,
} from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI offline account privacy" });
const sessionKey = "agent:main:thread:offline-privacy";
const accountA = {
  title: "Orchid Meridian",
  sidebar: "Azure Exhibit",
  transcript: "Juniper Observatory",
  draft: "Violet Sketchbook",
  queued: "Indigo Parcel",
};
const accountB = {
  title: "Kite Workshop",
  sidebar: "Sandstone Exhibit",
  transcript: "Harbor Observatory",
};
const composer = ".agent-chat__composer-combobox textarea";

type PrivacyObservation = { started: number; frames: number; hits: string[] };
declare global {
  interface Window {
    offlinePrivacyObservation?: PrivacyObservation;
  }
}

function accountFixture(account: "a" | "b"): ControlUiMockGatewayScenario {
  const markers = account === "a" ? accountA : accountB;
  const profile = `profile-${account}`;
  const row = (key: string, label: string, updatedAt: number) => ({
    key,
    label,
    kind: "direct" as const,
    sessionId: key === sessionKey ? "primary-session" : "sidebar-session",
    owner: { actor: { type: "human" as const, id: profile } },
    updatedAt,
  });
  const current = row(sessionKey, markers.title, Date.now());
  return {
    sessionKey,
    deviceToken: `synthetic-browser-${account}`,
    authMethod: "device-token",
    authMode: "token",
    heldMethods: ["connect"],
    subscriptionInitialHistory: false,
    awaitInitialRoster: false,
    presenceUsers: [{ id: profile, self: true }],
    sessions: [current, row("agent:main:cached-only", markers.sidebar, Date.now() - 1)],
    methodResponses: {
      "chat.startup": {
        sessionId: current.sessionId,
        sessionInfo: current,
        messages: [
          {
            role: "assistant",
            content: markers.transcript,
            __openclaw: { id: "synthetic-reply", seq: 1 },
          },
        ],
        deltaCursor: `synthetic-cursor-${account}`,
        hasMore: false,
        metadata: { models: [] },
      },
    },
  };
}

async function storedAccount(args: {
  recordKey: string;
  profile: string;
  recoveryScope: string;
  sidebar: string;
  transcript: string;
  draft?: string;
}): Promise<boolean> {
  const record: unknown = JSON.parse(localStorage.getItem(args.recordKey) ?? "null");
  if (
    typeof record !== "object" ||
    record === null ||
    Reflect.get(record, "profileId") !== args.profile ||
    Reflect.get(record, "recoveryScope") !== args.recoveryScope ||
    Reflect.get(record, "authMethod") !== "device-token" ||
    typeof Reflect.get(record, "credential") !== "string" ||
    !Reflect.get(record, "credential") ||
    Reflect.get(record, "proxy")
  ) {
    return false;
  }
  const request = <T>(value: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      value.addEventListener("success", () => resolve(value.result), { once: true });
      value.addEventListener(
        "error",
        () => reject(value.error ?? new Error("IndexedDB request failed")),
        { once: true },
      );
    });
  const databases = await indexedDB.databases();
  const stores = [
    ["openclaw-chat-snapshots", "sidebarSnapshots", args.sidebar],
    ["openclaw-chat-snapshots", "snapshots", args.transcript],
    ["openclaw-control-ui", "composerDrafts", args.draft],
  ] as const;
  for (const [name, store, marker] of stores) {
    if (!marker) {
      continue;
    }
    if (!databases.some((database) => database.name === name)) {
      return false;
    }
    const database = await request(indexedDB.open(name));
    try {
      if (
        !database.objectStoreNames.contains(store) ||
        !JSON.stringify(
          await request(database.transaction(store).objectStore(store).getAll()),
        ).includes(marker)
      ) {
        return false;
      }
    } finally {
      database.close();
    }
  }
  return true;
}

async function installPaintObserver(page: Page): Promise<void> {
  await page.addInitScript((markers: string[]) => {
    const observation = { started: performance.now(), frames: 0, hits: [] as string[] };
    window.offlinePrivacyObservation = observation;
    const sample = () => {
      const inputs = Array.from(
        document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          "input, textarea, select",
        ),
        (element) => element.value,
      );
      const labels = Array.from(
        document.querySelectorAll("[title], [aria-label], [placeholder], [alt]"),
        (element) =>
          ["title", "aria-label", "placeholder", "alt"].map((name) => element.getAttribute(name)),
      ).flat();
      const text = [document.title, document.body?.textContent, ...inputs, ...labels].join(" ");
      for (const marker of markers) {
        if (text.includes(marker) && !observation.hits.includes(marker)) {
          observation.hits.push(marker);
        }
      }
    };
    new MutationObserver(sample).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    const frame = () => {
      sample();
      observation.frames += 1;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, Object.values(accountA));
}

async function paintObservation(page: Page) {
  await page.waitForFunction(() => (window.offlinePrivacyObservation?.frames ?? 0) >= 40);
  return page.evaluate(() => {
    const observation = window.offlinePrivacyObservation;
    if (!observation) {
      throw new Error("Offline privacy observation is unavailable");
    }
    return {
      ...observation,
      firstPaint: performance.getEntriesByType("paint")[0]?.startTime,
    };
  });
}

suite.define(() => {
  it.each(["sign-out", "switch"] as const)(
    "keeps the prior account private when reopening offline after %s",
    (action) =>
      suite.withPage(createControlUiE2eContextOptions(), async ({ context, page }) => {
        const baseUrl = suite.server.baseUrl;
        const chatUrl = controlUiSessionUrl(baseUrl, sessionKey);
        const recordKey = `openclaw.control.bootRecord.v1:${controlUiBundledGatewayUrl(baseUrl)}`;
        const assets = new Map<string, APIResponse>();
        let offline = false;
        const gateway = await installMockGateway(page, accountFixture("a"));
        await installPaintObserver(page);
        await page.route("**/*", async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== new URL(baseUrl).origin) {
            return route.abort();
          }
          if (offline) {
            const cached = assets.get(request.url());
            return cached
              ? route.fulfill({ response: cached })
              : route.abort("internetdisconnected");
          }
          if (request.isNavigationRequest() || url.pathname.startsWith("/assets/")) {
            const response = await route.fetch();
            if (response.ok()) {
              assets.set(request.url(), response);
            }
            return route.fulfill({ response });
          }
          return route.fallback();
        });
        await page.goto(chatUrl);
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        await page.locator(".chat-thread-inner").getByText(accountA.transcript).waitFor();
        await page.locator("openclaw-app-sidebar").getByText(accountA.sidebar).waitFor();
        await expect
          .poll(() =>
            page.evaluate(storedAccount, {
              recordKey,
              profile: "profile-a",
              recoveryScope: "e2e-recovery-scope",
              ...accountA,
              draft: undefined,
            }),
          )
          .toBe(true);
        await gateway.setOnline(false);
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
        );
        const editor = page.locator(composer);
        await editor.fill(accountA.queued);
        await editor.press("Enter");
        await page.locator(".chat-queue__item").getByText(accountA.queued).waitFor();
        await editor.fill(accountA.draft);
        await expect
          .poll(() =>
            page.evaluate(storedAccount, {
              recordKey,
              profile: "profile-a",
              recoveryScope: "e2e-recovery-scope",
              ...accountA,
            }),
          )
          .toBe(true);
        await page.waitForFunction(
          (queued) =>
            Object.keys(sessionStorage).some(
              (key) =>
                key.includes("chatComposer") && sessionStorage.getItem(key)?.includes(queued),
            ),
          accountA.queued,
        );

        const network = await context.newCDPSession(page);
        await network.send("Network.enable");
        await network.send("Network.emulateNetworkConditions", {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0,
        });
        offline = true;
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator(".chat-thread-inner").getByText(accountA.transcript).waitFor();
        await page.locator(".chat-queue__item").getByText(accountA.queued).waitFor();
        await expect.poll(() => editor.inputValue()).toBe(accountA.draft);
        expect((await paintObservation(page)).hits).toEqual(
          expect.arrayContaining(Object.values(accountA)),
        );

        const peer = await context.newPage();
        const peerGateway = await installMockGateway(
          peer,
          accountFixture(action === "switch" ? "b" : "a"),
        );
        await peer.goto(
          action === "switch"
            ? `${chatUrl}#bootstrapToken=synthetic`
            : `${baseUrl}settings/connection`,
        );
        await peerGateway.waitForRequest("connect");
        if (action === "switch") {
          await peer.evaluate(() => {
            const deliver = Reflect.get(WebSocket.prototype, "deliver");
            if (typeof deliver !== "function") {
              throw new Error("Mock Gateway delivery is unavailable");
            }
            Reflect.set(WebSocket.prototype, "deliver", function (this: WebSocket, frame: object) {
              const payload: unknown = Reflect.get(frame, "payload");
              if (typeof payload === "object" && payload !== null) {
                const auth: unknown = Reflect.get(payload, "auth");
                if (
                  Reflect.get(payload, "type") === "hello-ok" &&
                  typeof auth === "object" &&
                  auth !== null
                ) {
                  Reflect.set(auth, "recoveryScope", "synthetic-account-b");
                }
              }
              return Reflect.apply(deliver, this, [frame]);
            });
          });
        }
        await peerGateway.resolveDeferred("connect");
        await peer.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
        );
        if (action === "sign-out") {
          const forget = peer.getByRole("button", { name: "Forget this browser", exact: true });
          await forget.waitFor();
          await peerGateway.setOnline(false);
          await forget.click();
          await peer.getByRole("button", { name: "Forget", exact: true }).click();
          await peer.waitForFunction((key) => !localStorage.getItem(key), recordKey);
        } else {
          await expect
            .poll(() =>
              peer.evaluate(storedAccount, {
                recordKey,
                profile: "profile-b",
                recoveryScope: "synthetic-account-b",
                ...accountB,
              }),
            )
            .toBe(true);
        }
        await page.bringToFront();
        await page.reload({ waitUntil: "domcontentloaded" });
        if (action === "sign-out") {
          const boot = page.locator("#openclaw-boot-composer");
          await boot.waitFor({ state: "visible" });
          expect(await boot.inputValue()).toBe("");
        } else {
          await page.locator(".chat-thread-inner").getByText(accountB.transcript).waitFor();
          await page.locator("openclaw-app-sidebar").getByText(accountB.sidebar).waitFor();
          expect(await page.title()).toContain(accountB.title);
          await expect.poll(() => editor.inputValue()).toBe("");
        }
        const observed = await paintObservation(page);
        if (observed.firstPaint === undefined) {
          throw new Error("Expected a first paint while reopening offline");
        }
        expect(observed.started).toBeLessThanOrEqual(observed.firstPaint);
        expect(observed.hits).toEqual([]);
        expect(await page.evaluate(() => navigator.onLine)).toBe(false);
        expect(await gateway.getRequests("connect")).toEqual([]);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      }),
  );
});
