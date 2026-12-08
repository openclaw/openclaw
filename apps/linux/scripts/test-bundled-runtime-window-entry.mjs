import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const gatewaySwitchSource = fs.readFileSync(
  new URL("../ui/gateway-switch.js", import.meta.url),
  "utf8",
);
const gatewaysSource = fs.readFileSync(new URL("../ui/gateways.js", import.meta.url), "utf8");
const gatewaysHtml = fs.readFileSync(new URL("../ui/gateways.html", import.meta.url), "utf8");

function createFakeElement(tag = "div") {
  const attributes = new Map();
  const listeners = new Map();
  const children = [];
  const element = {
    tagName: tag.toUpperCase(),
    id: "",
    className: "",
    type: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    required: false,
    open: false,
    tabIndex: 0,
    style: { cssText: "" },
    children,
    parentNode: null,
    dataset: {},
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    click() {
      for (const listener of listeners.get("click") ?? []) {
        listener({ preventDefault() {} });
      }
    },
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === "string") {
          continue;
        }
        node.parentNode = element;
        children.push(node);
      }
    },
    replaceChildren(...nodes) {
      children.length = 0;
      element.append(...nodes);
    },
    remove() {
      if (!element.parentNode) return;
      const siblings = element.parentNode.children;
      const index = siblings.indexOf(element);
      if (index >= 0) siblings.splice(index, 1);
      element.parentNode = null;
    },
    focus() {},
    reset() {},
    close() {},
    showModal() {},
    setCustomValidity() {},
    reportValidity: () => true,
  };
  return element;
}

function findElements(root, predicate, found = []) {
  for (const child of root.children) {
    if (predicate(child)) found.push(child);
    findElements(child, predicate, found);
  }
  return found;
}

function mountGatewaySwitch({
  origin = "http://127.0.0.1:18789",
  pathname = "/",
  invoke = async () => null,
} = {}) {
  const calls = [];
  const listeners = new Map();
  const body = createFakeElement("body");
  const document = {
    body,
    readyState: "complete",
    createElement: (tag) => createFakeElement(tag),
    addEventListener() {},
  };
  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  class FakeEvent {
    constructor(type) {
      this.type = type;
    }
  }
  const window = {
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    dispatchEvent(event) {
      for (const listener of listeners.get(event.type) ?? []) {
        listener(event);
      }
    },
    __TAURI_INTERNALS__: {
      invoke: async (command, args) => {
        calls.push({ command, args });
        return invoke(command, args);
      },
    },
  };
  window.top = window;
  const location = { origin, pathname };
  new Function("window", "document", "location", "CustomEvent", "Event", `return (${gatewaySwitchSource});`)(
    window,
    document,
    location,
    FakeCustomEvent,
    FakeEvent,
  )({
    origin,
    base: "",
    snapshot: { gateways: [{ id: "primary", name: "This computer", kind: "local" }], currentId: "primary" },
  });
  return {
    calls,
    body,
    window,
    ready(detail = {}) {
      window.dispatchEvent(
        new FakeCustomEvent("openclaw:gateway-ready", {
          detail: {
            token: "live-token",
            snapshot: { gateways: [], currentId: "primary" },
            ...detail,
          },
        }),
      );
    },
    emitRuntimeNotice(detail) {
      window.dispatchEvent(new FakeCustomEvent("openclaw:bundled-runtime-notice", { detail }));
    },
  };
}

async function mountGateways({ listResponse, runtimeResponse }) {
  const ids = [...gatewaysHtml.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const byId = new Map(ids.map((id) => [id, Object.assign(createFakeElement(), { id })]));
  for (const hiddenMatch of gatewaysHtml.matchAll(/<[^>]*\bid="([^"]+)"[^>]*\bhidden\b/g)) {
    byId.get(hiddenMatch[1]).hidden = true;
  }
  const calls = [];
  const listeners = new Map();
  const document = {
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => createFakeElement(tag),
    querySelectorAll: () => [...byId.values()],
  };
  const window = {
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    dispatchEvent(event) {
      for (const listener of listeners.get(event.type) ?? []) {
        listener(event);
      }
    },
    __TAURI__: {
      core: {
        invoke: async (command, args) => {
          calls.push(structuredClone({ command, args }));
          if (args?.message?.action === "list") {
            return typeof listResponse === "function" ? listResponse() : listResponse;
          }
          if (args?.message?.action === "bundled-runtime") {
            return typeof runtimeResponse === "function" ? runtimeResponse() : runtimeResponse;
          }
          return null;
        },
      },
    },
  };
  class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  vm.runInNewContext(gatewaysSource, { document, window, CustomEvent: FakeCustomEvent });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return {
    byId,
    calls,
    window,
    async emitBundledRuntime(detail) {
      window.dispatchEvent(new FakeCustomEvent("openclaw:bundled-runtime", { detail }));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("main window shows bundled-runtime notice for an older bundled runtime and triggers confirmation without a tray", async () => {
  const h = mountGatewaySwitch();
  h.ready({
    token: "doc-token-1",
    bundledRuntime: { available: true, staleBundled: true, flavor: "JIT" },
  });

  const notice = findElements(
    h.body,
    (el) => el.getAttribute("data-openclaw-bundled-runtime-notice") === "true" && !el.hidden,
  )[0];
  assert.ok(notice, "expected visible bundled-runtime notice in the main window");

  const adoptButton = findElements(
    notice,
    (el) => el.tagName === "BUTTON" && el.textContent === "Use bundled runtime…",
  )[0];
  assert.ok(adoptButton, "expected Use bundled runtime… button in the notice");

  adoptButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [
    {
      command: "gateway_request",
      args: { message: { type: "adopt-bundled-runtime" }, token: "doc-token-1" },
    },
  ]);
  // Clicking the action leaves the notice visible in case the user cancels the native dialog.
  assert.equal(notice.hidden, false);
  assert.notEqual(notice.style.display, "none");

  const dismissButton = findElements(
    notice,
    (el) =>
      el.tagName === "BUTTON" && el.getAttribute("aria-label") === "Dismiss bundled runtime notice",
  )[0];
  assert.ok(dismissButton, "expected dismiss button");
  dismissButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(notice.hidden, true);
  assert.equal(notice.style.display, "none");
  assert.deepEqual(h.calls.at(-1), {
    command: "gateway_request",
    args: { message: { type: "dismiss-bundled-runtime-notice" }, token: "doc-token-1" },
  });
});

test("main window does not nag non-bundled runtimes and clears notice after runtime activation", () => {
  const h = mountGatewaySwitch();
  h.ready({
    token: "doc-token-2",
    bundledRuntime: { available: true, staleBundled: false, flavor: "JIT" },
  });
  assert.equal(
    findElements(
      h.body,
      (el) => el.getAttribute("data-openclaw-bundled-runtime-notice") === "true" && !el.hidden,
    ).length,
    0,
  );

  h.emitRuntimeNotice({ available: true, staleBundled: true, flavor: "AOT (experimental)" });
  const visible = findElements(
    h.body,
    (el) => el.getAttribute("data-openclaw-bundled-runtime-notice") === "true" && !el.hidden,
  );
  assert.equal(visible.length, 1);

  h.emitRuntimeNotice(null);
  assert.equal(visible[0].hidden, true);
});

test("Manage Gateways exposes Use bundled runtime… without a tray or keyring for stale bundled and non-bundled runtimes", async () => {
  const stale = await mountGateways({
    // Simulate a Linux session without Secret Service: saved-profile loading fails,
    // yet local runtime switching must still stay reachable.
    listResponse: () => Promise.reject(new Error("No Secret Service available")),
    runtimeResponse: { available: true, staleBundled: true, flavor: "JIT" },
  });
  const section = stale.byId.get("bundled-runtime");
  const button = stale.byId.get("adopt-bundled-runtime");
  const copy = stale.byId.get("bundled-runtime-copy");
  assert.ok(section, "gateways.html must contain #bundled-runtime");
  assert.ok(button, "gateways.html must contain #adopt-bundled-runtime");
  assert.equal(section.hidden, false);
  assert.equal(button.disabled, false);
  assert.match(copy.textContent, /older bundled runtime/i);

  button.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stale.calls.at(-1), {
    command: "gateway_profile_request",
    args: { message: { action: "adopt-bundled-runtime" } },
  });

  // Live refresh after successful runtime activation hides the section without reopening the window.
  await stale.emitBundledRuntime({ available: false, staleBundled: false, flavor: "JIT" });
  assert.equal(section.hidden, true);

  const nodeRuntime = await mountGateways({
    listResponse: { profiles: [], selectedId: null },
    runtimeResponse: { available: true, staleBundled: false, flavor: "JIT" },
  });
  assert.equal(nodeRuntime.byId.get("bundled-runtime").hidden, false);
  assert.match(nodeRuntime.byId.get("bundled-runtime-copy").textContent, /another runtime/i);
});
