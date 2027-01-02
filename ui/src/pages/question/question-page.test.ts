/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { i18n } from "../../i18n/index.ts";
import {
  createApplicationContextProvider,
  createApplicationGateway,
} from "../../test-helpers/application-context.ts";
import {
  createTestGatewayClient,
  type GatewayRequestHandler,
} from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { restorePropertyDescriptor } from "../../test-helpers/property-descriptor.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { questionPanelIn } from "../chat/components/chat-question-card.test-support.ts";
import "./question-page.tsx";

type QuestionPage = HTMLElementTagNameMap["openclaw-question-page"];
const answers = { answers: { audience: ["The design team"] } };
const reply = (id = "q1") => ({
  question: {
    id,
    status: "pending",
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    questions: [{ questionId: "audience", header: "To", question: id, options: [], isOther: true }],
  },
});

async function mount(request: GatewayRequestHandler) {
  const { gateway, publish } = createApplicationGateway();
  const update = (patch: Partial<ApplicationGatewaySnapshot>) =>
    publish({ ...gateway.snapshot, ...patch });
  update({
    client: createTestGatewayClient(request),
    phase: "connected",
    hello: gatewayHelloForMethods([], ["operator.questions"]),
  });
  const provider = createApplicationContextProvider({ gateway } as ApplicationContext);
  const page = document.createElement("openclaw-question-page");
  page.questionId = "q1";
  provider.append(page);
  document.body.append(provider);
  await settle(page);
  return { page, update };
}

async function settle(page: QuestionPage) {
  await Promise.resolve();
  await Promise.resolve();
  await page.updateComplete;
}

const retry = (page: QuestionPage) =>
  page.querySelector<HTMLButtonElement>(".approval-page__state .btn");
const panelButton = (page: QuestionPage, action: string) =>
  page.querySelector<HTMLButtonElement>(`.chat-question-panel__${action}`)!;

beforeEach(() => i18n.setLocale("en"));
afterEach(() => document.body.replaceChildren());

it("dismisses answered alerts when the standalone question page opens", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  const answered = {
    data: { ordinaryQuestion: true, url: "ask/q1", gatewayId: "gateway-a" },
    close: vi.fn(),
  };
  const finished = { data: {}, close: vi.fn() };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      getRegistration: async () => ({
        getNotifications: async () => [answered, finished],
        pushManager: {
          getSubscription: async () => ({ endpoint: "https://push.example.test/subscription" }),
        },
      }),
    }),
  });
  try {
    const { page } = await mount(async (method) =>
      method === "push.web.preferences.get"
        ? { gatewayId: "gateway-a" }
        : { question: { ...reply().question, status: "answered", answers } },
    );
    await waitForSolid(() => expect(page.textContent).toContain("Answered"));
    await vi.waitFor(() => expect(answered.close).toHaveBeenCalledOnce());
    expect(finished.close).not.toHaveBeenCalled();
    page.remove();
  } finally {
    restorePropertyDescriptor(navigator, "serviceWorker", original);
  }
});

it.each(["question", "outside"] as const)("restores only question focus (%s)", async (focusAt) => {
  const { page } = await mount(vi.fn().mockResolvedValue(reply()));
  await questionPanelIn(page);
  const input = page.querySelector("textarea")!;
  const outside = document.body.appendChild(document.createElement("button"));
  const target = focusAt === "question" ? input : outside;
  target.focus();

  page.questionId = "";
  await settle(page);
  await waitForSolid(() => {
    expect(input.isConnected).toBe(false);
    const next = focusAt === "question" ? page.querySelector("#question-page-title") : outside;
    expect(document.activeElement).toBe(next);
  });
  expect(page.textContent).toContain("Unavailable");
});

it("keeps focus on the collapsed standalone question", async () => {
  const { page } = await mount(vi.fn().mockResolvedValue(reply()));
  await questionPanelIn(page);
  const collapse = panelButton(page, "collapse");
  collapse.focus();
  collapse.click();
  await waitForSolid(() =>
    expect(document.activeElement).toBe(panelButton(page, "collapsed-button")),
  );
});

it("keeps safe form Markdown across fields and with the recorded answers", async () => {
  const message =
    'Move **draft.txt**? ![preview](https://example.org/p.png) <img src=x onerror="alert(1)">';
  const fields = [
    {
      questionId: "scope",
      header: "Scope",
      question: "Choose **scope**",
      presentation: "form",
      options: [{ label: "**One**" }],
    },
    {
      questionId: "decision",
      header: "Confirm",
      question: message,
      options: [{ label: "Allow" }, { label: "Decline" }],
    },
  ];
  const request = vi
    .fn()
    .mockResolvedValueOnce({ question: { ...reply().question, message, questions: fields } })
    .mockResolvedValueOnce({
      status: "answered",
      answers: { answers: { scope: ["**One**"], decision: ["Allow"] } },
    });
  const { page } = await mount(request);
  await questionPanelIn(page);
  const expectMessage = () => {
    expect(page.querySelector(".chat-question-message strong")?.textContent).toBe("draft.txt");
    expect(page.textContent?.match(/draft\.txt/g)).toHaveLength(1);
    expect(page.querySelector(".chat-question-message :is(img, [onerror], script)")).toBeNull();
  };
  await waitForSolid(expectMessage);
  expect(page.textContent).toMatch(/Move draft\.txt\?.*Choose scope/s);
  expect(page.querySelector(".chat-question-panel__prompt strong")?.textContent).toBe("scope");
  const first = page.querySelector<HTMLButtonElement>('[role="radio"]')!;
  expect(first.textContent).toContain("**One**");
  first.click();
  await waitForSolid(() =>
    expect(page.querySelector('[role="radio"]')?.textContent).toContain("Allow"),
  );
  expectMessage();
  page.querySelector<HTMLButtonElement>('[role="radio"]')!.click();
  await settle(page);
  panelButton(page, "advance").click();
  await waitForSolid(() =>
    expect(page.querySelector(".chat-question-summary")?.textContent).toContain("Allow"),
  );
  expectMessage();
});

it("recovers a failed reconnect lookup without losing the typed answer", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(reply())
    .mockRejectedValueOnce(new Error("temporary transport failure"))
    .mockResolvedValueOnce(reply())
    .mockResolvedValueOnce({ status: "answered", answers });
  const { page, update } = await mount(request);
  await questionPanelIn(page);
  const input = page.querySelector("textarea")!;
  input.value = "The design team";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));

  update({ phase: "reconnecting" });
  update({ phase: "connected" });
  await waitForSolid(() => expect(retry(page)?.textContent?.trim()).toBe("Retry"));
  retry(page)!.click();
  await settle(page);
  await questionPanelIn(page);
  expect(page.querySelector("textarea")?.value).toBe("The design team");
  panelButton(page, "advance").click();
  await waitForSolid(() => expect(page.textContent).toContain("Answered"));
  expect(page.querySelector(".chat-question-summary")?.textContent).toContain("The design team");
});

it.each(["coalesce", "retry-id", "retry-client"])("retires stale lookup (%s)", async (change) => {
  const retried = change !== "coalesce";
  const id = change === "retry-client" ? "q1" : "q2";
  const pending = createDeferred<unknown>();
  const request = vi.fn();
  if (retried) {
    request.mockRejectedValueOnce(new Error("temporary lookup failure"));
  }
  request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(reply(id));
  const { page, update } = await mount(request);
  if (retried) {
    await waitForSolid(() => expect(retry(page)?.textContent?.trim()).toBe("Retry"));
    retry(page)!.click();
  }
  await waitForSolid(() => {
    expect(page.querySelector("main")?.getAttribute("aria-busy")).toBe("true");
    expect(retry(page)).toBeNull();
    expect(document.title).toContain("Loading");
  });
  if (change !== "retry-client") {
    if (!retried) {
      page.questionId = "intermediate";
    }
    page.questionId = "q2";
  } else {
    update({ client: createTestGatewayClient(async () => reply(id)) });
  }
  await waitForSolid(() => expect(page.textContent).toContain(id));
  await questionPanelIn(page);
  expect(request).toHaveBeenCalledTimes(change === "retry-id" ? 3 : 2);
  expect(request.mock.calls.map(([, params]) => params)).toEqual(
    change === "retry-id"
      ? [{ id: "q1" }, { id: "q1" }, { id: "q2" }]
      : change === "coalesce"
        ? [{ id: "q1" }, { id: "q2" }]
        : [{ id: "q1" }, { id: "q1" }],
  );
  expect(page.querySelector("main")?.getAttribute("aria-busy")).toBe("false");
  pending.reject(new Error("old lookup failed"));
  await settle(page);
  expect(page.querySelector("textarea")).not.toBeNull();
  expect(retry(page)).toBeNull();
});

it("keeps confirmed missing questions unavailable without a retry", async () => {
  const error = new GatewayRequestError({
    code: "INVALID_REQUEST",
    message: "question not found",
    details: { reason: "QUESTION_NOT_FOUND" },
  });
  const { page } = await mount(vi.fn().mockRejectedValue(error));
  await waitForSolid(() => expect(page.textContent).toContain("Unavailable"));
  expect(retry(page)).toBeNull();
});
