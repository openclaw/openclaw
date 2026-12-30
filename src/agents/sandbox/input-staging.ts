import type { SandboxFsBridge } from "./fs-bridge.types.js";

export type SandboxInputStager = (params: {
  prefix: string;
  content: string;
  signal?: AbortSignal;
  assertCurrent: () => void;
}) => Promise<string>;

const INPUT_STAGER = Symbol.for("openclaw.sandboxInputStager");
type InputStagingBridge = SandboxFsBridge & { [INPUT_STAGER]?: SandboxInputStager };

export function bindSandboxInputStager(bridge: SandboxFsBridge, stage: SandboxInputStager): void {
  Object.defineProperty(bridge, INPUT_STAGER, { value: stage, configurable: true });
}

export function getSandboxInputStager(bridge: SandboxFsBridge): SandboxInputStager | undefined {
  // SAFETY: Only bindSandboxInputStager writes this private symbol with a SandboxInputStager.
  return (bridge as InputStagingBridge)[INPUT_STAGER];
}
