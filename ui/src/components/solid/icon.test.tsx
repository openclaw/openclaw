import { cleanup, render } from "@solidjs/testing-library";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { navigationFilledIconNames } from "../icon-data-navigation.ts";
import { BrandIcon, Icon, KeyboardIcon, type IconName } from "./icon.tsx";

afterEach(cleanup);

const svgNamespace = "http://www.w3.org/2000/svg";

describe("Solid icons", () => {
  it("updates geometry and inline presentation across stroke, filled, and custom-viewbox icons", () => {
    const [name, setName] = createSignal<IconName>("copy");
    const view = render(() => (
      <Icon name={name()} class="surface-icon" style={{ width: "16px" }} />
    ));
    const svg = view.container.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.getAttribute("stroke-width")).toBe("2");
    expect(svg.getAttribute("stroke-linecap")).toBe("round");
    expect(svg.getAttribute("stroke-linejoin")).toBe("round");
    expect(svg.classList.contains("surface-icon")).toBe(true);
    expect(svg.style.width).toBe("16px");
    expect(svg.querySelector("rect")?.getAttribute("width")).toBe("14");
    expect(svg.querySelector("path")?.getAttribute("d")).toBe(
      "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
    );

    setName("lightbulb");
    flush();
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.querySelectorAll("path")).toHaveLength(3);

    setName("gripVertical");
    flush();
    expect(svg.querySelector("rect")).toBeNull();
    const dots = [...svg.querySelectorAll("circle")];
    expect(dots).toHaveLength(6);
    expect(dots.every((dot) => dot.getAttribute("fill") === "currentColor")).toBe(true);
    expect(dots.every((dot) => dot.getAttribute("stroke") === "none")).toBe(true);

    setName("mark");
    flush();
    expect(svg.getAttribute("viewBox")).toBe("0 0 120 120");
    expect(svg.querySelector("rect")?.getAttribute("rx")).toBe("28");
    expect(svg.querySelector("path")?.getAttribute("stroke-width")).toBe("11");
    expect([...svg.querySelectorAll("*")].every((node) => node.namespaceURI === svgNamespace)).toBe(
      true,
    );
  });

  it("renders gradient, brand, and keyboard shapes in the SVG namespace", () => {
    const view = render(() => (
      <>
        <Icon name="lobster" />
        <BrandIcon name="github" class="brand-icon" />
        <KeyboardIcon symbol="⌘" style={{ "stroke-width": "2.3" }} />
      </>
    ));
    const svgs = [...view.container.querySelectorAll("svg")];
    expect(svgs).toHaveLength(3);
    expect(svgs[0]?.getAttribute("viewBox")).toBe("0 0 120 120");
    const gradientId = svgs[0]?.querySelector("linearGradient")?.getAttribute("id");
    expect(gradientId).toMatch(/^lob-g-/u);
    expect(svgs[0]?.querySelectorAll("stop")).toHaveLength(2);
    expect(svgs[0]?.querySelector("path")?.getAttribute("fill")).toBe(`url(#${gradientId})`);
    expect(svgs[1]?.getAttribute("width")).toBe("16");
    expect(svgs[1]?.classList.contains("icon--filled")).toBe(true);
    expect(svgs[1]?.classList.contains("brand-icon")).toBe(true);
    expect(svgs[1]?.getAttribute("stroke")).toBe("none");
    expect(svgs[2]?.style.strokeWidth).toBe("2.3");
    expect(
      [...view.container.querySelectorAll("*")].every((node) => node.namespaceURI === svgNamespace),
    ).toBe(true);
  });

  it("gives each masked icon instance its own mask id", () => {
    const view = render(() => (
      <>
        <Icon name="usageFilled" />
        <Icon name="usageFilled" />
      </>
    ));
    const masks = [...view.container.querySelectorAll("mask")].map((mask) => mask.id);
    const references = [...view.container.querySelectorAll("[mask]")].map((node) =>
      node.getAttribute("mask"),
    );
    expect(new Set(masks).size).toBe(2);
    expect(references).toEqual(masks.map((id) => `url(#${id})`));
  });

  it("keeps filled navigation shapes stroke-free so translucent ink never double-composites", () => {
    for (const filledName of Object.values(navigationFilledIconNames)) {
      const view = render(() => <Icon name={filledName} />);
      const filledShapes = [...view.container.querySelectorAll('svg [fill="currentColor"]')];
      expect(filledShapes.length, filledName).toBeGreaterThan(0);
      for (const shape of filledShapes) {
        const ownOrGroupStroke =
          shape.getAttribute("stroke") ??
          shape.closest("[stroke]:not(svg)")?.getAttribute("stroke");
        expect(ownOrGroupStroke, `${filledName} ${shape.tagName}`).toBe("none");
      }
      view.unmount();
    }
  });

  it("keeps independent instances and only exposes explicitly named icons to assistive technology", () => {
    const [label, setLabel] = createSignal<string | undefined>("Information");
    const view = render(() => (
      <>
        <Icon name="info" aria-label={label()} />
        <Icon name="info" />
      </>
    ));
    const svgs = [...view.container.querySelectorAll("svg")];
    expect(view.getByRole("img", { name: "Information" })).toBe(svgs[0]);
    expect(svgs[0]).not.toBe(svgs[1]);
    expect(svgs[1]?.getAttribute("aria-hidden")).toBe("true");
    setLabel(undefined);
    flush();
    expect(view.queryByRole("img")).toBeNull();
    expect(svgs[0]?.getAttribute("aria-hidden")).toBe("true");
    const independent = render(() => <Icon name="info" />);
    const independentSvg = independent.container.querySelector("svg");
    expect(svgs[0]).not.toBe(independentSvg);
    view.unmount();
    expect(independentSvg?.isConnected).toBe(true);
  });
});
