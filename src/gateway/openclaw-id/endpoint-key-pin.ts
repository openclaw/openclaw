import type { StoredClaw } from "./claw-store.js";

export function createEndpointKeyPin() {
  let key: string | undefined;
  let clawId: string | undefined;
  return {
    retain(endpointKey: string, id: string | undefined) {
      key = endpointKey;
      clawId = id;
    },
    read(record: StoredClaw | undefined): string | undefined {
      if (record?.binding) {
        key = record.binding.body.k_srv;
        clawId = record.claw_id;
      } else if (record && clawId && record.claw_id !== clawId) {
        key = undefined;
        clawId = undefined;
      }
      return key;
    },
  };
}
