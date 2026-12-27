import { expect, it, vi } from "vitest";
import { DEFAULT_AI_SNAPSHOT_MAX_CHARS, DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS } from "./constants.js";
import { BrowserActionError } from "./errors.js";
import { heldAction } from "./pw-tools-core.guard-test-support.js";
import * as harness from "./pw-tools-core.test-harness.js";

harness.installPwToolsCoreTestHooks();
const {
  getConsoleMessagesViaPlaywright: readConsole,
  getNetworkRequestsViaPlaywright: readRequests,
  getPageErrorsViaPlaywright: readErrors,
  getPageTextViaPlaywright: readText,
} = await import("./pw-tools-core.activity.js");
const target = { cdpPolicy: {}, cdpUrl: "http://127.0.0.1:18792" };
const session = harness.getPwToolsCoreSessionMocks();

function installTextPage(
  contents: Record<string, string>,
  overrides: { count?: () => Promise<number>; innerText?: () => Promise<string> } = {},
) {
  harness.setPwToolsCoreCurrentPage({
    locator: (selector: string) => ({
      first: () => ({
        count: async () => (selector in contents ? 1 : 0),
        innerText: async () =>
          contents[selector] ?? Promise.reject(new Error("Selector did not match an element")),
        ...overrides,
      }),
    }),
  });
}

it.each(["cancel", "timeout"])("settles a stalled selector probe on %s", async (reason) => {
  vi.useFakeTimers();
  const probe = heldAction<number>();
  const innerText = vi.fn(async () => "late text");
  installTextPage({}, { count: probe.run, innerText });
  const controller = new AbortController();
  const pending = readText({ ...target, signal: controller.signal });
  const outcome = pending.catch((error: unknown) => error);
  const rejected = expect(pending).rejects.toThrow(
    reason === "cancel"
      ? "cancel text"
      : /timed out after \d+ms while looking up the default text element/i,
  );
  try {
    await probe.started;
    if (reason === "cancel") {
      controller.abort(new Error("cancel text"));
    } else {
      await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    }
    await vi.advanceTimersByTimeAsync(0);
    await rejected;
    if (reason === "timeout") {
      expect(await outcome).not.toBeInstanceOf(BrowserActionError);
      expect(await outcome).toMatchObject({
        message: expect.stringContaining("sandbox browser is running"),
      });
    }
  } finally {
    probe.resolve(1);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
  expect(innerText).not.toHaveBeenCalled();
});

it.each([
  [".excerpt", undefined, "Selected", false],
  [undefined, 2, "Bo", true],
  [undefined, 3, "A😀", true],
  ["article", 2, "A", true],
  ["article", 3, "A😀", true],
  ["article", 4, "A😀B", false],
  ["main", DEFAULT_AI_SNAPSHOT_MAX_CHARS * 2, "x".repeat(DEFAULT_AI_SNAPSHOT_MAX_CHARS), true],
] as const)("extracts bounded text from %s (%s)", async (selector, maxChars, text, truncated) => {
  const contents = {
    ".excerpt": "Selected",
    article: "A😀B",
    main: "x".repeat(DEFAULT_AI_SNAPSHOT_MAX_CHARS + 1),
  };
  installTextPage(selector || maxChars === 3 ? contents : { body: "Body" });
  expect(await readText({ ...target, selector, maxChars })).toEqual({ text, truncated });
});

it("reports a missing selector locator timeout as an extraction failure", async () => {
  const timeoutError = new Error("locator.innerText: Timeout 20000ms exceeded.");
  timeoutError.name = "TimeoutError";
  installTextPage(
    {},
    {
      innerText: async () => {
        throw timeoutError;
      },
    },
  );
  const error = await readText({ ...target, selector: "#absent" }).catch(
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(BrowserActionError);
  expect(error).toMatchObject({
    code: "ACT_OPERATION_FAILED",
    message: expect.stringContaining('waiting for selector "#absent"'),
  });
  expect(error).toMatchObject({
    message: expect.stringContaining("Take a fresh snapshot or try another selector"),
  });
});

it.each([
  [
    "#timeout{",
    'locator.innerText: Unsupported token "{" while parsing css selector "#timeout{". ' +
      "Did you mean to CSS.escape it?",
  ],
  [
    "123, #timeout",
    'locator.innerText: Error while parsing css selector "123, #timeout". ' +
      "Did you mean to CSS.escape it?",
  ],
  [
    "css=123, #timeout",
    'locator.innerText: Error while parsing css selector "123, #timeout". ' +
      "Did you mean to CSS.escape it?",
  ],
  [
    "123,\n#timeout",
    'locator.innerText: Error while parsing css selector "123,\n#timeout". ' +
      "Did you mean to CSS.escape it?",
  ],
])("returns a selector syntax error for %s as a coded input error", async (selector, detail) => {
  const syntaxError = new Error(`${detail}\nCall log:\n  - waiting for ${selector} >> nth=0`);
  installTextPage(
    {},
    {
      innerText: async () => {
        throw syntaxError;
      },
    },
  );
  const error = await readText({ ...target, selector }).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(BrowserActionError);
  expect(error).toMatchObject({
    code: "ACT_OPERATION_FAILED",
    message:
      `Invalid selector ${JSON.stringify(selector)}: ${detail.replaceAll("\n", " ")} Fix the ` +
      "selector syntax or take a fresh snapshot to pick another selector.",
  });
});

it("does not reclassify a crashed tab whose call log echoes the selector", async () => {
  const crashError = new Error(
    'locator.innerText: Target crashed\nCall log:\n  - waiting for p[title="while parsing selector"] >> nth=0',
  );
  installTextPage(
    {},
    {
      innerText: async () => {
        throw crashError;
      },
    },
  );
  const error = await readText({
    ...target,
    selector: 'p[title="while parsing selector"]',
  }).catch((caught: unknown) => caught);
  expect(error).toBe(crashError);
  expect(error).not.toBeInstanceOf(BrowserActionError);
});

it("blames a stalled Playwright attach on the browser, not the selector", async () => {
  vi.useFakeTimers();
  const attach = heldAction<never>();
  session.getPageForTargetId.mockImplementationOnce(() => attach.run());
  const pending = readText({ ...target, selector: "#absent" });
  const outcome = pending.catch((error: unknown) => error);
  try {
    await attach.started;
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    const error = await outcome;
    expect(error).not.toBeInstanceOf(BrowserActionError);
    expect(error).toMatchObject({
      message: expect.stringContaining("while attaching to the browser page"),
    });
    expect(error).toMatchObject({
      message: expect.stringContaining("sandbox browser is running"),
    });
    expect((error as Error).message).not.toContain("waiting for selector");
  } finally {
    attach.resolve(undefined as never);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
});

it("blames a stalled final document check on that check, not the selector", async () => {
  vi.useFakeTimers();
  let frameTreeReads = 0;
  const finalCheck = heldAction<never>();
  harness.setPwToolsCoreCurrentPage({
    context: () => ({
      newCDPSession: async () => ({
        send: async (method: string) => {
          if (method !== "Page.getFrameTree") {
            return {};
          }
          frameTreeReads += 1;
          if (frameTreeReads > 1) {
            return await finalCheck.run();
          }
          return {
            frameTree: {
              frame: { id: "1", loaderId: "loader-1", url: "https://example.com/" },
            },
          };
        },
        detach: async () => {},
      }),
    }),
    locator: () => ({
      first: () => ({
        innerText: async () => "Loaded text",
      }),
    }),
  });
  const pending = readText({
    ...target,
    selector: "p",
    assertCurrentUrlAllowed: async () => {},
  });
  const outcome = pending.catch((error: unknown) => error);
  try {
    await finalCheck.started;
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    const error = await outcome;
    expect(error).not.toBeInstanceOf(BrowserActionError);
    expect(error).toMatchObject({
      message: expect.stringContaining("while checking the current document"),
    });
    expect((error as Error).message).not.toContain("waiting for selector");
  } finally {
    finalCheck.resolve(undefined as never);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
});

it("rejects text the locator read from a document that replaced the page", async () => {
  const mainFrame = {};
  const listeners: Array<(frame: object) => void> = [];
  harness.setPwToolsCoreCurrentPage({
    mainFrame: () => mainFrame,
    on: (_event: string, listener: (frame: object) => void) => listeners.push(listener),
    locator: () => ({
      first: () => ({
        innerText: async () => {
          for (const listener of listeners) {
            listener(mainFrame);
          }
          return "Next page";
        },
      }),
    }),
  });
  await expect(readText({ ...target, selector: "#total" })).rejects.toThrow(/Frame changed/);
});

it("filters by URL or resource type and clears the full network buffer", async () => {
  harness.setPwToolsCoreCurrentPage({});
  const byUrl = { id: "1", url: "https://x/fetch", resourceType: "document" };
  const byType = { id: "2", url: "https://x/api", resourceType: "fetch" };
  const requests = [byUrl, byType, { id: "3", url: "https://x/logo", resourceType: "image" }];
  const state = {
    ...session.ensurePageState(),
    readNetworkRequests: vi.fn(() =>
      requests.map((request) => Object.assign({}, request, { observationSource: ["about:blank"] })),
    ),
  };
  session.ensurePageState.mockReturnValueOnce(state);
  expect(await readRequests({ ...target, filter: "fetch", clear: true })).toEqual({
    requests: [byUrl, byType],
  });
  expect(state.readNetworkRequests).toHaveBeenCalledWith(true);
});

it("treats warn as warning priority", async () => {
  harness.setPwToolsCoreCurrentPage({});
  session.ensurePageState.mockReturnValueOnce({
    ...session.ensurePageState(),
    console: ["error", "warning", "info"].map((type) => ({
      type,
      text: type,
      timestamp: "1",
      observationSource: ["about:blank"],
    })),
  });
  const messages = await readConsole({ ...target, level: "warn" });
  expect(messages.map((message) => message.type)).toEqual(["error", "warning"]);
});

it("admits retained activity by its source and strips internal provenance", async () => {
  harness.setPwToolsCoreCurrentPage({});
  const allowed = { observationSource: ["https://93.184.215.14"] };
  const denied = { observationSource: ["http://127.0.0.1:8080"] };
  const state = {
    ...session.ensurePageState(),
    console: [
      { type: "log", text: "allowed", timestamp: "1", ...allowed },
      { type: "log", text: "denied", timestamp: "2", ...denied },
      { type: "log", text: "unknown", timestamp: "3" },
    ],
    errors: [
      { message: "allowed error", timestamp: "1", ...allowed },
      { message: "denied error", timestamp: "2", ...denied },
    ],
    readNetworkRequests: () => [
      { id: "1", url: "http://127.0.0.1/allowed-page-fetch", ...allowed },
      { id: "2", url: "https://93.184.215.14/denied-page-fetch", ...denied },
    ],
  };
  session.ensurePageState.mockReturnValue(state);
  expect(await readConsole(target)).toEqual([{ type: "log", text: "allowed", timestamp: "1" }]);
  expect(await readErrors({ ...target, clear: true })).toEqual({
    errors: [{ message: "allowed error", timestamp: "1" }],
  });
  expect(state.errors).toEqual([]);
  expect(await readRequests(target)).toEqual({
    requests: [{ id: "1", url: "http://127.0.0.1/allowed-page-fetch" }],
  });
  expect(
    await readConsole({ ...target, ssrfPolicy: { dangerouslyAllowPrivateNetwork: true } }),
  ).toEqual([
    { type: "log", text: "allowed", timestamp: "1" },
    { type: "log", text: "denied", timestamp: "2" },
  ]);
});
