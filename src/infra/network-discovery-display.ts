import { pickPrimaryLanIPv4 } from "../gateway/net.js";
import { pickPrimaryTailnetIPv4 } from "./tailnet.js";

export function pickBestEffortPrimaryLanIPv4(): string | undefined {
  try {
    return pickPrimaryLanIPv4();
  } catch {
    return undefined;
  }
}

export function pickBestEffortPrimaryTailnetIPv4(): string | undefined {
  try {
    return pickPrimaryTailnetIPv4();
  } catch {
    return undefined;
  }
}
