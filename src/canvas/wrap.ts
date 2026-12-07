import { WIDGET_CDN_ORIGINS } from "../plugin-sdk/widget-html.js";
import { escapeHtml } from "../shared/html-escape.js";
import { WIDGET_BASE_STYLES } from "../shared/widget-base-styles.js";
import { WIDGET_MEDIA_SOURCES } from "../shared/widget-media.js";
import { WIDGET_THEME_MESSAGE_TYPE, WIDGET_THEME_TOKENS } from "../shared/widget-theme.js";

// Serialized into the trusted wrapper before any widget-authored script runs.
// Geometry and bounded DOM labels only; this channel cannot save a comment.
const WIDGET_INSPECTOR_SCRIPT = String.raw`(function installWidgetInspector(port             ) {
  if (typeof document.elementFromPoint !== "function") {
    return;
  }
  const listen = window.addEventListener.bind(window);
  const post = port.postMessage.bind(port);
  const call = Function.prototype.call.bind(Function.prototype.call);
  const dataOf = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data") .get ;
  const targetAt = document.elementFromPoint.bind(document);
  const boundsOf = Element.prototype.getBoundingClientRect;
  const attr = Element.prototype.getAttribute;
  const tagOf = Object.getOwnPropertyDescriptor(Element.prototype, "localName") .get ;
  const textOf = Object.getOwnPropertyDescriptor(Node.prototype, "textContent") .get ;
  const slice = String.prototype.slice;
  const stop = Event.prototype.stopImmediatePropagation;
  const prevent = Event.prototype.preventDefault;
  const raf = window.requestAnimationFrame.bind(window);
  let inspection = 0;
  let pointer                                      ;
  let pending = false;
  let lastHover = "";
  const stringify = JSON.stringify;
  const rectValues = ["left", "top", "right", "bottom"].map(
    (key) => Object.getOwnPropertyDescriptor(DOMRectReadOnly.prototype, key) .get ,
  );
  const target = () => {
    const element = pointer && targetAt(pointer.x, pointer.y);
    if (!element) return;
    const tag         = call(tagOf, element);
    if (tag === "html" || tag === "body" || tag === "iframe") return;
    const rect = call(boundsOf, element);
    return {
      element,
      tag,
      left: call(rectValues[0], rect),
      top: call(rectValues[1], rect),
      right: call(rectValues[2], rect),
      bottom: call(rectValues[3], rect),
    };
  };
  const hover = () => {
    if (!inspection || pending) return;
    pending = true;
    raf(() => {
      pending = false;
      if (!inspection) return;
      const hit = target();
      const rect = hit && { left: hit.left, top: hit.top, right: hit.right, bottom: hit.bottom };
      const next = stringify(rect ?? null);
      if (next !== lastHover) {
        lastHover = next;
        post({ type: "openclaw:widget-inspect-hover", inspection, rect });
      }
    });
  };
  const end = () => {
    post({ type: "openclaw:widget-inspect-cancel", inspection });
    inspection = 0;
    pointer = undefined;
  };
  port.addEventListener("message", (event) => {
    const data = call(dataOf, event);
    if (data?.type === "openclaw:widget-prompt-host-ready") {
      post({ type: "openclaw:widget-inspect-ready" });
    } else if (
      data?.type === "openclaw:widget-inspect-mode" &&
      typeof data.inspection === "number"
    ) {
      inspection = data.inspection;
      pointer = undefined;
      lastHover = "";
    }
  });
  listen(
    "pointermove",
    (event) => {
      if (inspection && event.isTrusted) {
        pointer = { x: event.clientX, y: event.clientY };
        hover();
      }
    },
    true,
  );
  listen(
    "pointerout",
    (event) => {
      if (event.isTrusted && !event.relatedTarget) {
        pointer = undefined;
        hover();
      }
    },
    true,
  );
  listen("scroll", hover, true);
  listen("resize", hover);
  const intercept = (event       ) => {
    if (!inspection || !event.isTrusted) return;
    call(prevent, event);
    call(stop, event);
  };
  listen("pointerdown", intercept, true);
  listen("pointerup", intercept, true);
  listen("auxclick", intercept, true);
  listen("contextmenu", intercept, true);
  listen(
    "click",
    (event) => {
      if (!inspection || !event.isTrusted) return;
      intercept(event);
      if (event.button !== 0 || event.detail === 0) return;
      pointer = { x: event.clientX, y: event.clientY };
      const hit = target();
      if (!hit) return;
      const { element, tag, ...rect } = hit;
      const id = call(slice, call(attr, element, "id") ?? "", 0, 80);
      const text = call(
        slice,
        call(attr, element, "aria-label") ||
          call(attr, element, "alt") ||
          call(attr, element, "title") ||
          call(textOf, element) ||
          "",
        0,
        240,
      );
      post({ type: "openclaw:widget-inspect-pick", inspection, rect, tag, id, text });
      // Remain armed until the host retires this mode; a double-click must not activate the widget.
    },
    true,
  );
  listen(
    "keydown",
    (event) => {
      if (!inspection || !event.isTrusted) return;
      if (event.key === "Escape") {
        intercept(event);
        end();
      } else if (event.key === "Enter" || event.key === " ") {
        intercept(event);
      }
    },
    true,
  );
})(c.port1);`;

// Before an iframe gets its viewport width, wrapped text can produce a real but
// unusable height. ResizeObserver reports again when the document receives layout.
const WIDGET_BODY_HEIGHT =
  "window.innerWidth>0&&Math.ceil(Math.max(b.scrollHeight,b.offsetHeight,b.getBoundingClientRect().height))";
// The existing post-render chat-host message confirms geometry in saved documents, too.
export const WIDGET_SIZE_CONFIRMATION_HTML =
  "<script>(()=>{const parent=window.parent;const post=parent.postMessage.bind(parent);" +
  'addEventListener("message",event=>{if(event.source!==parent||event.data?.type!=="openclaw:widget-chat-host"||event.data.measure!==true)return;' +
  `const b=document.body;if(b){const height=${WIDGET_BODY_HEIGHT};if(height)post({type:"openclaw:widget-size",height},"*");}});})();</script>`;

type WidgetDocumentOptions = {
  connectOrigins?: readonly string[];
  scriptOrigins?: readonly string[];
};

/** Wraps agent-authored widget markup in the stable isolated Canvas document shell. */
export function buildWidgetDocument(
  title: string,
  widgetCode: string,
  options: WidgetDocumentOptions = {},
): string {
  const isSvg = /^<svg/i.test(widgetCode);
  const bodyClass = isSvg ? ' class="svg-widget"' : "";
  // CSP admits public CDN assets but keeps data connections separate; preview metadata
  // prevents the iframe from inheriting same-origin access to the parent application.
  // The embedding bridge lets a host fit the iframe to its content. Private
  // scroll authority belongs to the sandbox runtime, which also covers saved
  // widget documents without rewriting their approved bytes.
  const sizeReporter =
    "<script>(()=>{if(!window.parent||window.parent===window)return;" +
    "const parent=window.parent;const post=parent.postMessage.bind(parent);" +
    "const listen=window.addEventListener.bind(window);" +
    // documentElement.scrollHeight reports the viewport for short content, so
    // measure the body box, which tracks the actual widget height.
    "let last=0;const report=()=>{const b=document.body;if(!b)return;" +
    `const h=${WIDGET_BODY_HEIGHT};` +
    'if(h&&h!==last){last=h;post({type:"openclaw:widget-size",height:h},"*");}};' +
    "listen('load',report);new ResizeObserver(report).observe(document.body);" +
    "setTimeout(report,50);setTimeout(report,500);})();</script>";
  // This bridge precedes widget code and snapshots every authority-bearing
  // primitive. Inline chat keeps its private prompt port; board hosting adopts
  // the view ticket and routes every host API over one request channel.
  // The activation listeners are that channel's navigation half: the frame
  // sandbox grants no popups, so only a trusted new-tab activation on a
  // ticketed board widget's http(s) anchor reaches the host. Widening the
  // trusted/ticketed/http(s) gates hands ungranted widgets an outbound channel
  // that the `connect-src` CSP in board-sandbox.ts otherwise denies. The
  // activation predicate mirrors ui/src/app/native-link-routing.ts so widget
  // links honor the same primary-click and middle-button contract; listening on
  // bubble rather than capture keeps a widget's own preventDefault effective.
  const widgetBridge =
    '<script>(()=>{if(!window.parent||window.parent===window||Object.prototype.hasOwnProperty.call(window,"openclaw"))return;' +
    "const parent=window.parent;const post=parent.postMessage.bind(parent);" +
    "const P=Promise;const then=P.prototype.then;const ErrorCtor=Error;" +
    "const stringify=String;const freeze=Object.freeze;const define=Object.defineProperty;" +
    "const push=Array.prototype.push;const shift=Array.prototype.shift;" +
    "const listen=window.addEventListener.bind(window);const path=Event.prototype.composedPath;" +
    "const prevent=Event.prototype.preventDefault;const test=RegExp.prototype.test;" +
    "const later=setTimeout.bind(window);const cancel=clearTimeout.bind(window);" +
    // Widget code can replace MessageEvent.prototype.data to receive these
    // private ports as `this`; reading through the captured getter denies it.
    'const apply=Reflect.apply;const dataOf=Object.getOwnPropertyDescriptor(MessageEvent.prototype,"data").get;' +
    "const c=new MessageChannel();" +
    "const promptPost=c.port1.postMessage.bind(c.port1);" +
    WIDGET_INSPECTOR_SCRIPT +
    "const b=new MessageChannel();const bridgePost=b.port1.postMessage.bind(b.port1);" +
    "const promptWaiting=[];let inlinePromptReady=false;" +
    'c.port1.addEventListener("message",event=>{if(apply(dataOf,event,[])?.type!=="openclaw:widget-prompt-host-ready"||inlinePromptReady)return;' +
    "inlinePromptReady=true;while(promptWaiting.length){const entry=shift.call(promptWaiting);if(entry)entry.inline();}});c.port1.start();" +
    "let act=null;" +
    "try{const ua=navigator.userActivation;" +
    'const d=ua&&Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ua),"isActive");' +
    "if(d&&d.get)act=d.get.bind(ua);}catch{}" +
    'post({type:"openclaw:widget-prompt-offer"},"*",[c.port2]);' +
    'post({type:"openclaw:widget-bridge-port-offer"},"*",[b.port2]);' +
    "let ticket=null;let controlUiBaseUrl=null;let sequence=0;let hostInitExpired=false;const pending=new Map();const waiting=[];" +
    'const initTimer=later(()=>{hostInitExpired=true;while(waiting.length){const entry=shift.call(waiting);if(entry)entry.reject(new ErrorCtor("widget host capabilities unavailable"));}' +
    'while(promptWaiting.length){const entry=shift.call(promptWaiting);if(entry)entry.reject(new ErrorCtor("widget prompt host unavailable"));}},5000);' +
    'b.port1.addEventListener("message",event=>{const data=apply(dataOf,event,[]);' +
    'if(data?.type==="openclaw:widget-host-init"&&typeof data.ticket==="string"){ticket=data.ticket;' +
    'const base=data.controlUiBaseUrl;controlUiBaseUrl=typeof base==="string"&&/^https?:\\/\\//.test(base)?base:null;' +
    'bridgePost({type:"openclaw:widget-host-init-ack",ticket});cancel(initTimer);' +
    "while(waiting.length){const entry=shift.call(waiting);if(entry)entry.send();}" +
    "while(promptWaiting.length){const entry=shift.call(promptWaiting);if(entry)entry.send();}return;}" +
    'if(data?.type!=="openclaw:widget-bridge-response"||typeof data.id!=="string")return;' +
    "const entry=pending.get(data.id);if(!entry)return;pending.delete(data.id);" +
    'if(data.ok===true)entry.resolve(data.result);else entry.reject(new ErrorCtor(typeof data.error==="string"?data.error:"widget host request failed"));});b.port1.start();' +
    'const request=(method,params)=>new P((resolve,reject)=>{const send=()=>{const id="widget-"+(++sequence);' +
    "pending.set(id,{resolve,reject});" +
    'try{bridgePost({type:"openclaw:widget-bridge-request",id,method,params,ticket});}' +
    "catch(error){pending.delete(id);reject(error);}};" +
    'if(ticket)send();else if(hostInitExpired)reject(new ErrorCtor("widget host capabilities unavailable"));' +
    "else push.call(waiting,{send,reject});});" +
    "const activate=event=>{if(event.isTrusted!==true||!ticket||event.defaultPrevented||event.shiftKey||event.altKey)return;" +
    'const auxiliary=event.type==="auxclick"&&event.button===1;' +
    'if(!auxiliary&&!(event.type==="click"&&event.button===0))return;' +
    'for(let index=0,entries=path.call(event);index<entries.length;index++){const anchor=entries[index];if(anchor?.tagName!=="A")continue;' +
    'const url=anchor.href;if(!url)continue;if(!auxiliary&&anchor.target!=="_blank")return;' +
    "if(!test.call(/^https?:\\/\\//i,url))return;" +
    'prevent.call(event);then.call(request("host.open",{url}),()=>{},()=>{});return;}};' +
    'listen("click",activate);listen("auxclick",activate);' +
    "const sendPrompt=text=>{if(!act||act()!==true)return P.resolve(false);const value=stringify(text);" +
    'if(ticket)return request("prompt.send",{text:value});return new P((resolve,reject)=>{' +
    'const send=()=>{const result=request("prompt.send",{text:value});then.call(result,resolve,reject);};' +
    'const inline=()=>{promptPost({type:"openclaw:widget-prompt",prompt:value});resolve(true);};' +
    'if(inlinePromptReady)inline();else if(hostInitExpired)reject(new ErrorCtor("widget prompt host unavailable"));' +
    "else push.call(promptWaiting,{send,inline,reject});});};" +
    'const host={};define(host,"controlUiBaseUrl",{enumerable:true,get:()=>controlUiBaseUrl});freeze(host);' +
    "const api=freeze({host," +
    'prompt:freeze({send:sendPrompt}),state:freeze({emit:payload=>request("state.emit",{payload})}),' +
    'data:freeze({read:(bindingId,params)=>request("data.read",{bindingId:stringify(bindingId),params}),query:queryName=>request("data.query",{queryName:stringify(queryName)})}),' +
    'action:freeze({run:(action,params)=>request("action.run",{action:stringify(action),params:params===undefined?{}:params})}),' +
    'cron:freeze({trigger:jobId=>request("cron.trigger",{jobId:stringify(jobId)})})});' +
    'define(window,"openclaw",{value:api,writable:false,configurable:false});' +
    "window.sendPrompt=text=>{void sendPrompt(text);};" +
    'define(window,"sendPrompt",{value:window.sendPrompt,writable:false,configurable:false});' +
    'post({type:"openclaw:widget-bridge-ready"},"*");})();</script>';
  const errorBridge =
    "<script>(()=>{if(!window.parent||window.parent===window)return;" +
    "const post=window.parent.postMessage.bind(window.parent);const listen=window.addEventListener.bind(window);" +
    "const stringify=String;const slice=Function.prototype.call.bind(String.prototype.slice);" +
    "const charCodeAt=Function.prototype.call.bind(String.prototype.charCodeAt);" +
    "const clip=(text,max)=>{const last=charCodeAt(text,max-1);const next=charCodeAt(text,max);" +
    "return slice(text,0,last>=0xd800&&last<=0xdbff&&next>=0xdc00&&next<=0xdfff?max-1:max);};" +
    "const replace=Function.prototype.call.bind(String.prototype.replace);const integer=Number.isInteger;" +
    "const seen=new Set();const has=seen.has.bind(seen);const add=seen.add.bind(seen);let count=0;" +
    "const report=(event,rejection)=>{try{if(count>=3)return;" +
    'if(!rejection&&typeof event.message!=="string"&&!event.error)return;' +
    "const reason=rejection?event.reason:undefined;" +
    "const message=clip(stringify(rejection?(reason?.message??reason):(event.error?.message??event.message)),500);" +
    "if(has(message))return;" +
    'const data={type:"openclaw:widget-runtime-error",message};' +
    'if(typeof event.filename==="string"){const source=clip(replace(replace(event.filename,/[?#].*$/,""),/^.*[\\\\/]/,""),200);if(source)data.source=source;}' +
    "if(integer(event.lineno))data.line=event.lineno;if(integer(event.colno))data.column=event.colno;" +
    'add(message);count++;post(data,"*");}catch{}};' +
    'listen("error",event=>report(event,false),true);listen("unhandledrejection",event=>report(event,true),true);})();</script>';
  /*
   * The host may push a new theme after every theme change. Each message is a
   * full snapshot: omitted or invalid tokens are removed so a theme switch
   * falls back to the baked palette instead of keeping stale inline values.
   * Only the fixed widget token allowlist crosses the frame boundary, and the
   * native style setters are captured before widget code can patch them.
   */
  const themeBridge =
    "<script>(()=>{if(!window.parent||window.parent===window)return;" +
    "const root=document.documentElement;const set=root.style.setProperty.bind(root.style);" +
    "const rm=root.style.removeProperty.bind(root.style);" +
    `const keys=${JSON.stringify(WIDGET_THEME_TOKENS)};` +
    'addEventListener("message",event=>{if(event.source!==window.parent)return;' +
    `const data=event.data;if(!data||data.type!==${JSON.stringify(WIDGET_THEME_MESSAGE_TYPE)}||` +
    'typeof data.tokens!=="object"||data.tokens===null)return;' +
    "for(const key of keys){const raw=data.tokens[key];" +
    'const value=typeof raw==="string"?raw.trim():"";' +
    'if(value&&value.length<=256)set("--"+key,value);else rm("--"+key);}' +
    'if(data.mode==="light"||data.mode==="dark")set("color-scheme",data.mode);});})();</script>';
  const chatHostBridge =
    "<script>(()=>{if(!window.parent||window.parent===window)return;" +
    'addEventListener("message",event=>{if(event.source===window.parent&&event.data?.type==="openclaw:widget-chat-host")' +
    'document.documentElement.classList.add("openclaw-chat-host");});})();</script>';
  /*
   * Snapshot requests come from the embedding parent and replies return only
   * there. Capture the response channel and rendering primitives before widget
   * code can patch them; the widget still owns the document being rendered.
   */
  const snapshotBridge =
    "<script>(()=>{if(!window.parent||window.parent===window)return;" +
    "const parent=window.parent;const post=(message,origin)=>parent.postMessage(message,origin);" +
    "const listen=window.addEventListener.bind(window);" +
    "const clone=Node.prototype.cloneNode;const query=Element.prototype.querySelectorAll;" +
    "const queryDocument=document.querySelectorAll.bind(document);" +
    "const item=NodeList.prototype.item;const remove=Node.prototype.removeChild;" +
    "const replace=Node.prototype.replaceChild;" +
    'const getParent=Object.getOwnPropertyDescriptor(Node.prototype,"parentNode")?.get;' +
    "const names=Element.prototype.getAttributeNames;const getAttr=Element.prototype.getAttribute;" +
    "const setAttr=Element.prototype.setAttribute;" +
    "const serializer=new XMLSerializer();const serialize=serializer.serializeToString.bind(serializer);" +
    "const create=document.createElement.bind(document);const styles=getComputedStyle.bind(window);" +
    "const getProperty=CSSStyleDeclaration.prototype.getPropertyValue;" +
    "const getContext=HTMLCanvasElement.prototype.getContext;" +
    "const toDataURL=HTMLCanvasElement.prototype.toDataURL;" +
    'const setWidth=Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype,"width")?.set;' +
    'const setHeight=Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype,"height")?.set;' +
    'const setFill=Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype,"fillStyle")?.set;' +
    "const fill=CanvasRenderingContext2D.prototype.fillRect;" +
    "const draw=CanvasRenderingContext2D.prototype.drawImage;" +
    "const add=EventTarget.prototype.addEventListener;const ImageCtor=Image;" +
    'const setSrc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src")?.set;' +
    "const encode=encodeURIComponent;const P=Promise;const ErrorCtor=Error;const stringify=String;" +
    "const max=Math.max.bind(Math);const min=Math.min.bind(Math);const ceil=Math.ceil.bind(Math);" +
    'listen("message",event=>{if(event.source!==parent)return;' +
    'const data=event.data;if(!data||data.type!=="openclaw:widget-snapshot-request"||typeof data.id!=="string")return;' +
    "void (async()=>{try{const body=document.body;" +
    "const width=max(1,body.scrollWidth);const height=max(1,body.scrollHeight);" +
    'const root=clone.call(document.documentElement,true);const scripts=query.call(root,"script");' +
    "for(let index=scripts.length-1;index>=0;index--){const script=item.call(scripts,index);" +
    "if(script&&getParent){const owner=getParent.call(script);if(owner)remove.call(owner,script);}}" +
    'const liveCanvases=queryDocument("canvas");const clonedCanvases=query.call(root,"canvas");' +
    "for(let index=0;index<liveCanvases.length;index++){const live=item.call(liveCanvases,index);" +
    "const cloned=item.call(clonedCanvases,index);if(!live||!cloned||!getParent||!setSrc)continue;" +
    'const image=create("img");for(const name of names.call(cloned)){const value=getAttr.call(cloned,name);' +
    'if(value!==null)setAttr.call(image,name,value);}setSrc.call(image,toDataURL.call(live,"image/png"));' +
    "const owner=getParent.call(cloned);if(owner)replace.call(owner,image,cloned);}" +
    'const svg=\'<svg xmlns="http://www.w3.org/2000/svg" width="\'+width+\'" height="\'+height+\'"><foreignObject width="100%" height="100%">\'+serialize(root)+"</foreignObject></svg>";' +
    'const url="data:image/svg+xml;charset=utf-8,"+encode(svg);' +
    "const image=new ImageCtor();await new P((resolve,reject)=>{" +
    'add.call(image,"load",resolve,{once:true});add.call(image,"error",()=>reject(new ErrorCtor("widget snapshot image failed to load")),{once:true});' +
    'if(!setSrc)throw new ErrorCtor("widget snapshot image source unavailable");setSrc.call(image,url);});' +
    'const canvas=create("canvas");const scale=min(window.devicePixelRatio||1,2);' +
    'if(!setWidth||!setHeight)throw new ErrorCtor("widget snapshot canvas dimensions unavailable");' +
    "const canvasWidth=ceil(width*scale);const canvasHeight=ceil(height*scale);" +
    'if(canvasWidth>16384||canvasHeight>16384||canvasWidth*canvasHeight>16777216)throw new ErrorCtor("widget snapshot dimensions exceed limit");' +
    "setWidth.call(canvas,canvasWidth);setHeight.call(canvas,canvasHeight);" +
    'const context=getContext.call(canvas,"2d");if(!context||!setFill)throw new ErrorCtor("widget snapshot canvas unavailable");' +
    'setFill.call(context,getProperty.call(styles(document.documentElement),"--surface"));' +
    "fill.call(context,0,0,canvasWidth,canvasHeight);draw.call(context,image,0,0,canvasWidth,canvasHeight);" +
    'post({type:"openclaw:widget-snapshot",id:data.id,dataUrl:toDataURL.call(canvas,"image/png"),width,height},"*");' +
    '}catch(error){post({type:"openclaw:widget-snapshot",id:data.id,error:stringify(error)},"*");}})();});})();</script>';
  const connectSources = options.connectOrigins?.length
    ? options.connectOrigins.join(" ")
    : "'none'";
  const cdnSources = WIDGET_CDN_ORIGINS.join(" ");
  const scriptSources = [...WIDGET_CDN_ORIGINS, ...(options.scriptOrigins ?? [])].join(" ");
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cdnSources}; script-src 'unsafe-inline' ${scriptSources}; font-src data: ${cdnSources}; img-src data:; media-src data: ${WIDGET_MEDIA_SOURCES.join(" ")}; connect-src ${connectSources};"><title>${escapeHtml(title)}</title><style>${WIDGET_BASE_STYLES}</style></head><body${bodyClass}>${widgetBridge}${errorBridge}${themeBridge}${chatHostBridge}${snapshotBridge}${sizeReporter}${widgetCode}</body></html>`;
}
