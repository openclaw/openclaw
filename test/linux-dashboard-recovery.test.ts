import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as yieldToDashboard } from "node:timers/promises";
import vm from "node:vm";
import { test } from "vitest";
import { createDeferred } from "./helpers/promise.js";

const dashboardSource = readFileSync(new URL("../apps/linux/ui/main.js", import.meta.url), "utf8");
const manualUpdateMessage = "Install the latest system package from the release page.";
const manualUpdatePayload = {
  version: "2026.9.10",
  notes: null,
  releaseUrl: "https://github.com/openclaw/openclaw/releases/latest",
};
type Payload = Record<string, unknown>;
const settle = (pending: Promise<unknown>) => pending.then(yieldToDashboard);

function fakeElement() {
  const classes = new Set(["hidden"]);
  const listeners = new Map<string, () => unknown>();
  const children: unknown[] = [];
  return {
    children,
    className: "",
    classList: {
      contains: (name: string) => classes.has(name),
      toggle(name: string, force?: boolean) {
        const enabled = force ?? !classes.has(name);
        classes[enabled ? "add" : "delete"](name);
      },
    },
    disabled: false,
    textContent: "",
    value: "stable",
    addEventListener(event: string, listener: () => unknown) {
      listeners.set(event, listener);
    },
    click() {
      const listener = listeners.get("click");
      assert.ok(listener);
      return listener();
    },
    append(...nodes: unknown[]) {
      children.push(...nodes);
    },
    removeAttribute() {},
    replaceChildren(...nodes: unknown[]) {
      children.length = 0;
      children.push(...nodes);
    },
    setAttribute() {},
  };
}

async function mountDashboard(
  search: string,
  openReleasePage = () => Promise.resolve(),
  bootstrap = { phase: "connected", setupError: undefined as string | undefined },
  invokeOverride?: (command: string, args?: Payload) => unknown,
) {
  const elements = new Map<string, ReturnType<typeof fakeElement>>();
  const calls: Array<{ command: string; args?: Payload }> = [];
  const listeners = new Map<string, (event: { payload: Payload }) => void>();
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: fakeElement,
    querySelector(selector: string) {
      return elements.get(selector) ?? elements.set(selector, fakeElement()).get(selector);
    },
  });
  function invoke(command: string, args?: Payload) {
    calls.push({ command, args });
    if (invokeOverride) {
      return invokeOverride(command, args);
    }
    if (command === "open_release_page") {
      return openReleasePage();
    }
    const snapshot = command === "bootstrap" ? bootstrap : { phase: "connected" };
    return Promise.resolve(command === "discover_gateways" ? [] : snapshot);
  }
  async function listen(name: string, listener: (event: { payload: Payload }) => void) {
    listeners.set(name, listener);
    return () => {};
  }
  let nextTimer = 0;
  const timers = new Map<number, () => void>();
  const window = {
    __TAURI__: { core: { invoke }, event: { listen } },
    location: { search },
    setInterval(run: () => void, delay: number) {
      assert.equal(delay, 2000);
      timers.set(++nextTimer, run);
      return nextTimer;
    },
    clearInterval(id: number) {
      timers.delete(id);
    },
  };

  const actions = await vm.runInNewContext(
    `(async () => { ${dashboardSource}\nreturn { renderConnectionChoices, continueLocalSetup, install }; })()`,
    { document, URLSearchParams, window },
  );

  const element = (selector: string) => {
    const found = elements.get(selector);
    assert.ok(found, selector);
    return found;
  };
  return {
    calls,
    actions,
    setHidden(hidden: boolean) {
      document.hidden = hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    },
    async tick(count = 1) {
      await yieldToDashboard();
      for (let i = 0; i < count; i++) {
        for (const run of timers.values()) {
          run();
        }
        await yieldToDashboard();
      }
    },
    element,
    intervalCount: () => timers.size,
    text: (selector: string) => element(selector).textContent,
    hidden: (selector: string) => element(selector).classList.contains("hidden"),
    click: (selector: string) => element(selector).click(),
    called: (command: string) => calls.some((call) => call.command === command),
    callsFor: (command: string) => calls.filter((call) => call.command === command),
    emit: (name: string, payload: Payload = {}) => {
      const listener = listeners.get(name);
      assert.ok(listener);
      listener({ payload });
    },
  };
}

test("polls the nearby count during local setup but stops on Welcome and while hidden", async () => {
  let nearby = false;
  const h = await mountDashboard("", undefined, undefined, async (command) => {
    if (command === "discover_gateways") {
      return nearby ? [{ name: "Office", host: "office.example", port: 18789, tls: true }] : [];
    }
    return { phase: "unconfigured" };
  });
  const reads = () => h.callsFor("discover_gateways").length;
  const initial = reads();
  assert.equal(h.hidden("#welcome-screen"), false);
  assert.equal(h.intervalCount(), 0);
  await h.tick(5);
  assert.equal(reads(), initial);

  h.click("#welcome-continue");
  assert.equal(h.hidden("#discovery"), true);
  assert.equal(h.hidden("#connection-choices"), false);
  assert.equal(reads(), initial + 1);
  nearby = true;
  await h.tick(5);
  assert.match(h.text("#remote-subtitle"), /^1 nearby Gateway/);
  assert.equal(reads(), initial + 6);

  h.setHidden(true);
  assert.equal(h.intervalCount(), 0);
  nearby = false;
  await h.tick(5);
  assert.match(h.text("#remote-subtitle"), /^1 nearby Gateway/);
  assert.equal(reads(), initial + 6);
  h.setHidden(false);
  assert.equal(h.intervalCount(), 1);
  assert.equal(reads(), initial + 7);
  await yieldToDashboard();
  assert.doesNotMatch(h.text("#remote-subtitle"), /nearby/);
  await h.tick(5);
  assert.equal(reads(), initial + 12);
  h.click("#setup-back");
  assert.equal(h.intervalCount(), 0);
  await h.tick(5);
  assert.equal(reads(), initial + 12);
});

test.each(["success", "failure"])(
  "reopens discovery from remote retry and ignores a late %s after hiding",
  async (outcome) => {
    const held = createDeferred<unknown[]>();
    const fresh = createDeferred<unknown[]>();
    let reads = 0;
    const h = await mountDashboard("?mode=remoteError", undefined, undefined, async (command) => {
      if (command === "discover_gateways") {
        return ++reads === 1 ? held.promise : fresh.promise;
      }
      return {};
    });
    await h.tick(5);
    assert.equal(reads, 0);
    h.click("#edit-connection");
    assert.equal(h.hidden("#discovery"), false);
    const pendingStatus = h.text("#discovery-status");
    h.setHidden(true);
    h.setHidden(false);
    await h.tick();
    assert.equal(reads, 1);
    if (outcome === "success") {
      held.resolve([{ name: "Old", host: "old.example", port: 18789, tls: true }]);
    } else {
      held.reject(new Error("Previous request failed"));
    }
    await yieldToDashboard();
    assert.equal(reads, 2);
    assert.equal(h.text("#discovery-status"), pendingStatus);
    fresh.resolve([{ name: "New", host: "new.example", port: 18789, tls: true }]);
    await yieldToDashboard();
    assert.equal(h.text("#discovery-status"), "1 FOUND");
  },
);

test.each(["", "?mode=connectionSettings"])(
  "nearby Gateway selection clears URL errors and waits for explicit submit (%s)",
  async (search) => {
    const { JSDOM } = await import("jsdom");
    const html = readFileSync(new URL("../apps/linux/ui/index.html", import.meta.url), "utf8");
    const { window } = new JSDOM(html, {
      pretendToBeVisual: true,
      url: `https://desktop.example/${search}`,
    });
    const { document } = window;
    const connections: { command: string; args?: Payload }[] = [];
    async function invoke(command: string, args?: Payload) {
      if (command === "discover_gateways") {
        return [{ name: "Office", host: "office.example.", port: 18789, tls: true }];
      }
      if (command === "connect_remote_gateway" || command === "connect_discovered_gateway") {
        connections.push({ command, args });
      }
      return { phase: "unconfigured", setupError: "Local setup unavailable" };
    }
    try {
      Object.assign(window, { __TAURI__: { core: { invoke }, event: { listen: async () => {} } } });
      await vm.runInNewContext(`(async () => { ${dashboardSource} })()`, {
        document,
        URLSearchParams,
        window,
      });
      if (!search) {
        document.getElementById("connection-remote")?.click();
      }
      const url = document.querySelector<HTMLInputElement>("#remote-url");
      const submit = document.getElementById("remote-connect");
      const card = document.querySelector<HTMLButtonElement>(".gateway-card");
      assert.ok(url && submit && card);
      submit.click();
      assert.equal(url.getAttribute("aria-invalid"), "true");
      card.focus();
      card.click();
      assert.equal(url.hasAttribute("aria-invalid"), false);
      assert.equal(document.activeElement === url, true);
      assert.equal(url.value, "https://office.example:18789");
      assert.equal(connections.length, 0);
      url.value = "https://edited.example:18789";
      url.dispatchEvent(new window.Event("input"));
      assert.equal(connections.length, 0);
      submit.click();
      assert.equal(connections.length, 1);
      assert.equal(connections[0]?.command, "connect_remote_gateway");
      assert.equal(connections[0]?.args?.url, url.value);
    } finally {
      window.close();
    }
  },
);

test("discovered Gateway rejection shows the native reason and clears on retry", async () => {
  const reason =
    "This gateway cannot be opened directly because its resolved addresses are not all private.";
  let attempts = 0;
  const h = await mountDashboard("", undefined, undefined, async (command) => {
    if (command === "discover_gateways") {
      return [{ name: "Office", host: "office.example", port: 18789, tls: true }];
    }
    if (command === "connect_discovered_gateway") {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error(reason)) : { phase: "connected" };
    }
    return { phase: "unconfigured" };
  });
  h.click("#welcome-continue");
  await h.tick(2);
  const cards = h.element("#gateway-list").children as Array<{ click: () => unknown }>;
  assert.equal(cards.length, 1);
  const card = cards[0];
  assert.ok(card);
  card.click();
  await h.tick(1);
  assert.equal(h.text("#discovery-status"), "CONNECT FAILED");
  assert.equal(h.text("#discovery-feedback"), reason);
  assert.equal(h.hidden("#discovery-feedback"), false);
  card.click();
  await h.tick(1);
  assert.equal(attempts, 2);
  assert.equal(h.text("#discovery-status"), "WINDOW OPENED");
  assert.equal(h.text("#discovery-feedback"), "");
  assert.equal(h.hidden("#discovery-feedback"), true);
});

test("automatic setup failure returns to Gateway choices with the native error", async () => {
  const setupError = "Bundled runtime could not be installed.";
  const h = await mountDashboard("", undefined, { phase: "missingCli", setupError });
  assert.equal(h.text("#title"), "Where should your assistant live?");
  assert.equal(h.text("#description"), setupError);
  assert.equal(h.hidden("#connection-choices"), false);
  assert.equal(h.hidden("#welcome-screen"), true);
  assert.equal(h.called("install_cli"), false);
  assert.equal(h.called("connect_remote_gateway"), false);
});

test("missing CLI mode offers installation without retrying bootstrap", async () => {
  const h = await mountDashboard("?mode=missingCli");

  assert.equal(h.text("#title"), "OpenClaw needs the CLI");
  assert.equal(h.hidden("#install-controls"), false);
  assert.equal(h.called("bootstrap"), false);
});

test("CLI recovery errors offer both retry and reinstall", async () => {
  const h = await mountDashboard("?mode=error");

  assert.equal(h.text("#primary-action"), "Try again");
  assert.equal(h.hidden("#action-controls"), false);
  assert.equal(h.hidden("#install-controls"), false);
});

test.each([
  [
    "updater://available",
    { version: manualUpdatePayload.version },
    "Downloading in the background…",
  ],
  ["updater://available-manual", manualUpdatePayload, manualUpdateMessage],
] as const)("%s keeps release markup out of the status banner", async (event, payload, message) => {
  const h = await mountDashboard("?mode=missingCli");
  h.emit(event, {
    ...payload,
    notes: "<!-- openclaw-release-publication:docs-v1 -->\n## Changes\n\n- A release fix.",
  });

  assert.equal(h.text("#update-message"), message);
});

test("failed release-page opening retains a retry that clears the error on success", async () => {
  const opening = createDeferred();
  const retry = createDeferred();
  let attempts = 0;
  const h = await mountDashboard("?mode=missingCli", () =>
    ++attempts === 1 ? opening.promise : retry.promise,
  );
  h.emit("updater://available-manual", manualUpdatePayload);
  assert.equal(h.text("#update-action"), "Open download page");
  h.click("#update-action");
  opening.reject(new Error("Browser unavailable"));
  await settle(opening.promise.catch(() => {}));

  assert.equal(h.text("#update-title"), "OpenClaw couldn’t open the release page");
  assert.equal(
    h.text("#update-message"),
    `In your browser, go to ${manualUpdatePayload.releaseUrl}`,
  );
  assert.doesNotMatch(h.text("#update-message"), /Browser unavailable/);
  assert.equal(h.hidden("#update-banner"), false);
  assert.equal(h.hidden("#update-action"), false);
  assert.equal(h.text("#update-action"), "Try again");
  assert.equal(h.callsFor("open_release_page").length, 1);
  assert.equal(attempts, 1);
  h.click("#update-action");
  assert.equal(attempts, 2);
  retry.resolve();
  await settle(retry.promise);
  assert.equal(h.text("#update-title"), "Update available v2026.9.10");
  assert.equal(h.text("#update-message"), manualUpdateMessage);
  assert.equal(h.hidden("#update-banner"), false);
  assert.equal(h.hidden("#update-action"), false);
  assert.equal(h.text("#update-action"), "Open download page");
  assert.equal(h.callsFor("open_release_page").length, 2);
});

test.each(
  ["success", "failure"].flatMap((outcome) =>
    ["ready", "dismissed"].map((action) => ({ outcome, action })),
  ),
)("late release-page $outcome preserves the newer $action intent", async ({ outcome, action }) => {
  const opening = createDeferred();
  const h = await mountDashboard("?mode=missingCli", () => opening.promise);
  h.emit("updater://available-manual", manualUpdatePayload);
  h.click("#update-action");
  if (action === "ready") {
    h.emit("updater://ready", { version: "2026.9.11" });
  } else {
    h.click("#update-dismiss");
    assert.equal(h.hidden("#update-banner"), true);
  }
  if (outcome === "failure") {
    opening.reject(new Error("Browser unavailable"));
  } else {
    opening.resolve();
  }
  await settle(opening.promise.catch(() => {}));
  assert.equal(h.callsFor("open_release_page").length, 1);
  if (action === "ready") {
    assert.equal(h.text("#update-title"), "Update ready");
    assert.equal(h.text("#update-action"), "Restart to update");
    assert.equal(h.hidden("#update-action"), false);
    h.click("#update-action");
    assert.equal(h.calls.at(-1)?.command, "relaunch");
  } else {
    assert.equal(h.hidden("#update-banner"), true);
    assert.equal(h.text("#update-title"), "Update available v2026.9.10");
  }
});

test.each([
  {
    name: "remote",
    remote: { transport: "direct", url: "https://gateway.example.com" },
  },
  { name: "failed return", failure: true },
  { name: "late retry after Edit", mode: "", lateRetry: true },
  { name: "recovery return", mode: "remoteError" },
])(
  "Connection Settings preserves a native Back action for $name",
  async ({ remote = null, failure = false, mode = "connectionSettings", lateRetry = false }) => {
    const retry = createDeferred<{ phase: string }>();
    const h = await mountDashboard(
      mode ? `?mode=${mode}` : "",
      undefined,
      undefined,
      async (command, args) => {
        if (command === "bootstrap") {
          return args?.remoteRetry
            ? retry.promise
            : args?.connectionSettings
              ? { remote }
              : { phase: "remoteError" };
        }
        if (command === "close_connection_settings" && failure) {
          throw new Error("The previous page is unavailable. Try again.");
        }
        return [];
      },
    );

    if (mode !== "connectionSettings") {
      assert.equal(h.text("#title"), "Connection needs attention");
      if (mode === "remoteError") {
        assert.equal(h.called("bootstrap"), false);
      }
      if (lateRetry) {
        h.click("#primary-action");
      }
      h.click("#edit-connection");
      await yieldToDashboard();
      if (lateRetry) {
        retry.resolve({ phase: "remoteError" });
        await yieldToDashboard();
      }
      assert.equal(h.text("#title"), "Connection Settings");
    }
    assert.equal(h.hidden(".setup-navigation"), false);
    assert.equal(h.hidden("#setup-continue"), true);
    assert.equal(h.element("#setup-back").disabled, false);
    const beforeBack = h.calls.length;
    h.click("#setup-back");
    await yieldToDashboard();
    assert.deepEqual(h.calls.slice(beforeBack), [
      { command: "close_connection_settings", args: undefined },
    ]);
    assert.equal(h.element("#setup-back").disabled, false);
    if (failure) {
      assert.equal(h.text("#title"), "Connection Settings");
      assert.equal(h.hidden(".setup-navigation"), false);
      assert.match(h.text("#remote-feedback") ?? "", /previous page is unavailable/);
    }
  },
);

test.each([
  ["freebsd", "unconfigured", true],
  ["linux", "unconfigured", true],
  ["freebsd", "missingCli", true],
  ["linux", "missingCli", true],
  ["freebsd", "missingCli", false],
  ["linux", "missingCli", false],
] as const)(
  "%s %s describes service ownership (release: %s)",
  async (platform, phase, releaseBuild) => {
    const externalService = platform === "freebsd";
    const installFailure = "Fixture: start the Gateway with openclaw gateway run, then retry.";
    const h = await mountDashboard("", undefined, undefined, async (command) => {
      if (command === "discover_gateways") {
        return [];
      }
      if (command === "build_info") {
        return { platform, releaseBuild };
      }
      if (command === "install_cli") {
        throw new Error(installFailure);
      }
      return { phase };
    });
    h.actions.renderConnectionChoices();
    const description = h.text("#description") ?? "";
    const subtitle = h.text("#local-subtitle") ?? "";
    if (externalService) {
      assert.match(description, /openclaw package service/);
      assert.match(description, /openclaw gateway run/);
      assert.match(description, /same account you used for onboarding/);
      assert.match(subtitle, /Gateway you start/);
      assert.doesNotMatch(`${description} ${subtitle}`, /starts automatically|installs everything/);
    } else {
      assert.equal(
        description,
        "Most people choose this computer. OpenClaw installs everything and keeps your assistant running in the background.",
      );
      assert.equal(subtitle, "Private to this computer. Installs and starts automatically.");
    }

    await h.actions.continueLocalSetup();
    assert.equal(
      h.text("#install-hint"),
      externalService
        ? "Installs the CLI in ~/.openclaw using your system Node.js and npm."
        : "Installs OpenClaw and its managed runtime in ~/.openclaw.",
    );
    if (phase === "unconfigured") {
      assert.deepEqual(
        h.callsFor("bootstrap").map(({ args }) => args && Object.assign({}, args)),
        [undefined, { explicitLocal: true }],
      );
      assert.equal(
        h.text("#activity-label"),
        externalService ? "Connecting to your local Gateway…" : "Starting your local Gateway…",
      );
    } else if (!releaseBuild) {
      assert.equal(h.text("#title"), "Choose a release channel");
      if (externalService) {
        assert.match(h.text("#description") ?? "", /system Node.js and npm/);
      }
      assert.equal(h.hidden("#install-controls"), false);
      assert.equal(h.called("install_cli"), false);
      await h.actions.install();
    }
    if (phase === "missingCli") {
      assert.equal(h.text("#title"), "OpenClaw needs attention");
      assert.equal(h.text("#description"), installFailure);
      assert.equal(h.text("#log-status"), "FAILED");
      assert.equal(h.hidden("#install-controls"), false);
      assert.equal(h.element("#install-button").disabled, false);
    }
    assert.equal(h.callsFor("install_cli").length, phase === "missingCli" ? 1 : 0);
    assert.equal(h.called("gateway_action"), false);
  },
);
