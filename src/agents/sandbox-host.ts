import { createHash } from "node:crypto";
import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { WIDGET_SIZE_CONFIRMATION_HTML } from "../canvas/wrap.js";
import { LruCache } from "../infra/lru-cache.js";
import { KEYBOARD_SHORTCUT_MATCHER_SOURCE } from "../shared/keyboard-shortcuts.generated.js";
import { COMMAND_PALETTE_SHORTCUTS } from "../shared/keyboard-shortcuts.js";
import { WIDGET_THEME_MESSAGE_TYPE } from "../shared/widget-theme.js";
import { buildSandboxWidgetScrollBridgeHtml } from "./sandbox-widget-scroll-bridge.js";

export type SandboxHostCsp = {
  connectDomains?: string[];
  resourceDomains?: string[];
  mediaDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
  blockDescendantFrames?: boolean;
};

export const SANDBOX_HOST_PATH = "/mcp-app-sandbox";
const SANDBOX_HOST_PORT_OFFSET = 1;
const SANDBOX_HOST_CSP_QUERY = "csp";
const SANDBOX_HOST_CSP_MAX_JSON_BYTES = 5 * 1024;
const SANDBOX_HOST_CSP_MAX_HEADER_BYTES = 6 * 1024;
const SANDBOX_HOST_CSP_MAX_ENCODED_BYTES = Math.ceil(SANDBOX_HOST_CSP_MAX_JSON_BYTES / 3) * 4 + 4;
const sandboxHostPaths = new LruCache<string>(64);

// Injected into every App document: signals the proxy when the document
// unloads (navigation commit), so the proxy can revoke the bridge before the
// replacement document runs instead of waiting for its load event.
function buildSandboxInnerUnloadSignalHtml(): string {
  return `<script>(()=>{
  addEventListener("pagehide", () => {
    try { parent.postMessage({ type: "openclaw:sandbox-inner-unloading" }, "*"); } catch {}
  }, true);
})();</script>`;
}

// Injected into every App document FIRST: offers the proxy a MessagePort held
// by this document. The proxy delivers host messages into that port instead of
// pushing into the frame's WindowProxy, so a queued reply can never reach a
// replacement document after navigation: the port dies with the document.
// The same port acknowledges App-to-host messages before the proxy forwards
// them, so the frame's reusable WindowProxy alone never grants admission.
function buildSandboxInnerPortBridgeHtml(): string {
  // Keep first-party widget handlers in the port bridge's lexical scope.
  // Private gesture credentials must never enter authored-observable events.
  const shortcutBridge = buildSandboxShortcutBridgeHtml().slice(8, -9);
  const scrollBridge = buildSandboxWidgetScrollBridgeHtml().slice(8, -9);
  return `<script>(()=>{
  const windowRef=window;
  const parentRef=window.parent;
  const privateHostMessages=[];
  const registerPrivateHostMessage=handler=>privateHostMessages.push(handler);
  const apply=Reflect.apply;
  const portDataGetter=Object.getOwnPropertyDescriptor(MessageEvent.prototype,"data").get;
  const portPost=MessagePort.prototype.postMessage;
  ${shortcutBridge}
  ${scrollBridge}
  try{
    const channel=new MessageChannel();
    const endpoint=channel.port1;
    // A microtask can still run during native dispatch. Start a fresh task
    // before any App-observable work so window.event cannot expose the port.
    const defer=windowRef.setTimeout.bind(windowRef);
    const handlePacket=(event)=>{
      try{
        const packet=apply(portDataGetter,event,[]);
        if(packet?.type==="openclaw:relay-challenge"){
          apply(portPost,endpoint,[{type:"openclaw:relay-response",id:packet.id}]);
          return;
        }
        if(packet?.type!=="openclaw:relay-delivery")return;
        const data=packet.data;
        if(data?.type==="openclaw:widget-board-host"||data?.type==="openclaw:widget-shortcut-host"||data?.type==="openclaw:widget-shortcut-focus"){
          for(let index=0;index<privateHostMessages.length;index++)privateHostMessages[index](data);
          return;
        }
        const message=new MessageEvent("message",{data,source:parentRef,origin:packet.origin});
        windowRef.dispatchEvent(message);
      }catch{}
    };
    endpoint.onmessage=(event)=>defer(()=>handlePacket(event),0);
    parentRef.postMessage({type:"openclaw:sandbox-inner-port",token:"OPENCLAW_INNER_PORT_TOKEN"},"*",[channel.port2]);
  }catch{}
})();</script>`;
}

function buildSandboxShortcutBridgeHtml(): string {
  return `<script>(()=>{
  const parent=window.parent;
  const post=parent.postMessage.bind(parent);
  const listen=window.addEventListener.bind(window);
  const apply=Reflect.apply;
  const create=Object.create;
  const descriptor=Object.getOwnPropertyDescriptor;
  const prevent=Event.prototype.preventDefault;
  const preventedGetter=descriptor(Event.prototype,"defaultPrevented").get;
  const repeatGetter=descriptor(KeyboardEvent.prototype,"repeat").get;
  const connectedGetter=descriptor(Node.prototype,"isConnected").get;
  const path=Event.prototype.composedPath;
  const focus=HTMLElement.prototype.focus;
  const HTMLElementType=HTMLElement;
  const fields=["key","code","keyCode","isComposing","metaKey","ctrlKey","altKey","shiftKey"];
  const getters=fields.map(name=>descriptor(KeyboardEvent.prototype,name).get);
  const combos=${JSON.stringify(COMMAND_PALETTE_SHORTCUTS)};
  const matcher=(${KEYBOARD_SHORTCUT_MATCHER_SOURCE})();
  const applePlatform=matcher.isApplePlatform();
  let nonce="";
  let returnFocus=null;
  registerPrivateHostMessage(data=>{
    if(data?.type==="openclaw:widget-shortcut-host"&&typeof data.nonce==="string"){
      nonce=data.nonce;
    }else if(nonce&&data?.type==="openclaw:widget-shortcut-focus"&&data.nonce===nonce){
      const target=returnFocus;
      returnFocus=null;
      if(target&&apply(connectedGetter,target,[]))apply(focus,target,[{preventScroll:true}]);
    }
  });
  listen("keydown",event=>{
    if(!nonce||!event.isTrusted||apply(preventedGetter,event,[])||apply(repeatGetter,event,[]))return;
    const snapshot=create(null);
    for(let index=0;index<fields.length;index++)snapshot[fields[index]]=apply(getters[index],event,[]);
    const asciiKey=matcher.resolveAsciiShortcutKey(snapshot);
    let matched=false;
    for(let index=0;index<combos.length;index++){
      if(matcher.matchesKeyboardShortcut(combos[index],snapshot,applePlatform,asciiKey)){matched=true;break;}
    }
    if(!matched)return;
    const target=apply(path,event,[])[0];
    returnFocus=target instanceof HTMLElementType?target:null;
    apply(prevent,event,[]);
    post({type:"openclaw:widget-command-palette",nonce},"*");
  },true);
})();</script>`;
}

function buildSandboxDocumentGuardHtml(blockDescendantFrames: boolean): string {
  if (!blockDescendantFrames) {
    return "";
  }
  return `<script>(()=>{
  const blocked=["iframe","frame","object","embed","portal","fencedframe","webview","browser"];
  const apply=Reflect.apply;
  const defineProperty=Object.defineProperty;
  const getOwnPropertyDescriptor=Object.getOwnPropertyDescriptor;
  const toString=String;
  const toLowerCase=String.prototype.toLowerCase;
  const lastIndexOf=String.prototype.lastIndexOf;
  const slice=String.prototype.slice;
  const includes=Array.prototype.includes;
  const regexpTest=RegExp.prototype.test;
  const descendantMarkup=/<\\s*(?:iframe|frame|object|embed|portal|fencedframe|webview|browser)\\b/iu;
  const reject=()=>{throw new Error("sandbox descendant browsing contexts are disabled");};
  const assertName=name=>{const value=apply(toLowerCase,toString(name),[]);const separator=apply(lastIndexOf,value,[":"]);const localName=separator<0?value:apply(slice,value,[separator+1]);if(apply(includes,blocked,[localName]))reject();};
  const assertMarkup=value=>{if(apply(regexpTest,descendantMarkup,[toString(value)]))reject();};
  const lock=(target,name,value)=>{try{defineProperty(target,name,{value,writable:false,configurable:false});}catch{}};
  for(const name of ["RTCPeerConnection","webkitRTCPeerConnection","RTCIceGatherer","RTCIceTransport","RTCDtlsTransport","RTCSctpTransport","RTCDataChannel"])lock(globalThis,name,undefined);
  const createElement=Document.prototype.createElement;
  lock(Document.prototype,"createElement",function(name,...args){assertName(name);return Reflect.apply(createElement,this,[name,...args]);});
  const createElementNS=Document.prototype.createElementNS;
  lock(Document.prototype,"createElementNS",function(namespace,name,...args){assertName(name);return Reflect.apply(createElementNS,this,[namespace,name,...args]);});
  const wrapSetter=(target,name)=>{const descriptor=getOwnPropertyDescriptor(target,name);if(!descriptor?.set)return;try{defineProperty(target,name,{get:descriptor.get,set(value){assertMarkup(value);return apply(descriptor.set,this,[value]);},enumerable:descriptor.enumerable,configurable:false});}catch{}};
  wrapSetter(Element.prototype,"innerHTML");wrapSetter(Element.prototype,"outerHTML");
  if(globalThis.ShadowRoot)wrapSetter(ShadowRoot.prototype,"innerHTML");
  const wrapMethod=(target,name,indexes)=>{const original=target?.[name];if(typeof original!=="function")return;lock(target,name,function(...args){if(indexes){for(let index=0;index<indexes.length;index+=1)assertMarkup(args[indexes[index]]);}else{for(let index=0;index<args.length;index+=1)assertMarkup(args[index]);}return apply(original,this,args);});};
  wrapMethod(Element.prototype,"insertAdjacentHTML",[1]);wrapMethod(Document.prototype,"write");wrapMethod(Document.prototype,"writeln");wrapMethod(Range.prototype,"createContextualFragment",[0]);wrapMethod(DOMParser.prototype,"parseFromString",[0]);
  wrapMethod(Element.prototype,"setHTMLUnsafe",[0]);wrapMethod(Element.prototype,"setHTML",[0]);
  if(globalThis.ShadowRoot){wrapMethod(ShadowRoot.prototype,"setHTMLUnsafe",[0]);wrapMethod(ShadowRoot.prototype,"setHTML",[0]);}
})();</script>`;
}

const RESOLVE_LEADING_DOCTYPE_END_SOURCE = `(html) => {
  let index = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  const whitespace = new Set([9, 10, 12, 13, 32]);
  while (true) {
    while (index < html.length && whitespace.has(html.charCodeAt(index))) index += 1;
    if (html.slice(index, index + 4) !== "<!--") break;
    const commentEnd = html.indexOf("-->", index + 4);
    if (commentEnd < 0) return 0;
    index = commentEnd + 3;
  }
  if (html.slice(index, index + 9).toLowerCase() !== "<!doctype") return 0;
  let quote = "";
  for (let cursor = index + 9; cursor < html.length; cursor += 1) {
    const char = html[cursor];
    if (quote) { if (char === quote) quote = ""; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === ">") return cursor + 1;
  }
  return 0;
}`;

function normalizeDomains(
  value: unknown,
  options?: { allowWebSocket?: boolean; allowMediaSchemes?: boolean },
): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const allowedProtocols = options?.allowWebSocket
    ? new Set(["http:", "https:", "ws:", "wss:"])
    : new Set(["http:", "https:"]);
  const entries = value.flatMap((entry) => {
    if (
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > 2048 ||
      entry !== entry.trim()
    ) {
      return [];
    }
    if (containsAsciiControlCharacter(entry)) {
      return [];
    }
    if (options?.allowMediaSchemes && (entry === "https:" || entry === "blob:")) {
      return [entry];
    }
    const parsed = URL.parse(entry);
    if (
      !parsed ||
      !allowedProtocols.has(parsed.protocol) ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return [];
    }
    return /^\[[0-9A-Fa-f:.]+\]$/u.test(parsed.hostname) ||
      /^(?:\*\.)?[A-Za-z0-9.-]+$/u.test(parsed.hostname)
      ? [parsed.origin]
      : [];
  });
  return entries.length > 0 ? entries : undefined;
}

export function normalizeSandboxHostCsp(value: unknown): SandboxHostCsp | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const csp: SandboxHostCsp = {
    connectDomains: normalizeDomains(record.connectDomains, { allowWebSocket: true }),
    resourceDomains: normalizeDomains(record.resourceDomains),
    mediaDomains: normalizeDomains(record.mediaDomains, { allowMediaSchemes: true }),
    frameDomains: normalizeDomains(record.frameDomains),
    baseUriDomains: normalizeDomains(record.baseUriDomains),
    blockDescendantFrames: record.blockDescendantFrames === true ? true : undefined,
  };
  if (!Object.values(csp).some(Boolean)) {
    return undefined;
  }
  const jsonBytes = Buffer.byteLength(JSON.stringify(csp), "utf8");
  const headerBytes = Buffer.byteLength(buildSandboxHostContentSecurityPolicy(csp), "utf8");
  if (
    jsonBytes > SANDBOX_HOST_CSP_MAX_JSON_BYTES ||
    headerBytes > SANDBOX_HOST_CSP_MAX_HEADER_BYTES
  ) {
    throw new Error("MCP App CSP metadata exceeds safe HTTP limits");
  }
  return csp;
}

export function buildSandboxHostPath(csp?: SandboxHostCsp): string {
  const normalized = normalizeSandboxHostCsp(csp);
  const policy = normalized ? JSON.stringify(normalized) : "";
  const cached = sandboxHostPaths.get(policy);
  if (cached !== undefined) {
    return cached;
  }
  const query = new URLSearchParams();
  if (normalized) {
    query.set(SANDBOX_HOST_CSP_QUERY, Buffer.from(policy).toString("base64url"));
  }
  query.set("v", buildSandboxHostDocument(normalized).version);
  const pathname = `${SANDBOX_HOST_PATH}?${query}`;
  sandboxHostPaths.set(policy, pathname);
  return pathname;
}

export function buildSandboxHostDocument(csp?: SandboxHostCsp, frameAncestors?: readonly string[]) {
  const html = buildSandboxHostProxyHtml(csp);
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": buildSandboxHostContentSecurityPolicy(csp, frameAncestors),
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), clipboard-write=()",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Origin-Agent-Cluster": "?1",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
  const version = createHash("sha256")
    .update(JSON.stringify([headers, html]))
    .digest("hex");
  return { html, headers, version };
}

export function resolveSandboxHostPort(gatewayPort: number, configuredPort?: number): number {
  const sandboxPort = configuredPort ?? gatewayPort + SANDBOX_HOST_PORT_OFFSET;
  if (
    !Number.isInteger(gatewayPort) ||
    gatewayPort < 1 ||
    gatewayPort > 65535 ||
    !Number.isInteger(sandboxPort) ||
    sandboxPort < 1 ||
    sandboxPort > 65535 ||
    sandboxPort === gatewayPort
  ) {
    throw new Error("MCP Apps require distinct valid Gateway and sandbox ports");
  }
  return sandboxPort;
}

export function decodeSandboxHostCsp(value: string | null): SandboxHostCsp | undefined {
  if (value === null) {
    return undefined;
  }
  if (value.length > SANDBOX_HOST_CSP_MAX_ENCODED_BYTES) {
    throw new Error("MCP App CSP metadata is too large");
  }
  const decoded = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64url")),
  ) as unknown;
  const normalized = normalizeSandboxHostCsp(decoded);
  if (!normalized) {
    throw new Error("MCP App CSP metadata is not a valid policy");
  }
  return normalized;
}

export function buildSandboxHostProxyHtml(csp?: SandboxHostCsp): string {
  const blockDescendantFrames = csp?.blockDescendantFrames === true;
  const serializedDocumentGuard = JSON.stringify(
    buildSandboxDocumentGuardHtml(blockDescendantFrames) +
      buildSandboxInnerPortBridgeHtml() +
      buildSandboxInnerUnloadSignalHtml() +
      WIDGET_SIZE_CONFIRMATION_HTML,
  ).replaceAll("<", "\\u003c");
  return `<!doctype html>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<script>
  // Match the embedding frame before this document can paint an opaque UA canvas.
  const initialTheme = new URLSearchParams(window.location.hash.slice(1)).get("theme");
  if (initialTheme === "light" || initialTheme === "dark") document.documentElement.style.colorScheme = initialTheme;
</script>
<title>MCP App sandbox</title>
<style>html,body{height:100%;margin:0;background:transparent}iframe{display:block;width:100%;height:100%;border:0;background:transparent}@media (width:0px){iframe{width:var(--widget-slot-width,100%)}}</style>
<body>
<script>
(() => {
  if (window.self === window.top) throw new Error("invalid MCP App sandbox host");
  let hostOrigin;
  try {
    // WebKit sends no referrer when an attached iframe is navigated later, so bind
    // the browser-reported parent origin; browsers without it keep the referrer.
    const parent = new URL(location.ancestorOrigins?.[0] ?? document.referrer);
    if (parent.protocol !== "http:" && parent.protocol !== "https:") throw new Error();
    hostOrigin = parent.origin;
  } catch { throw new Error("invalid MCP App sandbox parent"); }
  try { void window.top.document; throw new Error("MCP App sandbox isolation failed"); } catch (error) {
    if (error instanceof Error && error.message === "MCP App sandbox isolation failed") throw error;
  }
  const createInner = (allowScripts = true) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("allow", "fullscreen *");
    // Block native popups here without reserving widget globals such as open.
    frame.setAttribute("sandbox", allowScripts ? "allow-scripts allow-forms" : "");
    return frame;
  };
  let inner = createInner();
  let slotObserver;
  // MessagePort offered by the current App document; host messages are
  // delivered only into this port, so they die with the document.
  let innerPort;
  let innerPortToken;
  let challengeId=0;
  const pendingInnerMessages=new Map();
  document.body.appendChild(inner);
  const widgetPortsOffered = new Set();
  const blockDescendantFrames = ${blockDescendantFrames};
  const descendantSelector = "iframe,frame,object,embed,portal,fencedframe,webview,browser";
  const hasBlockedDescendant = root => {
    if (root.querySelector(descendantSelector)) return true;
    for (const template of root.querySelectorAll("template")) {
      if (hasBlockedDescendant(template.content)) return true;
    }
    return false;
  };
  const documentGuard = ${serializedDocumentGuard};
  const resolveLeadingDoctypeEnd = ${RESOLVE_LEADING_DOCTYPE_END_SOURCE};
  const guardDocument = html => {
    if (blockDescendantFrames && hasBlockedDescendant(new DOMParser().parseFromString(html, "text/html"))) {
      throw new Error("sandbox descendant browsing contexts are disabled");
    }
    const doctypeEnd = resolveLeadingDoctypeEnd(html);
    return html.slice(0, doctypeEnd) + documentGuard.replace("OPENCLAW_INNER_PORT_TOKEN", innerPortToken) + html.slice(doctypeEnd);
  };
  // The JSON-RPC relay is bound to the current App document. A cross-origin
  // navigation of the inner frame replaces that document while keeping the
  // same WindowProxy, so the bridge is revoked as soon as the frame loads a
  // document the proxy did not author.
  let bridgeRevoked = false;
  const revokeBridge = (reason = "navigation") => {
    if (bridgeRevoked) return;
    bridgeRevoked = true;
    try {
      window.parent.postMessage({
        jsonrpc: "2.0",
        method: "ui/notifications/sandbox-inner-navigated",
        params: { reason },
      }, hostOrigin);
    } catch {}
    // Destroy the navigated browsing context so the replacement document can
    // neither invoke the App's operations nor receive in-flight results.
    try { innerPort?.close(); } catch {}
    innerPort = undefined;
    for (const pending of pendingInnerMessages.values()) pending.abort();
    pendingInnerMessages.clear();
    if (inner.isConnected) {
      const replacement = createInner();
      inner.replaceWith(replacement);
      inner = replacement;
    }
  };
  window.addEventListener("message", (event) => {
    if (event.source === window.parent) {
      if (event.origin !== hostOrigin) return;
      if (event.data?.method === "ui/notifications/sandbox-resource-ready") {
        const params = event.data.params ?? {};
        if (typeof params.html === "string") {
          // getRandomValues works on supported plain-HTTP LAN origins;
          // randomUUID is restricted to secure contexts and would blank Apps.
          innerPortToken = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
          const guardedHtml = guardDocument(params.html);
          // Replace the browsing context so a superseded document cannot race
          // the new wrapper's first private bridge-port offer.
          const nextInner = createInner(params.allowScripts !== false);
          const navigate = () => {
            nextInner.addEventListener("load", () => {
              if (inner !== nextInner || typeof params.renderId !== "string") return;
              window.parent.postMessage({
                jsonrpc: "2.0",
                method: "ui/notifications/sandbox-resource-loaded",
                params: { renderId: params.renderId },
              }, hostOrigin);
            }, { once: true });
            let appDocumentLoads = 0;
            nextInner.addEventListener("load", () => {
              // Backstop for the pagehide signal above: ignore load events
              // from before the App document was installed, then count every
              // later load as a navigation away from it.
              if (nextInner.getAttribute("srcdoc") === null) return;
              appDocumentLoads += 1;
              // The first load is the App document just installed; any later
              // load means the frame navigated away from it.
              if (appDocumentLoads > 1 && inner === nextInner) revokeBridge();
            });
            nextInner.srcdoc = guardedHtml;
          };
          slotObserver?.disconnect();
          slotObserver = undefined;
          widgetPortsOffered.clear();
          // A fresh App document re-arms the bridge for its own lifetime.
          bridgeRevoked = false;
          try { innerPort?.close(); } catch {}
          innerPort = undefined;
          for (const pending of pendingInnerMessages.values()) pending.abort();
          pendingInnerMessages.clear();
          const fitToSlot = Number.isFinite(params.slotWidth) && params.slotWidth >= 0;
          if (fitToSlot && params.slotWidth > 0) nextInner.style.setProperty("--widget-slot-width", params.slotWidth + "px");
          if (!fitToSlot) navigate();
          inner.replaceWith(nextInner);
          inner = nextInner;
          if (fitToSlot) {
            // The host width is only a fallback for a zero viewport. Flush the
            // new frame's layout so its first script sees the real slot width.
            if (nextInner.clientWidth > 0) {
              navigate();
            } else {
              slotObserver = new ResizeObserver(([entry], observer) => {
                if (inner !== nextInner || !entry || entry.contentRect.width <= 0) return;
                observer.disconnect();
                slotObserver = undefined;
                navigate();
              });
              slotObserver.observe(nextInner);
            }
          }
        }
        return;
      }
      if (event.data?.method === "ui/notifications/sandbox-activation-query") {
        // Transient activation reaches this frame only from input inside its own
        // widget (activation propagates to ancestors), so the host can bind a
        // widget request to a gesture in that widget. The widget cannot forge
        // the answer: this proxy never relays its sandbox- notifications.
        window.parent.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/sandbox-activation",
          params: { id: event.data.params?.id, active: navigator.userActivation?.isActive === true },
        }, hostOrigin);
        return;
      }
      if (typeof event.data?.method === "string" && event.data.method.startsWith("ui/notifications/sandbox-")) return;
      if (bridgeRevoked) return;
      // A frame whose root color-scheme differs from its embedding element gets
      // an opaque UA canvas. Follow the host theme (widget theme messages, or
      // MCP host context from ui/initialize and later changes) so this shell
      // and the themed document both stay transparent.
      const data = event.data;
      const theme = data?.type === ${JSON.stringify(WIDGET_THEME_MESSAGE_TYPE)} ? data.mode
        : data?.method === "ui/notifications/host-context-changed" ? data.params?.theme
        : data?.result?.hostContext?.theme;
      if (theme === "light" || theme === "dark") document.documentElement.style.colorScheme = theme;
      // Deliver only into the document-held port: messages die with the App
      // document instead of reaching whatever document currently occupies the
      // frame. Before a port is offered there is no App SDK to receive
      // anything, so dropping is fail-closed.
      innerPort?.postMessage({type:"openclaw:relay-delivery",data:event.data,origin:location.origin});
      return;
    }
    if (event.source === inner.contentWindow) {
      if (bridgeRevoked) return;
      if (event.data?.type === "openclaw:sandbox-inner-unloading") {
        // The current App document is unloading: a navigation is committing.
        // Revoke immediately, before the replacement document can run. The
        // signal is forgeable only by the document that currently holds the
        // bridge, and forging it only revokes that document's own bridge.
        revokeBridge();
        return;
      }
      if (event.data?.type === "openclaw:sandbox-inner-port") {
        // The App document offers its delivery port. Host messages flow only
        // through this document-held port; extra offers are closed.
        const port = event.ports[0];
        if (!port) return;
        if (innerPort || event.data.token !== innerPortToken) {
          try { port.close(); } catch {}
          return;
        }
        innerPort = port;
        port.onmessage = (reply) => {
          if (bridgeRevoked || innerPort !== port || reply.data?.type !== "openclaw:relay-response") return;
          const pending = pendingInnerMessages.get(reply.data.id);
          if (!pending) return;
          pendingInnerMessages.delete(reply.data.id);
          pending.forward();
        };
        return;
      }
      // The frame WindowProxy survives navigation, so its identity alone is
      // insufficient. Only the installed document can answer on its port.
      if (!innerPort) {
        event.ports[0]?.close();
        return;
      }
      const data = event.data;
      const hasId = data?.jsonrpc === "2.0" && (typeof data.id === "string" || typeof data.id === "number" || data.id === null);
      const isRequest = hasId && typeof data.method === "string";
      const isPriority = data?.method === "notifications/cancelled" ||
        data?.method === "ui/notifications/request-teardown" ||
        (hasId && typeof data.method !== "string");
      const settleBusy = id => innerPort.postMessage({type:"openclaw:relay-delivery",origin:location.origin,data:{
        jsonrpc:"2.0",id,error:{code:-32000,message:"Sandbox relay is busy"},
      }});
      if (pendingInnerMessages.size >= 256) {
        if (isPriority) {
          // Teardown, cancellation and host-request responses must not be lost behind
          // new requests. Evict one unforwarded request, bounded at 256.
          let evicted=false;
          for (const [pendingId,pending] of pendingInnerMessages) {
            if (!pending.isRequest) continue;
            pendingInnerMessages.delete(pendingId);
            pending.abort();
            settleBusy(pending.requestId);
            evicted=true;
            break;
          }
          if (!evicted) {
            // No unforwarded request can make room for this priority message.
            // Retire visibly so hosts abort pending work instead of hanging.
            event.ports[0]?.close();
            revokeBridge("overload");
            return;
          }
        } else {
          if (isRequest) settleBusy(data.id);
          event.ports[0]?.close();
          return;
        }
      }
      const ports = [...event.ports];
      const id = ++challengeId;
      pendingInnerMessages.set(id, {isRequest,requestId:data?.id,forward: () => {
        if (typeof data?.method === "string" && data.method.startsWith("ui/notifications/sandbox-")) return;
        if (data?.type === "openclaw:widget-bridge-port-offer" || data?.type === "openclaw:widget-prompt-offer") {
          const port = ports[0];
          if (!widgetPortsOffered.has(data.type) && port) {
            widgetPortsOffered.add(data.type);
            window.parent.postMessage(data, hostOrigin, [port]);
          } else {
            port?.close();
          }
          return;
        }
        window.parent.postMessage(data, hostOrigin);
      },abort: () => ports[0]?.close()});
      try { innerPort.postMessage({type:"openclaw:relay-challenge",id}); }
      catch { pendingInnerMessages.delete(id); ports[0]?.close(); }
    }
  });
  window.parent.postMessage({
    jsonrpc: "2.0",
    method: "ui/notifications/sandbox-proxy-ready",
    params: { sandboxUrl: window.location.href },
  }, hostOrigin);
})();
</script>
</body>`;
}

function buildSandboxHostContentSecurityPolicy(
  csp?: SandboxHostCsp,
  frameAncestors?: readonly string[],
): string {
  const resources = csp?.resourceDomains ?? [];
  const media = csp?.mediaDomains ?? resources;
  const connections = csp?.connectDomains ?? [];
  const frames = csp?.frameDomains ?? [];
  const bases = csp?.baseUriDomains ?? [];
  const sources = (values: string[]) => (values.length > 0 ? values.join(" ") : "'none'");
  const directives = [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${resources.join(" ")}`.trim(),
    `style-src 'self' 'unsafe-inline' ${resources.join(" ")}`.trim(),
    `img-src 'self' data: ${resources.join(" ")}`.trim(),
    `media-src 'self' data: ${media.join(" ")}`.trim(),
    `connect-src ${sources(connections)}`,
    "webrtc 'block'",
    `frame-src ${sources(frames)}`,
    `base-uri ${bases.length > 0 ? bases.join(" ") : "'self'"}`,
    "object-src 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors ? (frameAncestors.length ? frameAncestors.join(" ") : "'none'") : "http: https:"}`,
  ];
  if (csp) {
    directives.splice(5, 0, `font-src 'self' ${resources.join(" ")}`.trim());
  }
  return directives.join("; ");
}
