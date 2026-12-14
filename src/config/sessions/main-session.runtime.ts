import { getRuntimeConfig } from "../io.js";
import { resolveSystemMainSessionKey } from "./main-session.js";

export function resolveMainSessionKeyFromConfig(): string {
  return resolveSystemMainSessionKey(getRuntimeConfig());
}
