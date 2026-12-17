import { formatConcreteConfigPath, type ConcreteConfigPathSegment } from "../shared/dot-path.js";
import { hasUnresolvedConfigPath } from "./resolution-facts.js";

export function hasUnresolvedConfigValue(
  cfg: unknown,
  segments: readonly ConcreteConfigPathSegment[],
): boolean {
  return hasUnresolvedConfigPath(cfg, formatConcreteConfigPath(segments, cfg));
}
