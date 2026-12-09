(config) => {
  if (window !== window.top || location.origin !== config.origin) return;
  const base = config.base?.replace(/\/$/, "") ?? "";
  if (base && location.pathname !== base && !location.pathname.startsWith(base + "/")) return;

  const invoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
  let token;
  let noticeVersion = 0;
  window.addEventListener("openclaw:gateway-notice", () => { noticeVersion += 1; });
  const queued = [];
  const showError = (error) => {
    window.dispatchEvent(new CustomEvent("openclaw:gateway-notice", {
      detail: { message: `Gateway action failed: ${String(error)}` },
    }));
  };
  const post = async (message) => {
    if (!token) {
      queued.push(message);
      return;
    }
    const requestToken = token;
    const requestNoticeVersion = noticeVersion;
    try {
      await invoke("gateway_request", { message, token: requestToken });
      // A successful native action may still report a credential-storage warning.
      if (requestToken === token && requestNoticeVersion === noticeVersion) {
        window.dispatchEvent(new Event("openclaw:gateway-notice-clear"));
      }
    } catch (error) {
      if (requestToken === token) showError(error);
    }
  };
  let runtimeState = null;
  let runtimeNotice;
  let runtimeMessage;
  const renderBundledRuntimeNotice = () => {
    const show = Boolean(runtimeState?.available && runtimeState?.staleBundled);
    if (!show) {
      if (runtimeNotice) {
        runtimeNotice.hidden = true;
        runtimeNotice.style.display = "none";
      }
      return;
    }
    if (!document.body) return;
    if (!runtimeNotice) {
      runtimeNotice = document.createElement("div");
      runtimeNotice.setAttribute("role", "region");
      runtimeNotice.setAttribute("aria-label", "Bundled runtime update");
      runtimeNotice.setAttribute("data-openclaw-bundled-runtime-notice", "true");
      runtimeNotice.style.cssText = "position:fixed;bottom:16px;right:16px;z-index:9999;max-width:min(360px,90vw);box-sizing:border-box;padding:12px 44px 12px 14px;border:1px solid var(--border-strong,#2e3040);border-radius:10px;background:var(--card,var(--bg,#161920));color:var(--text,#f4f4f5);box-shadow:var(--shadow-dialog,0 8px 28px rgba(0,0,0,.38));font:13px/1.5 var(--font-body,system-ui,sans-serif);gap:10px;overflow-wrap:anywhere";
      runtimeMessage = document.createElement("span");
      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;gap:8px;align-items:center";
      const adopt = document.createElement("button");
      adopt.type = "button";
      adopt.textContent = "Use bundled runtime…";
      adopt.style.cssText = "padding:6px 12px;border:1px solid var(--border-strong,#3b4052);border-radius:8px;background:var(--bg-elevated,#1f2330);color:inherit;font:inherit;font-weight:600;cursor:pointer";
      adopt.addEventListener("click", () => {
        if (token) void post({ type: "adopt-bundled-runtime" });
      });
      actions.append(adopt);
      const dismiss = document.createElement("button");
      dismiss.type = "button";
      dismiss.setAttribute("aria-label", "Dismiss bundled runtime notice");
      dismiss.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" style="display:block;width:18px;height:18px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><path d="m6 6 12 12M6 18 18 6"/></svg>';
      dismiss.style.cssText = "position:absolute;top:6px;right:6px;width:28px;height:28px;min-width:0;padding:0;border:0;background:transparent;color:inherit;display:flex;align-items:center;justify-content:center;cursor:pointer";
      dismiss.addEventListener("click", () => {
        runtimeState = null;
        runtimeNotice.hidden = true;
        runtimeNotice.style.display = "none";
        if (token) {
          void invoke("gateway_request", {
            message: { type: "dismiss-bundled-runtime-notice" },
            token,
          }).catch(() => {});
        }
      });
      runtimeNotice.append(runtimeMessage, actions, dismiss);
      document.body.append(runtimeNotice);
    }
    const flavor = runtimeState.flavor ? ` ${runtimeState.flavor}` : "";
    runtimeMessage.textContent = `Gateway is still using an older bundled runtime. Switch to this app’s bundled${flavor} runtime to finish updating.`;
    runtimeNotice.hidden = false;
    runtimeNotice.style.display = "grid";
  };
  const syncBundledRuntimeNotice = (next) => {
    runtimeState = next && typeof next === "object" ? next : null;
    renderBundledRuntimeNotice();
  };
  window.__OPENCLAW_NATIVE_GATEWAYS__ = config.snapshot;
  window.addEventListener("openclaw:native-gateways-changed", (event) => {
    window.__OPENCLAW_NATIVE_GATEWAYS__ = event.detail;
  });
  window.addEventListener("openclaw:bundled-runtime-notice", (event) => {
    syncBundledRuntimeNotice(event.detail ?? null);
  });
  window.addEventListener("openclaw:gateway-ready", (event) => {
    token = event.detail.token;
    window.__OPENCLAW_NATIVE_GATEWAYS__ = event.detail.snapshot;
    window.dispatchEvent(new CustomEvent("openclaw:native-gateways-changed", {
      detail: event.detail.snapshot,
    }));
    syncBundledRuntimeNotice(event.detail.bundledRuntime ?? null);
    for (const message of queued.splice(0)) void post(message);
  });
  document.addEventListener("DOMContentLoaded", renderBundledRuntimeNotice, { once: true });
  window.webkit ??= {};
  window.webkit.messageHandlers ??= {};
  const handlers = window.webkit.messageHandlers;
  // Retain WebKit's weakly cached registry so our JavaScript adapter survives GC.
  Object.defineProperty(window, "__OPENCLAW_GATEWAY_HANDLERS__", { value: handlers, configurable: true });
  Object.defineProperty(handlers, "openclawGateways", {
    value: { postMessage: post }, configurable: true,
  });
}
