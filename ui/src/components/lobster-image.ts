import { canonicalLobsterLook, lobsterLookStyle } from "./lobster-pet-identity.ts";
import { renderLobsterSvg } from "./lobster-pet-look.tsx";
import { LOBSTER_PET_PALETTES } from "./lobster-pet-palettes.ts";

const PRESENTATION_PROPERTIES = [
  "color",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "opacity",
  "filter",
  "clip-path",
  "mask",
  "display",
  "visibility",
  "transform",
  "transform-origin",
  "transform-box",
  "shape-rendering",
  "paint-order",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "white-space",
] as const;

export async function loadLobsterImage(paletteId: string): Promise<HTMLImageElement | null> {
  const palette = LOBSTER_PET_PALETTES.find((entry) => entry.id === paletteId);
  if (!palette) {
    return null;
  }

  const host = document.createElement("div");
  try {
    const look = canonicalLobsterLook(palette);
    host.className = "lobster-pet lobster-pet--palette-" + palette.id;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText =
      lobsterLookStyle(look) +
      ";position:fixed;left:-10000px;top:0;bottom:auto;width:120px;height:105px;opacity:0;pointer-events:none;transform:none";
    document.body.append(host);
    const artwork = renderLobsterSvg(look, { standalone: true });
    const source = artwork.firstElementChild;
    if (!(source instanceof SVGSVGElement)) {
      return null;
    }
    host.append(artwork);

    const originals = [source, ...source.querySelectorAll<SVGElement>("*")];
    for (const element of originals) {
      element.style.setProperty("animation", "none", "important");
      element.style.setProperty("transition", "none", "important");
    }
    // SAFETY: DOM cloneNode preserves the concrete SVG root type.
    const clone = source.cloneNode(true) as SVGSVGElement;
    const copies = [clone, ...clone.querySelectorAll<SVGElement>("*")];
    for (const [index, original] of originals.entries()) {
      const copy = copies[index];
      if (!copy) {
        continue;
      }
      const computed = getComputedStyle(original);
      copy.removeAttribute("class");
      copy.removeAttribute("style");
      for (const property of PRESENTATION_PROPERTIES) {
        const value = computed
          .getPropertyValue(property)
          .replace(/url\(["']?[^)"']*#([^)"']+)["']?\)/g, 'url("#$1")');
        copy.style.setProperty(property, value);
      }
    }

    const bounds = source.getBBox();
    const viewBox = source.viewBox.baseVal;
    const x = Math.min(viewBox.x, bounds.x) - 4;
    const y = Math.min(viewBox.y, bounds.y) - 4;
    const width = Math.max(viewBox.x + viewBox.width, bounds.x + bounds.width) - x + 4;
    const height = Math.max(viewBox.y + viewBox.height, bounds.y + bounds.height) - y + 4;
    clone.setAttribute("viewBox", [x, y, width, height].join(" "));
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));
    const image = new Image();
    image.src =
      "data:image/svg+xml;charset=utf-8," +
      encodeURIComponent(new XMLSerializer().serializeToString(clone));
    await image.decode();
    return image;
  } catch {
    return null;
  } finally {
    host.remove();
  }
}
