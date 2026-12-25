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
  overrides: {
    count?: () => Promise<number>;
    innerText?: (opts?: { timeout?: number; signal?: AbortSignal }) => Promise<string>;
  } = {},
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
  const rejected = expect(pending).rejects.toThrow(
    reason === "cancel"
      ? "cancel text"
      : /timed out after 20000ms\. Run a new snapshot to see current page elements, or try a different selector\./,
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

it("reports an unmatched text selector as a structured operation failure", async () => {
  installTextPage(
    {},
    {
      innerText: async () => {
        throw new Error(
          "locator.innerText: Timeout 20000ms exceeded.\nCall log:\n  - waiting for locator('#absent')",
        );
      },
    },
  );

  await expect(readText({ ...target, selector: "#absent" })).rejects.toMatchObject({
    name: "BrowserActionError",
    message:
      'Element "#absent" not found or not visible. Run a new snapshot to see current page elements.',
  });
  await expect(readText({ ...target, selector: "#absent" })).rejects.toBeInstanceOf(
    BrowserActionError,
  );
});

it.each(["article", "main"] as const)(
  "names the implicitly selected %s locator in extraction failures",
  async (selected) => {
    installTextPage(
      { [selected]: "Selected" },
      {
        innerText: async () => {
          throw new Error(
            `locator.innerText: Timeout 20000ms exceeded.\nCall log:\n  - waiting for locator('${selected}')`,
          );
        },
      },
    );

    await expect(readText(target)).rejects.toThrow(
      `Element "${selected}" not found or not visible.`,
    );
  },
);

it("keeps connection guidance when the deadline fires before the browser page attaches", async () => {
  vi.useFakeTimers();
  const attach = heldAction<Awaited<ReturnType<typeof session.getPageForTargetId>>>();
  const innerText = vi.fn(async () => "late text");
  const mainFrame = {};
  const page = {
    mainFrame: () => mainFrame,
    on: vi.fn(),
    off: vi.fn(),
    locator: () => ({ first: () => ({ innerText }) }),
  };
  session.getPageForTargetId.mockImplementationOnce(async () => await attach.run());
  const pending = readText(target);
  const assertion = expect(pending).rejects.toMatchObject({
    name: "Error",
    message: "Page text extraction timed out after 20000ms",
  });
  try {
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
    attach.resolve(page);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
  expect(innerText).not.toHaveBeenCalled();
});

it("preserves the profile attach hint when the deadline fires before the browser page attaches", async () => {
  vi.useFakeTimers();
  const attach = heldAction<Awaited<ReturnType<typeof session.getPageForTargetId>>>();
  const hint =
    "The browser profile is external to OpenClaw; make sure its browser/CDP endpoint " +
    "is running and reachable. Restarting the OpenClaw gateway will not launch it.";
  session.getPageForTargetId.mockImplementationOnce(async () => await attach.run());
  const pending = readText({ ...target, attachTimeoutHint: hint });
  const assertion = expect(pending).rejects.toMatchObject({
    name: "Error",
    message: `Page text extraction timed out after 20000ms. ${hint}`,
  });
  try {
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
    attach.resolve({
      mainFrame: () => ({}),
      locator: () => ({ first: () => ({ innerText: async () => "late text" }) }),
    } as never);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
});

it("keeps selector advice instead of the attach hint after the page attaches", async () => {
  vi.useFakeTimers();
  installTextPage(
    {},
    {
      innerText: (opts) =>
        new Promise<string>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                new DOMException(
                  "Page text extraction timed out after 20000ms. " +
                    "Run a new snapshot to see current page elements, or try a different selector.",
                  "AbortError",
                ),
              ),
            { once: true },
          );
        }),
    },
  );
  const pending = readText({
    ...target,
    selector: "#absent",
    attachTimeoutHint: "The browser profile is external to OpenClaw.",
  });
  const assertion = expect(pending).rejects.toMatchObject({
    name: "BrowserActionError",
    message:
      "Page text extraction timed out after 20000ms. " +
      "Run a new snapshot to see current page elements, or try a different selector.",
  });
  try {
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
    await pending.catch(() => {});
    vi.useRealTimers();
  }
  await expect(pending).rejects.not.toThrow(/external to OpenClaw/);
});

it("uses the abort-backed extraction deadline as the single locator timer", async () => {
  vi.useFakeTimers();
  const innerText = vi.fn(async (opts?: { timeout?: number; signal?: AbortSignal }) => {
    await new Promise<void>((_resolve, reject) => {
      opts?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException(String(opts.signal?.reason ?? "aborted"), "AbortError")),
        { once: true },
      );
    });
    return "unreachable";
  });
  installTextPage({}, { innerText });
  const pending = readText({ ...target, selector: "#absent" });
  const assertion = expect(pending).rejects.toThrow(/timed out after 20000ms/);
  try {
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
    await pending.catch(() => {});
    vi.useRealTimers();
  }
  expect(innerText).toHaveBeenCalledWith(expect.objectContaining({ timeout: 0 }));
});

function stallingCdpPage(frameTree: (call: number) => Promise<unknown>) {
  let calls = 0;
  const cdpSession = {
    send: vi.fn(async () => await frameTree(++calls)),
    detach: vi.fn(async () => {}),
  };
  return {
    context: () => ({ newCDPSession: async () => cdpSession }),
    locator: () => ({ first: () => ({ innerText: async () => "Read text" }) }),
  };
}

it("reports a stalled document check without selector advice", async () => {
  vi.useFakeTimers();
  const frameTree = heldAction<unknown>();
  harness.setPwToolsCoreCurrentPage(stallingCdpPage(frameTree.run));
  const pending = readText({
    ...target,
    selector: "#total",
    assertCurrentUrlAllowed: async () => {},
  });
  const assertion = expect(pending).rejects.toMatchObject({
    name: "BrowserActionError",
    message: expect.stringContaining("while checking the current page document"),
  });
  try {
    await frameTree.started;
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
    frameTree.resolve(null);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
  await expect(pending).rejects.not.toThrow(/try a different selector/);
});

it("reports a stalled final document check after extraction without selector advice", async () => {
  vi.useFakeTimers();
  const finalRead = heldAction<unknown>();
  const identity = {
    frameTree: {
      frame: { id: "F1", loaderId: "L1", url: "https://example.com" },
    },
  };
  harness.setPwToolsCoreCurrentPage(
    stallingCdpPage(async (call) => (call === 1 ? identity : await finalRead.run())),
  );
  const pending = readText({
    ...target,
    selector: "#total",
    assertCurrentUrlAllowed: async () => {},
  });
  const assertion = expect(pending).rejects.toMatchObject({
    name: "BrowserActionError",
    message: expect.stringContaining("while checking the current page document"),
  });
  try {
    await finalRead.started;
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
    finalRead.resolve(identity);
    await pending.catch(() => {});
    vi.useRealTimers();
  }
  await expect(pending).rejects.not.toThrow(/try a different selector/);
});

it("maps a deadline-aborted selector read to a structured operation failure", async () => {
  vi.useFakeTimers();
  installTextPage(
    {},
    {
      innerText: (opts) =>
        new Promise<string>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () =>
              reject(
                new DOMException(
                  "Page text extraction timed out after 20000ms. " +
                    "Run a new snapshot to see current page elements, or try a different selector.",
                  "AbortError",
                ),
              ),
            { once: true },
          );
        }),
    },
  );
  const pending = readText({ ...target, selector: "#absent" });
  const assertion = expect(pending).rejects.toMatchObject({
    name: "BrowserActionError",
    message:
      "Page text extraction timed out after 20000ms. " +
      "Run a new snapshot to see current page elements, or try a different selector.",
  });
  try {
    await vi.advanceTimersByTimeAsync(DEFAULT_BROWSER_SNAPSHOT_TIMEOUT_MS);
    await assertion;
  } finally {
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
