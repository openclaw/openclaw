import { expect, it } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { MiddleTruncated, splitEnd } from "./middle-truncated.tsx";
import "../../styles.css";

async function widestBlank(png: string) {
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  const inked: number[] = [];
  for (let x = 0; x < image.width; x++) {
    for (let y = 0; y < image.height; y++) {
      if (data[(y * image.width + x) * 4]! < 200) {
        inked.push(x);
        break;
      }
    }
  }
  return Math.max(...inked.map((x, index) => (index ? x - inked[index - 1]! : 0)));
}

it.runIf("__vitest_browser__" in globalThis).each(["Helvetica, Arial, sans-serif", "monospace"])(
  "joins the ending to the ellipsis at every width in %s",
  async (fontFamily) => {
    const { page } = await import("vitest/browser");
    const name = "production_documentation_search_index_for_knowledge_base_north";
    const view = mountSolid(() => (
      <div
        style={{
          "font-family": fontFamily,
          "font-size": "14px",
          "line-height": "20px",
          background: "white",
          color: "black",
        }}
      >
        <div data-case="joined" style={{ width: "max-content" }}>
          production_docum…e_base_north
        </div>
        <div data-case="label">
          <MiddleTruncated {...splitEnd(name)} />
        </div>
      </div>
    ));
    const joined = view.container.querySelector<HTMLElement>('[data-case="joined"]')!;
    const label = view.container.querySelector<HTMLElement>('[data-case="label"]')!;
    const blank = async (element: HTMLElement) =>
      widestBlank(await page.elementLocator(element).screenshot({ save: false }));
    const expected = await blank(joined);
    for (const width of [170, 173, 176, 179, 182, 185, 188]) {
      label.style.width = `${width}px`;
      expect(await blank(label), `${width}px`).toBeLessThanOrEqual(expected + 1);
    }
    expect(label.textContent).toBe(name);
  },
);
