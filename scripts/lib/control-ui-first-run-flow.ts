import assert from "node:assert/strict";
import type { Page, WebSocket } from "playwright";

export type FirstRunMeasure = (
  name: string,
  action: () => Promise<unknown>,
  readySelector: string,
) => Promise<void>;

const wizard = ".model-setup-wizard";
const baseUrlInput = `${wizard} input[placeholder="https://api.example.com/v1"]`;
const keyMode = `${wizard} [role="group"][aria-label="How do you want to provide this API key?"]`;
const keyInput = `${wizard} input[type="password"][placeholder="API key"]`;
const compatibility = `${wizard} button[aria-label^="Endpoint compatibility"]`;
const modelChoices = `${wizard} [role="group"][aria-label="Model ID"]`;
const endpointInput = `${wizard} input[placeholder="custom"]`;
const aliasInput = `${wizard} input[placeholder="e.g. local, ollama"]`;
const imageChoice = `${wizard} .wizard-step__message + openclaw-modal-actions button`;
const composer = '.chat-pane-cache__pane--active textarea[aria-label="Chat composer"]';
const send = '.chat-pane-cache__pane--active button[aria-label="Send message"]';
const reply = ".chat-pane-cache__pane--active .chat-group.assistant .chat-text";

export type FirstRunRestartObservation =
  | { status: "not-required"; reason: "configured-handoff" }
  | {
      status: "observed";
      journeyStartedAtEpochMs: number;
      waitStartedAtMs: number;
      shutdownAtMs: number;
      disconnectedAtMs: number;
      gatewayUnavailableAtEpochMs: number;
      gatewayReadyAtEpochMs: number;
      reconnectedAtMs: number;
      composerReadyAtMs: number;
      waitMs: number;
      shutdownToHelloMs: number;
      initialBootId: string;
      reconnectedBootId: string;
      reason: string;
      restartExpectedMs: number;
      documentReplaced: boolean;
    };

export async function runControlUiFirstRunFlow(
  page: Page,
  options: {
    url: string;
    providerUrl: string;
    measure: FirstRunMeasure;
    waitForGatewayReady: () => Promise<{
      unavailableAtEpochMs: number;
      readyAtEpochMs: number;
    }>;
  },
): Promise<{
  onboarding: "apply-setup" | "configured-handoff";
  onboardingRestart: FirstRunRestartObservation;
  requestCounts: Record<string, number>;
}> {
  const { measure } = options;
  const journeyStartedAt = performance.now();
  const methods: string[] = [];
  type SocketFrame = { payload: string | Buffer };
  const observers = new Map<
    WebSocket,
    {
      sent: (frame: SocketFrame) => void;
      received: (frame: SocketFrame) => void;
      closed: () => void;
    }
  >();
  let initialBootId: string | undefined;
  let activatedModel: string | undefined;
  let restartRequired = false;
  let shutdown: { at: number; reason: string; restartExpectedMs: number } | undefined;
  let disconnectedAtMs: number | undefined;
  let gatewayReady:
    | Promise<{
        unavailableAtEpochMs: number;
        readyAtEpochMs: number;
      } | null>
    | undefined;
  let gatewayReadyError: unknown;
  let reconnected: { at: number; bootId: string } | undefined;
  let notifyRestart: (() => void) | undefined;
  const observeSocket = (socket: WebSocket) => {
    const sent = ({ payload }: SocketFrame) => {
      const frame: unknown = JSON.parse(payload.toString());
      if (
        frame &&
        typeof frame === "object" &&
        "type" in frame &&
        frame.type === "req" &&
        "method" in frame &&
        typeof frame.method === "string"
      ) {
        methods.push(frame.method);
      }
    };
    const received = ({ payload }: SocketFrame) => {
      const frame: unknown = JSON.parse(payload.toString());
      if (!frame || typeof frame !== "object" || !("payload" in frame)) {
        return;
      }
      const body = frame.payload;
      if (!body || typeof body !== "object") {
        return;
      }
      if (
        "modelActivation" in body &&
        body.modelActivation &&
        typeof body.modelActivation === "object" &&
        "modelRef" in body.modelActivation &&
        typeof body.modelActivation.modelRef === "string"
      ) {
        activatedModel = body.modelActivation.modelRef;
        restartRequired =
          "gatewayRestartRequired" in body.modelActivation &&
          body.modelActivation.gatewayRestartRequired === true;
      }
      if (
        "event" in frame &&
        frame.event === "shutdown" &&
        "reason" in body &&
        typeof body.reason === "string" &&
        "restartExpectedMs" in body &&
        typeof body.restartExpectedMs === "number"
      ) {
        shutdown = {
          at: performance.now() - journeyStartedAt,
          reason: body.reason,
          restartExpectedMs: body.restartExpectedMs,
        };
      } else if (
        "type" in body &&
        body.type === "hello-ok" &&
        "server" in body &&
        body.server &&
        typeof body.server === "object" &&
        "bootId" in body.server &&
        typeof body.server.bootId === "string"
      ) {
        const bootId = body.server.bootId;
        if (initialBootId === undefined) {
          initialBootId = bootId;
        } else if (shutdown && bootId !== initialBootId) {
          reconnected = { at: performance.now() - journeyStartedAt, bootId };
        }
      }
      notifyRestart?.();
    };
    const closed = () => {
      if (shutdown && !reconnected && disconnectedAtMs === undefined) {
        disconnectedAtMs = performance.now() - journeyStartedAt;
        gatewayReady = Promise.resolve()
          .then(() => options.waitForGatewayReady())
          .catch((error: unknown) => {
            gatewayReadyError = error;
            return null;
          });
      }
    };
    observers.set(socket, { sent, received, closed });
    socket.on("framesent", sent);
    socket.on("framereceived", received);
    socket.on("close", closed);
  };
  page.on("websocket", observeSocket);
  const submit = () =>
    page.locator(wizard).getByRole("button", { name: "Submit", exact: true }).click();
  const wait = (selector: string) =>
    page.waitForFunction(
      (target) => {
        const element = document.querySelector(target);
        if (!element || getComputedStyle(element).visibility === "hidden") {
          return false;
        }
        const bounds = element.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0;
      },
      selector,
      { polling: "raf" },
    );
  try {
    const catalog = "[data-models-catalog-search]";
    const choice = '.model-setup-discovery [data-auth-choice="custom-api-key"] button';
    await measure(
      "first-load",
      async () => {
        await page.goto(options.url, { waitUntil: "domcontentloaded" });
        await wait(catalog);
        const location = new URL(page.url());
        assert.equal(location.pathname, "/settings/model-providers");
        assert.equal(location.searchParams.get("firstRun"), "1");
        assert(methods.includes("openclaw.setup.detect"), "Fresh setup must use real detection");
        assert.deepEqual(
          methods.filter((method) =>
            /^openclaw\.setup\.(?:auto|verify|(?:auth|activate|prepare)\.start)$/u.test(method),
          ),
          [],
          "A fresh visit must not activate or verify a model without consent",
        );
        const nativeDiscovery = page.getByRole("checkbox", {
          name: "Show existing sessions",
          exact: true,
        });
        if (await nativeDiscovery.count()) {
          assert.equal(await nativeDiscovery.isChecked(), false);
        }
      },
      catalog,
    );
    const initialDocument = await page.evaluate(() => performance.timeOrigin);

    await measure(
      "provider-discovery-open",
      async () => {
        await page.locator("[data-models-catalog] [data-models-login-discover]").click();
        await wait(choice);
      },
      choice,
    );

    await measure(
      "provider-open",
      async () => {
        await page.locator(choice).click();
        await wait(baseUrlInput);
      },
      baseUrlInput,
    );
    await measure(
      "provider-endpoint",
      async () => {
        await page.locator(baseUrlInput).fill(`${options.providerUrl.replace(/\/$/u, "")}/v1`);
        await submit();
        await wait(keyMode);
      },
      `${keyMode} button:not([disabled])`,
    );
    await measure(
      "provider-key-storage",
      async () => {
        await page.locator(keyMode).getByRole("button", { name: "Paste API key now" }).click();
        await wait(keyInput);
      },
      keyInput,
    );
    await measure(
      "provider-key",
      async () => {
        await page.locator(keyInput).fill("synthetic-first-run-key");
        await submit();
        await wait(compatibility);
      },
      compatibility,
    );
    await measure(
      "provider-compatibility",
      async () => {
        await page.locator(compatibility).click();
        await page.getByRole("option", { name: /^OpenAI-compatible(?:\s|$)/u }).click();
        await page.locator(wizard).getByRole("button", { name: "Continue", exact: true }).click();
        await wait(modelChoices);
      },
      `${modelChoices} button:not([disabled])`,
    );
    await measure(
      "provider-model",
      async () => {
        await page
          .locator(modelChoices)
          .getByRole("button", { name: "synthetic-model", exact: true })
          .click();
        await wait(endpointInput);
      },
      endpointInput,
    );
    await measure(
      "provider-id",
      async () => {
        await page.locator(endpointInput).fill("synthetic-first-run");
        await submit();
        await wait(aliasInput);
      },
      aliasInput,
    );
    await measure(
      "provider-alias",
      async () => {
        await page.locator(aliasInput).fill("");
        await submit();
        await page
          .locator(wizard)
          .getByText("Does this model support image input?", { exact: true })
          .waitFor();
      },
      imageChoice,
    );
    const activationStartedAtMs = performance.now() - journeyStartedAt;
    await measure(
      "provider-verify-and-activate",
      async () => {
        await page.locator(wizard).getByRole("button", { name: "No", exact: true }).click();
        await wait(composer);
        assert.equal(new URL(page.url()).pathname, "/chat/main/dashboard/welcome");
        assert.ok(activatedModel, "The provider wizard must return a verified model activation");
        assert(methods.includes("openclaw.setup.welcome"), "Setup must open the saved welcome");
      },
      composer,
    );
    const onboarding = restartRequired || shutdown ? "apply-setup" : "configured-handoff";
    let onboardingRestart: FirstRunRestartObservation = {
      status: "not-required",
      reason: "configured-handoff",
    };
    if (onboarding === "apply-setup") {
      assert(initialBootId, "Fresh Gateway hello must identify its boot before setup");
      const waitStartedAtMs = activationStartedAtMs;
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          notifyRestart = undefined;
          page.off("close", closed);
        };
        const closed = () => {
          cleanup();
          reject(new Error("Page closed while observing the onboarding Gateway restart"));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error("Setup did not announce a restart and reconnect with a new boot ID"));
        }, 120_000);
        notifyRestart = () => {
          if (shutdown && reconnected) {
            cleanup();
            resolve();
          }
        };
        page.on("close", closed);
        notifyRestart();
      });
      assert(shutdown && reconnected && disconnectedAtMs !== undefined);
      await page.waitForFunction(
        () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
        undefined,
        { timeout: 120_000 },
      );
      await wait(`${composer}:not([disabled])`);
      const composerReadyAtMs = performance.now() - journeyStartedAt;
      assert(gatewayReady, "Gateway readiness probe did not start after socket close");
      const gatewayReadiness = await gatewayReady;
      if (gatewayReadyError !== undefined) {
        throw new Error("Gateway readiness probe failed after setup restart", {
          cause: gatewayReadyError,
        });
      }
      assert(gatewayReadiness !== null, "Gateway readiness probe did not observe recovery");
      onboardingRestart = {
        status: "observed",
        journeyStartedAtEpochMs: performance.timeOrigin + journeyStartedAt,
        waitStartedAtMs,
        shutdownAtMs: shutdown.at,
        disconnectedAtMs,
        gatewayUnavailableAtEpochMs: gatewayReadiness.unavailableAtEpochMs,
        gatewayReadyAtEpochMs: gatewayReadiness.readyAtEpochMs,
        reconnectedAtMs: reconnected.at,
        composerReadyAtMs,
        waitMs: composerReadyAtMs - waitStartedAtMs,
        shutdownToHelloMs: reconnected.at - shutdown.at,
        initialBootId,
        reconnectedBootId: reconnected.bootId,
        reason: shutdown.reason,
        restartExpectedMs: shutdown.restartExpectedMs,
        documentReplaced: (await page.evaluate(() => performance.timeOrigin)) !== initialDocument,
      };
    }
    const assistantPanel = "openclaw-assistant-panel .assistant-panel";
    const composerCoveredByAssistant = await page.locator(composer).evaluate((element) => {
      const panel = document.querySelector("openclaw-assistant-panel .assistant-panel");
      const rect = element.getBoundingClientRect();
      const target = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return panel !== null && target !== null && panel.contains(target);
    });
    if (composerCoveredByAssistant) {
      await measure(
        "mobile-assistant-close",
        async () => {
          await page
            .locator(assistantPanel)
            .getByRole("button", { name: "Close assistant sidebar", exact: true })
            .click();
          await page.locator(assistantPanel).waitFor({ state: "hidden" });
          await wait(`${composer}:not([disabled])`);
        },
        `body:not(:has(${assistantPanel}:not([hidden]))) ${composer}:not([disabled])`,
      );
    }
    await measure(
      "saved-welcome-reply",
      async () => {
        await page
          .locator(
            '.chat-pane-cache__pane--active .chat-group.assistant[data-chat-row-key]:not([data-chat-streaming="true"]):not(.chat-group--working) .chat-text',
          )
          .getByText("Synthetic first-run reply.", { exact: true })
          .waitFor();
        assert(
          methods.includes("openclaw.setup.welcome.start"),
          "The visible chat must start the saved welcome",
        );
      },
      `${reply} p`,
    );
    const assistantGroup = ".chat-pane-cache__pane--active .chat-group.assistant";
    for (const [name, message] of [
      ["first-message-reply", "Say hello in one short sentence."],
      ["second-message-reply", "Say hello again in one short sentence."],
      ["later-message-reply", "Say hello a third time in one short sentence."],
    ] as const) {
      const previousReplies = await page.locator(assistantGroup).evaluateAll((groups) =>
        groups.map((group) => {
          const key = group.getAttribute("data-chat-row-key");
          if (!key) {
            throw new Error("Assistant reply must have a transcript row key");
          }
          return key;
        }),
      );
      const nextReply = `${assistantGroup}:not([data-chat-streaming="true"]):not(.chat-group--working)${previousReplies.map((key) => `:not([data-chat-row-key=${JSON.stringify(key)}])`).join("")} .chat-text p`;
      const compose = async () => {
        await page.locator(composer).fill(message);
        await wait(`${send}:not([disabled])`);
      };
      if (name === "first-message-reply") {
        await measure("first-message-compose", compose, `${send}:not([disabled])`);
      } else {
        await compose();
      }
      await measure(
        name,
        async () => {
          await page.locator(send).click();
          await wait(nextReply);
          assert.equal(await page.locator(nextReply).textContent(), "Synthetic first-run reply.");
          await wait(`${composer}:not([disabled])`);
        },
        `body:has(${nextReply}) ${composer}:not([disabled])`,
      );
    }

    return {
      onboarding,
      onboardingRestart,
      requestCounts: Object.fromEntries(
        [...new Set(methods)].map((method) => [
          method,
          methods.filter((value) => value === method).length,
        ]),
      ),
    };
  } finally {
    page.off("websocket", observeSocket);
    for (const [socket, observer] of observers) {
      socket.off("framesent", observer.sent);
      socket.off("framereceived", observer.received);
      socket.off("close", observer.closed);
    }
  }
}
