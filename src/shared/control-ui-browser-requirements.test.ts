import { expect, it } from "vitest";
import {
  estimateControlUiBrowserSupport as estimate,
  type ControlUiBrowserFamily,
} from "./control-ui-browser-requirements.js";

it.each<[ControlUiBrowserFamily, string, string]>([
  // Optional anchor positioning does not raise the floor: engines that only miss it
  // still render the Control UI (openclaw/openclaw#193540).
  ["safari", "16.6", "unsupported"],
  ["safari", "17.0", "compatible"],
  ["safari", "18.5", "compatible"],
  ["safari", "26.0", "compatible"],
  ["chrome", "113.0", "unsupported"],
  ["chrome", "114.0", "compatible"],
  ["chrome", "124.0", "compatible"],
  ["edge", "113", "unsupported"],
  ["edge", "114.0", "compatible"],
  ["edge", "156.0", "compatible"],
  ["firefox", "124.0", "unsupported"],
  ["firefox", "125.0", "compatible"],
  ["firefox", "147.0", "compatible"],
  ["ie", "11.0", "unsupported"],
  ["chrome", "", "unknown"],
  ["firefox", "future", "unknown"],
  ["safari", "26-preview", "unknown"],
])(
  "estimates %s %s from required features, without treating unknown versions as unsupported",
  (family, version, expected) => {
    expect(estimate(family, version)).toBe(expected);
  },
);
