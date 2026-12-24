import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { nextFrame } from "../test-helpers/modal-dialog.ts";
import "./base.css";
import "./layout.css";
import "./settings.css";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");
let host: HTMLDivElement | undefined;

afterEach(() => {
  host?.remove();
  host = undefined;
});

function mountSettingsContent(variant: string) {
  host = document.createElement("div");
  host.className = "shell shell--settings";
  host.innerHTML = `
    <main class="content ${variant}"
      style="box-sizing: border-box; width: 1152px; height: 600px">
      <section class="settings-page" style="height: 200px">Appearance</section>
    </main>`;
  document.body.append(host);
  return {
    content: expectDefined(host.querySelector<HTMLElement>(".content"), ".content"),
    page: expectDefined(host.querySelector<HTMLElement>(".settings-page"), ".settings-page"),
  };
}

describe.skipIf(!hasBrowserLayout)("Settings content scrollbar gutter", () => {
  it("keeps the page column fixed when a tab switch changes overflow", async () => {
    const { content, page } = mountSettingsContent("content--settings-page");
    const measure = () => ({
      clientWidth: content.clientWidth,
      left: page.getBoundingClientRect().left,
      right: page.getBoundingClientRect().right,
    });
    const short = measure();

    page.style.height = "1200px";
    await nextFrame();

    expect(measure()).toEqual(short);
    expect(getComputedStyle(content).scrollbarGutter).toBe("stable");
  });

  it.each(["content--chat", "content--custodian", "content--logs-page", "content--terminal-page"])(
    "leaves non-scrolling %s content without a gutter",
    (variant) => {
      const { content } = mountSettingsContent(variant);

      expect(getComputedStyle(content).scrollbarGutter).toBe("auto");
    },
  );
});
