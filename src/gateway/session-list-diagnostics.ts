import type { SessionsListBaseMissReason } from "../infra/diagnostic-rpc-types.js";

const baseMissReasons = new WeakMap<object, SessionsListBaseMissReason>();

export function retainSessionListBaseMiss(result: object, reason?: SessionsListBaseMissReason) {
  if (reason) {
    baseMissReasons.set(result, reason);
  }
}

export function getSessionListBaseMiss(result: object): SessionsListBaseMissReason | undefined {
  return baseMissReasons.get(result);
}
