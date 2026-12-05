import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Google plan picker expiry proof" });
const viewport = {width: 1160, height: 790};
const plan = [["gemini-4-hydrogen", "Gemini 4 Hydrogen"], ["gemini-4-neon", "Gemini 4 Neon"], ["gemini-4-carbon", "Gemini 4 Carbon"], ["gemini-flash-lite-latest", "Gemini Flash Lite Latest"], ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"]];
suite.define(() => {
  it.each(["before", "after"] as const)("captures %s picker", async (stage) => {
    await suite.withPage({ locale: "en-US", colorScheme: "dark", viewport }, async ({page}) => {
      const models = [{provider:"fixture", providerName:"Fixture", id:"fixture-chat", name:"Fixture chat", available:true}, ...stage === "after" ? plan.map(([id,name])=>({provider:"google",providerName:"Google AI Studio",id,name,available:true})) : []];
      const gateway = await installMockGateway(page, { models, historyMessages: [], methodResponses: {"models.list": {models}, "sessions.list": {ts:1,path:"",count:1,sessions:[{key:"agent:main:main",kind:"direct",updatedAt:1,sessionId:"picker-proof",model:"fixture-chat",modelProvider:"fixture"}],defaults:{model:"fixture-chat",modelProvider:"fixture",contextTokens:null}}}});
      await page.goto(suite.server.baseUrl + "chat");
      await gateway.waitForRequest("models.list");
      const picker = page.locator('openclaw-chat-pane[aria-hidden="false"] details.chat-controls__model-picker').first();
      await picker.locator("summary").click();
      const overlay = picker.locator("[data-anchored-overlay]").first();
      await overlay.waitFor();
      const google = picker.locator('[data-chat-model-provider-toggle="google"]');
      if (stage === "after") {
        await google.click();
        await expect.poll(() => picker.locator('[data-chat-model-option^="google/"]').count()).toBe(5);
      } else {
        await expect.poll(() => google.count()).toBe(0);
        await expect.poll(() => picker.locator('[data-chat-model-option^="google/"]').count()).toBe(0);
      }
      const frame = await takeControlUiScreenshotFrame(page, overlay, [overlay], {elements:[overlay],animations:"disabled"});
      const out = process.env.GEMINI_PICKER_PROOF_DIR!;
      await mkdir(out,{recursive:true});
      await writeFile(path.join(out,stage+".png"),frame.png);
      const bounds = frame.elements[0]!.bounds;
      await writeFile(path.join(out,stage+"-annotated.png"), await rasterizeProofAnnotations(suite.browser, {viewport, scale:await page.evaluate(()=>devicePixelRatio), image:frame.png, annotations:[{kind:"outline", rect:bounds, text:stage==="before" ? "Google plan options missing" : "Five Google plan options available", color:"#64d8ff", labelAt:{x:Math.max(12,bounds.x), y:Math.max(12,bounds.y-52)}}]}));
    });
  });
});
