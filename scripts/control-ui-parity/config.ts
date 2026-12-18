const imageClippingReason =
  "Image clipping paints differently between runs, even under software rasterization.";

export const KNOWN_NONDETERMINISTIC_SHOTS: ReadonlyMap<string, string> = new Map([
  ["route-apps--mobile-light", imageClippingReason],
  ["route-apps--mobile-dark", imageClippingReason],
  ["route-apps--mobile-reduced-motion", imageClippingReason],
]);
