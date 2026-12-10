import { expect, it } from "vitest";
import catalogStyles from "./plugins.css?inline";

it("distinguishes the selected catalog filter from idle filters in the row layout", () => {
  const style = document.createElement("style");
  style.textContent = catalogStyles;
  const row = document.createElement("div");
  row.className = "plugin-catalog-results--rows";
  row.style.cssText =
    "--surface-selected: rgb(44, 45, 46); --text-strong: rgb(225, 226, 227); --radius-full: 9999px";
  const activeChip = document.createElement("button");
  activeChip.className = "plugin-catalog-chip is-active";
  const idleChip = document.createElement("button");
  idleChip.className = "plugin-catalog-chip";
  row.append(activeChip, idleChip);
  document.head.append(style);
  document.body.append(row);
  try {
    const selected = getComputedStyle(activeChip);
    const idle = getComputedStyle(idleChip);
    expect(selected.backgroundColor).toBe("rgb(44, 45, 46)");
    expect(selected.color).toBe("rgb(225, 226, 227)");
    expect(selected.borderRadius).toBe("9999px");
    expect(idle.borderRadius).toBe(selected.borderRadius);
    expect(idle.backgroundColor).toBe("rgba(0, 0, 0, 0)");
  } finally {
    row.remove();
    style.remove();
  }
});
