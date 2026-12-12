import { CONTROL_UI_BROWSER_REQUIREMENTS } from "../../../src/shared/control-ui-browser-requirements.js";

/** Browser-side feature probes remain authoritative over installed-version estimates.
 * Optional requirements are enhancements and never withhold admission.
 */
export function isControlUiBrowserSupported(): boolean {
  // The explicit return type keeps `filter` from inferring a type predicate, which
  // would narrow the tuple to its non-optional member and strand the css branch.
  return CONTROL_UI_BROWSER_REQUIREMENTS.filter(
    (requirement): boolean => !requirement.optional,
  ).every((requirement) =>
    requirement.kind === "css"
      ? typeof CSS !== "undefined" &&
        typeof CSS.supports === "function" &&
        CSS.supports(requirement.feature)
      : typeof HTMLElement !== "undefined" &&
        typeof HTMLElement.prototype[requirement.feature] === "function",
  );
}
