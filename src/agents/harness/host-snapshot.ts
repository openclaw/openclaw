import { freezeJsonSnapshot } from "../../shared/immutable-data.js";

export function cloneHostSnapshot<T>(value: T): T {
  return freezeJsonSnapshot(structuredClone(value));
}
