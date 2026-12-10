const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { JSDOM, VirtualConsole } = require("jsdom");
const dir = "/workspace/.openclaw/task-notes/";
const htmlA = fs.readFileSync(dir+"mcp-secretref-explainer.inline.html", "utf8");
const htmlB = fs.readFileSync(dir+"mcp-secretref-review.inline.html", "utf8");
const results = [];
const check = (name, fn) => { fn(); results.push(name); };
const syntax = html => { for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]); };
const errors=[];
function dom(html, bridge) {
 const vc = new VirtualConsole();
 vc.on("jsdomError", err=>errors.push(err.message));
 return new JSDOM(html, {
  url:"https://widget.invalid/", runScripts:"dangerously", pretendToBeVisual:true, virtualConsole:vc,
  beforeParse(window) { if (bridge) window.openclaw={prompt:{send:bridge}}; }
 });
}
function change(window, node, value) { node.value=value;node.dispatchEvent(new window.Event("change",{bubbles:true})); }
async function flush() {await Promise.resolve();await Promise.resolve();await Promise.resolve();}
(async()=>{
 check("Both inline scripts parse",()=>{syntax(htmlA);syntax(htmlB);});
 const a=dom(htmlA), ad=a.window.document, ar=ad.querySelector("#mcp-handoff-explainer");
 check("Useful initial overview and four local navigation routes",()=>{
  assert.equal(ar.dataset.enhanced,"true");
  assert.equal(ar.querySelectorAll("[data-view]").length,4);
  assert.equal(ar.querySelectorAll("[data-view]:not([hidden])").length,1);
  assert.equal(ar.querySelector("[data-view]:not([hidden])").dataset.view,"overview");
  for(const link of ar.querySelectorAll("[data-route]")) {
   link.click();
   assert.equal(ar.querySelector("[data-view]:not([hidden])").dataset.view,link.dataset.route);
   assert.equal(link.getAttribute("aria-current"),"page");
  }
 });
 check("All three credential paths update their content and selected state",()=>{
  const expected={http:"opaque until the guarded send",stdio:"plaintext only at the intended child boundary",cli:"preserve custody"};
  for(const button of ar.querySelectorAll("[data-mode]")) {
   button.click();
   assert.ok(ar.querySelector("#mcp-flow-output").textContent.includes(expected[button.dataset.mode]));
   assert.equal(ar.querySelectorAll("[data-mode][aria-pressed=true]").length,1);
   assert.equal(ar.querySelectorAll("#mcp-flow-output .flow li").length,5);
  }
 });
 check("All six failure scenarios report distinct, correct states",()=>{
  const select=ar.querySelector("#mcp-scenario");
  const expected={rotation:"Ready: new snapshot",outage:"Stale: last-known-good",cold:"Cold: unavailable",strict:"Candidate rejected",saved:"Saved ≠ applied",cli:"Route unsupported"};
  assert.equal(select.options.length,6);
  for(const option of select.options) {
   change(a.window,select,option.value);
   assert.ok(ar.querySelector("#mcp-scenario-output").textContent.includes(expected[option.value]));
  }
  change(a.window,select,"saved");
  assert.ok(ar.querySelector("#mcp-scenario-output").textContent.includes("previous runtime may remain active"));
  assert.ok(ar.querySelector("#mcp-scenario-output").textContent.includes("forced-cold"));
 });
 check("External source links are HTTPS and isolated; no external script dependencies",()=>{
  for(const anchor of ar.querySelectorAll("a[href]")) {
   if(anchor.getAttribute("href").startsWith("#"))continue;
   assert.equal(new URL(anchor.href).protocol,"https:");
   assert.equal(anchor.target,"_blank");
   assert.ok(anchor.rel.includes("noopener")&&anchor.rel.includes("noreferrer"));
  }
  assert.equal(ar.querySelectorAll("script[src],iframe,img").length,0);
  assert.ok(!/<script[^>]+src=/.test(htmlA+htmlB));
 });
 const messages=[];
 const b=dom(htmlB,async text=>{messages.push(text);}), bd=b.window.document, br=bd.querySelector("#mcp-handoff-review");
 check("Review starts undecided and makes no submission",()=>{
  assert.equal(br.dataset.enhanced,"true");
  assert.equal(br.querySelectorAll("[data-decision]").length,4);
  assert.equal([...br.querySelectorAll("[data-decision]")].filter(n=>n.value==="").length,4);
  assert.equal(br.querySelector("#mcp-send-review").disabled,true);
  assert.equal(messages.length,0);
 });
 check("Review drafts preserve user text as text, not executable markup",()=>{
  change(b.window,br.querySelector("#mcp-review-d1"),"accept");
  change(b.window,br.querySelector("#mcp-review-d2"),"amend");
  change(b.window,br.querySelector("#mcp-note-d2"),'<img src=x onerror="window.BAD=true"> Keep $'+'{LITERAL}.');
  const preview=br.querySelector("#mcp-review-preview").value;
  assert.ok(preview.includes("Decision 1")&&preview.includes("Accept for the first implementation"));
  assert.ok(preview.includes("Request an amendment")&&preview.includes("$"+"{LITERAL}"));
  assert.equal(br.querySelectorAll("img").length,0);
  assert.equal(b.window.BAD,undefined);
  assert.equal(messages.length,0);
 });
 check("Maximum drafted notes stay within the 4000-character chat limit",()=>{
  for(const select of br.querySelectorAll("[data-decision]"))change(b.window,select,"question");
  for(const note of br.querySelectorAll("[data-note]"))change(b.window,note,"N".repeat(3000));
  change(b.window,br.querySelector("#mcp-review-general"),"G".repeat(3000));
  assert.ok(br.querySelector("#mcp-review-preview").value.length<=4000);
  assert.equal(br.querySelector("#mcp-send-review").disabled,false);
 });
 br.querySelector("#mcp-send-review").click(); await flush();
 check("Explicit click submits once to a mocked chat bridge, with identity and scope boundaries",()=>{
  assert.equal(messages.length,1);
  assert.ok(messages[0].includes("authenticated sender identity"));
  assert.ok(messages[0].includes("not implementation authorization"));
  assert.ok(messages[0].includes("Do not record approval for other reviewers"));
  assert.ok(!messages[0].startsWith("/"));
  assert.equal(br.querySelector("#mcp-send-review").disabled,true);
  br.querySelector("#mcp-send-review").click();
  assert.equal(messages.length,1);
 });
 br.querySelector("button[type=reset]").click();await flush();
 check("Clear affects only the local draft",()=>{
  assert.equal(br.querySelector("#mcp-review-preview").value,"");
  assert.equal(br.querySelector("#mcp-send-review").disabled,true);
  assert.equal(messages.length,1);
 });
 const c=dom(htmlB),cr=c.window.document.querySelector("#mcp-handoff-review");
 change(c.window,cr.querySelector("#mcp-review-d4"),"question");
 cr.querySelector("#mcp-send-review").click();await flush();
 check("Missing live bridge retains the draft with a copy-to-thread fallback",()=>{
  assert.ok(cr.querySelector("#mcp-review-status").textContent.includes("unavailable"));
  assert.ok(cr.querySelector("#mcp-review-preview").value.includes("Decision 4"));
 });
 const d=dom(htmlB,async()=>{throw new Error("synthetic failure");}),dr=d.window.document.querySelector("#mcp-handoff-review");
 change(d.window,dr.querySelector("#mcp-review-d3"),"amend");
 dr.querySelector("#mcp-send-review").click();await flush();
 check("Unconfirmed delivery warns against blind retry and keeps the draft",()=>{
  assert.ok(dr.querySelector("#mcp-review-status").textContent.includes("Check this thread before retrying"));
  assert.ok(dr.querySelector("#mcp-review-preview").value.includes("Decision 3"));
 });
 check("No DOM script errors",()=>assert.deepEqual(errors,[]));
 [a,b,c,d].forEach(instance=>instance.window.close());
 console.log(JSON.stringify({status:"passed",checks:results.length,results,scope:"jsdom / mocked chat bridge only; actual Control UI frame rendering and real submission are not verified"},null,2));
})().catch(err=>{console.error(err);process.exitCode=1;});