/** Feature admission and conservative installed-version estimates share these requirements.
 * Version floors: MDN browser-compat-data css.properties.anchor-name and
 * api.HTMLElement.showPopover. Estimates never replace browser-side probes.
 *
 * `optional` requirements are enhancements: the Control UI renders and operates
 * without them, so they gate neither admission nor the version estimate. CSS
 * anchor positioning only moves overlays next to their trigger; `overlay.css`
 * centers them when it is absent. Its floors stay recorded here so the feature
 * keeps one documented home if it ever becomes required.
 */
export const CONTROL_UI_BROWSER_REQUIREMENTS = [
  {
    kind: "css",
    feature: "anchor-name: --a",
    optional: true,
    minimumVersions: { chrome: 125, edge: 125, firefox: 147, safari: 26 },
  },
  {
    kind: "element-method",
    feature: "showPopover",
    optional: false,
    minimumVersions: { chrome: 114, edge: 114, firefox: 125, safari: 17 },
  },
] as const;

export type ControlUiBrowserFamily =
  | keyof (typeof CONTROL_UI_BROWSER_REQUIREMENTS)[number]["minimumVersions"]
  | "ie";

export function estimateControlUiBrowserSupport(
  family: ControlUiBrowserFamily,
  version: string,
): "compatible" | "unsupported" | "unknown" {
  if (family === "ie") {
    return "unsupported";
  }
  const major = Number(version.split(".")[0]);
  if (!/^\d+(?:\.\d+)*$/.test(version) || !Number.isSafeInteger(major) || major <= 0) {
    return "unknown";
  }
  return CONTROL_UI_BROWSER_REQUIREMENTS.every(
    (requirement) => requirement.optional || major >= requirement.minimumVersions[family],
  )
    ? "compatible"
    : "unsupported";
}
