/* @vitest-environment jsdom */

import { createComponent, createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { capability, loginOption } from "../../test-helpers/model-providers.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { loginHarness } from "./model-providers-page.login.test-support.ts";
import {
  appendPage,
  createAuthStatus,
  createEmptyModelProvidersRouteData,
  type ModelProvidersPageTestElement,
  submitCredential,
  unmountPage,
} from "./model-providers-page.test-support.tsx";
import { ModelProvidersPage } from "./model-providers-page.tsx";
import type { ModelProvidersRouteData } from "./route.ts";

useMockCleanup({ clearBody: true });

const question = "[data-models-how-to-start]";
const catalogProvider = (id: string) => `[data-models-catalog-provider="account:${id}"]`;

function startHarness() {
  vi.spyOn(window, "open").mockReturnValue(null);
  const harness = loginHarness({
    capabilities: [
      capability("example", {
        apiKeySupported: true,
        quickApiKeySetup: true,
        loginOptions: [
          loginOption("example/browser", "example", "Example sign-in", "oauth", { featured: true }),
        ],
        freeStart: loginOption("example/free", "example", "Example free models", "oauth", {
          free: true,
        }),
      }),
      capability("plan", {
        loginOptions: [
          loginOption("plan/browser", "plan", "Plan sign-in", "oauth", { featured: true }),
        ],
      }),
    ],
  });
  const { request } = harness;
  const originalRequest = request.getMockImplementation()!;
  let saved: string | undefined;
  let refused = false;
  request.mockImplementation(async (method, ...args) => {
    if (method === "config.get") {
      return { config: { agents: { defaults: {} } }, hash: "hash", valid: true };
    }
    if (method === "openclaw.setup.detect" || method === "openclaw.setup.options") {
      return {
        candidates:
          saved && method === "openclaw.setup.detect"
            ? [
                {
                  kind: `saved-auth:${encodeURIComponent(saved)}`,
                  label: "Saved Example free models sign-in",
                  detail: "Verify this saved sign-in to use it.",
                  modelRef: "example/free",
                  recommended: false,
                  credentials: !refused,
                },
              ]
            : [],
        unavailableCandidates: [],
        manualProviders: [],
        authOptions: [],
        recommendedInstalls: [],
        workspace: "/tmp/fixture-workspace",
        setupComplete: false,
      };
    }
    const response = await originalRequest(method, ...args);
    return method === "models.authStatus" && saved
      ? {
          ...(response as ModelAuthStatusResult),
          providers: createAuthStatus([
            {
              provider: "example",
              displayName: "Example provider",
              profiles: [{ profileId: saved, type: "api_key", status: "ok" }],
            },
          ]).providers,
        }
      : response;
  });
  const logins = () =>
    (request.mock.calls as unknown[][])
      .filter(([method]) => method === "models.authLogin")
      .map(([, params]) => params);
  return {
    ...harness,
    logins,
    saveAccount: (signInRefused = false) => {
      saved = "example:setup-1";
      refused = signInRefused;
    },
  };
}

async function clickAnswer(root: Pick<ParentNode, "querySelectorAll">, answer: string) {
  const row = () =>
    [...root.querySelectorAll<HTMLElement>(`${question} button`)].find((button) =>
      button.textContent?.includes(answer),
    );
  await waitForSolid(() => expect(row()?.matches(":enabled")).toBe(true));
  row()!.click();
}

async function answerQuestion(page: ModelProvidersPageTestElement, answer: string) {
  await clickAnswer(page, answer);
  await page.updateComplete;
}

it("keeps the initial loading state until the agent's saved model is known", async () => {
  const { context, request } = startHarness();
  const config = Promise.withResolvers<void>();
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, ...args) => {
    if (method === "config.get") {
      await config.promise;
      return {
        config: { agents: { entries: { writer: { model: { primary: "example/existing" } } } } },
        hash: "configured",
        valid: true,
      };
    }
    return original(method, ...args);
  });
  const page = appendPage(context);
  const add = () => page.querySelector<HTMLButtonElement>("[data-models-add-provider]");
  try {
    await waitForSolid(() =>
      expect(page.view.props.authStatus?.providerCapabilities).toHaveLength(2),
    );
    await page.updateComplete;
    expect(page.querySelector(question)).toBeNull();
    expect(add()).toBeNull();
    expect(page.querySelector(".model-providers__loading")).not.toBeNull();
    config.resolve();
    await waitForSolid(() => expect(add()?.disabled).toBe(false));
    expect(page.view.props.agentModelRef).toBe("example/existing");
    expect(page.querySelector(question)).toBeNull();
    expect(page.querySelector(".model-providers__loading")).toBeNull();
  } finally {
    config.resolve();
    unmountPage(page);
  }
});

it("asks how to start before listing providers, and lets the person change the answer", async () => {
  const page = appendPage(startHarness().context);
  try {
    await waitForSolid(() => expect(page.querySelector(question)).not.toBeNull());
    expect(page.querySelector(catalogProvider("example"))).toBeNull();
    expect(page.querySelector(question)?.textContent).toContain("daily limit");

    await answerQuestion(page, "I have an API key");
    await waitForSolid(() =>
      expect(
        page.querySelector(catalogProvider("example")),
        page.renderRoot.textContent ?? "",
      ).not.toBeNull(),
    );
    expect(page.querySelector(catalogProvider("plan"))).toBeNull();

    page.querySelector<HTMLElement>("[data-models-start-back]")!.click();
    await waitForSolid(() => expect(page.querySelector(question)).not.toBeNull());

    await answerQuestion(page, "Yes, use my subscription");
    await waitForSolid(() => expect(page.querySelector(catalogProvider("plan"))).not.toBeNull());
  } finally {
    unmountPage(page);
  }
});

it("asks again after a saved free sign-in fails its first reply, and retries directly", async () => {
  const { context, answer, logins, saveAccount } = startHarness();
  const page = appendPage(context);
  const freeSignIn = expect.objectContaining({ authChoice: "example/free", selectModel: true });
  try {
    await answerQuestion(page, "No, start free");
    await waitForSolid(() => expect(logins()).toEqual([freeSignIn]));
    await waitForSolid(() => expect(page.querySelector(".wizard-step__form")).not.toBeNull());
    await submitCredential(page);
    saveAccount();
    answer.resolve({
      done: true,
      status: "error",
      error: "Your sign-in is saved. The model check failed.",
      activationRejection: { disposition: "rejected-before-promotion", status: "rate_limit" },
    });
    await waitForSolid(() =>
      expect(page.querySelector(".model-setup-wizard")?.textContent).toContain(
        "The model check failed.",
      ),
    );
    expect(page.querySelector(".model-provider-flow__breadcrumbs button")).toBeNull();
    page.querySelector<HTMLElement>('.model-setup-wizard button[aria-label="Close"]')!.click();
    await waitForSolid(() => expect(page.querySelector(".model-setup-wizard")).toBeNull());

    await answerQuestion(page, "No, start free");
    await waitForSolid(() => expect(logins()).toEqual([freeSignIn, freeSignIn]));
  } finally {
    unmountPage(page);
  }
});

it.each([
  ["named", "Example Free", true],
  ["not named yet", undefined, true],
  ["missing from the model list", "Example Free", false],
])("offers a chat with the free model it verified (%s)", async (_case, modelName, listed) => {
  const { context, request, answer } = startHarness();
  const originalRequest = request.getMockImplementation()!;
  // Some providers list model IDs that already start with the provider's own name.
  const model = (id: string, name: string, recommended = false) => ({
    provider: "example",
    id: `example/${id}`,
    name,
    available: true,
    recommended,
    agentRuntime: { id: "openclaw", source: "model" },
  });
  let signedIn = false;
  request.mockImplementation(async (method, ...args) =>
    method === "models.list" && signedIn
      ? {
          models: [
            model("auto", "Example Auto", true),
            ...(listed ? [model("free", "Example Free")] : []),
          ],
        }
      : originalRequest(method, ...args),
  );
  const create = vi.fn(async () => null);
  Object.assign(context, { sessions: { create, state: {} } });
  const page = appendPage(context);
  const startChat = () => page.querySelector<HTMLButtonElement>("[data-login-start-chat]");
  try {
    await answerQuestion(page, "No, start free");
    await waitForSolid(() => expect(page.querySelector(".wizard-step__form")).not.toBeNull());
    await submitCredential(page);
    signedIn = true;
    answer.resolve({
      done: true,
      status: "done",
      modelActivation: { modelRef: "example/free", ...(modelName ? { modelName } : {}) },
    });
    // The picker appears beside the chat button once the model list has loaded.
    await waitForSolid(() =>
      expect(page.querySelector(".model-setup-wizard__success .model-picker")).not.toBeNull(),
    );
    expect(startChat()?.textContent).toBe("Start a new chat with Example Free");
    startChat()!.click();
    await waitForSolid(() =>
      expect(create).toHaveBeenCalledWith(
        // With a fixed runtime the Gateway only accepts the full catalog ID.
        listed
          ? { agentId: "writer", model: "example/example/free", agentRuntime: "openclaw" }
          : { agentId: "writer", model: "example/free" },
        { signal: expect.any(AbortSignal) },
      ),
    );
  } finally {
    unmountPage(page);
  }
});

function mountFirstRunPage(context: ApplicationContext) {
  const previousUrl = window.location.href;
  window.history.replaceState(null, "", "/settings/model-providers?firstRun=1");
  const [routeData, setRouteData] = createSignal<ModelProvidersRouteData>();
  const container = document.body.appendChild(document.createElement("div"));
  const view = mountSolid(
    () =>
      createComponent(ApplicationProvider, {
        value: context,
        host: container,
        get children() {
          return createComponent(ModelProvidersPage, {
            get routeData() {
              return routeData();
            },
          });
        },
      }),
    { container },
  );
  return {
    container,
    load: () => {
      setRouteData({ ...createEmptyModelProvidersRouteData(context), firstRun: true });
      flush();
    },
    unmount: () => {
      view.unmount();
      window.history.replaceState(null, "", previousUrl);
    },
  };
}

it("keeps the first-run page in place when its data arrives", async () => {
  const { container, load, unmount } = mountFirstRunPage(startHarness().context);
  try {
    const content = () =>
      container.querySelector("openclaw-model-providers-page")!.firstElementChild;
    await waitForSolid(() => expect(content()).not.toBeNull());
    const before = content();
    load();
    await waitForSolid(() => expect(container.querySelector(question)).not.toBeNull());
    expect(content()).toBe(before);
  } finally {
    unmount();
  }
});

it.each([
  ["asks once nothing is found", undefined],
  ["asks when an installed tool has no sign-in", false],
  ["skips the question when AI is found", true],
])("waits for the search for AI before asking: %s", async (_case, credentials) => {
  const { context, request } = startHarness();
  context.gateway.snapshot.hello!.features!.methods!.push("openclaw.setup.detect");
  const originalRequest = request.getMockImplementation()!;
  const search = Promise.withResolvers<void>();
  request.mockImplementation(async (method, ...args) => {
    const response = await originalRequest(method, ...args);
    if (method !== "openclaw.setup.detect") {
      return response;
    }
    await search.promise;
    return credentials !== undefined
      ? {
          ...(response as object),
          candidates: [
            {
              kind: "codex-cli",
              label: "Codex",
              detail: "installed; login status unverified",
              modelRef: "openai/fixture",
              recommended: false,
              credentials,
            },
          ],
        }
      : response;
  });
  const { container, load, unmount } = mountFirstRunPage(context);
  try {
    load();
    await waitForSolid(() =>
      expect(request.mock.calls.map(([method]) => method)).toContain("openclaw.setup.detect"),
    );
    await waitForSolid(() =>
      expect(request.mock.calls.map(([method]) => method)).toContain("models.authStatus"),
    );
    flush();
    expect(container.querySelector(question)).toBeNull();
    expect(container.querySelector(".model-providers__loading")).not.toBeNull();
    expect(container.querySelector(catalogProvider("example"))).toBeNull();

    search.resolve();
    await waitForSolid(() =>
      expect(
        container.querySelector(credentials ? "[data-models-add-provider]" : question),
      ).not.toBeNull(),
    );
    expect(container.querySelector(question) === null).toBe(credentials === true);
    if (credentials) {
      container.querySelector<HTMLButtonElement>("[data-models-add-provider]")!.click();
      await waitForSolid(() =>
        expect(container.querySelector(catalogProvider("example"))).not.toBeNull(),
      );
    }
  } finally {
    unmount();
  }
});

it.each(["I have an API key", "Yes, use my subscription"])(
  "can browse local runtimes from %s and return to the original choices",
  async (answer) => {
    const { context, request } = startHarness();
    context.gateway.snapshot.hello!.features!.methods!.push(
      "openclaw.setup.detect",
      "openclaw.setup.prepare.start",
    );
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (method, ...args) => {
      const response = await original(method, ...args);
      return method === "openclaw.setup.detect"
        ? {
            ...(response as object),
            prepareOptions: [{ id: "llama-app", brandId: "llama-app", label: "Llama.app" }],
          }
        : response;
    });
    const { container, load, unmount } = mountFirstRunPage(context);
    try {
      load();
      await clickAnswer(container, answer);
      const provider = () => container.querySelector(catalogProvider("example"));
      const runtime = () => container.querySelector('[data-prepare-choice="llama-app"]');
      const tab = (name: string) =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('[data-models-catalog] [role="tab"]'),
        ).find((t) => t.textContent === name)!;
      await waitForSolid(() => expect(provider()).not.toBeNull());
      expect(runtime()).toBeNull();
      tab("Local models").click();
      await waitForSolid(() => expect(runtime()).not.toBeNull());
      expect(container.querySelector("[data-models-catalog]")?.textContent).not.toContain(
        "Sign in with the account you pay for",
      );
      expect(provider()).toBeNull();
      tab("All providers").click();
      await waitForSolid(() => expect(provider()).not.toBeNull());
      expect(runtime()).toBeNull();
      expect(Boolean(container.querySelector(catalogProvider("plan")))).toBe(
        answer.startsWith("Yes"),
      );
    } finally {
      unmount();
    }
  },
);

it("does not repeat the free sign-in among the local models", async () => {
  const { context, request } = startHarness();
  context.gateway.snapshot.hello!.features!.methods!.push("openclaw.setup.detect");
  const originalRequest = request.getMockImplementation()!;
  request.mockImplementation(async (method, ...args) => {
    const response = await originalRequest(method, ...args);
    return method === "openclaw.setup.detect"
      ? {
          ...(response as object),
          authOptions: [
            {
              id: "free",
              label: "Example free models",
              kind: "oauth",
              featured: true,
              free: true,
            },
            {
              id: "other",
              brandId: "ollama",
              label: "Example other setup",
              kind: "oauth",
              featured: true,
            },
          ],
        }
      : response;
  });
  const { container, load, unmount } = mountFirstRunPage(context);
  try {
    load();
    await waitForSolid(() => expect(container.querySelector(question)).not.toBeNull());
    await clickAnswer(container, "Run a model on this computer");
    // The local models open above the question, so closing them returns to it.
    const localModels = () => container.querySelector("[data-models-catalog]")?.textContent;
    await waitForSolid(() => expect(localModels()).toContain("Example other setup"));
    expect(localModels()).not.toContain("Example free models");
    expect(
      container.querySelector('[data-models-catalog] [role="tab"][aria-selected="true"]')
        ?.textContent,
    ).toBe("Local models");
    expect(container.querySelector(catalogProvider("plan"))).toBeNull();
    expect(container.querySelector(question)).not.toBeNull();
  } finally {
    unmount();
  }
});

it("offers a saved sign-in after a reload instead of asking again", async () => {
  const { context, logins, saveAccount } = startHarness();
  context.gateway.snapshot.hello!.features!.methods!.push("openclaw.setup.detect");
  saveAccount();
  const { container, load, unmount } = mountFirstRunPage(context);
  try {
    load();
    await waitForSolid(() =>
      expect(
        container.querySelector('[data-candidate-kind^="saved-auth:"]')?.textContent,
      ).toContain("example/free"),
    );
    expect(container.querySelector(question)).toBeNull();
    container.querySelector<HTMLButtonElement>("[data-models-add-provider]")!.click();
    await waitForSolid(() =>
      expect(container.querySelector(catalogProvider("plan"))).not.toBeNull(),
    );
    expect(logins()).toEqual([]);
  } finally {
    unmount();
  }
});

it("asks again after a reload when the saved free sign-in was refused", async () => {
  const { context, logins, saveAccount } = startHarness();
  context.gateway.snapshot.hello!.features!.methods!.push("openclaw.setup.detect");
  saveAccount(true);
  const { container, load, unmount } = mountFirstRunPage(context);
  try {
    load();
    await waitForSolid(() => expect(container.querySelector(question)).not.toBeNull());
    await clickAnswer(container, "No, start free");
    await waitForSolid(() =>
      expect(logins()).toEqual([expect.objectContaining({ authChoice: "example/free" })]),
    );
  } finally {
    unmount();
  }
});
