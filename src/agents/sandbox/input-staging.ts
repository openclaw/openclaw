import { randomUUID } from "node:crypto";
import path from "node:path";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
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

export function createSandboxInputStager(owner: {
  root: string;
  bridge: SandboxFsBridge;
  assertCurrent: () => void;
}): SandboxInputStager {
  return async (input) => {
    const assertCurrent = () => {
      input.signal?.throwIfAborted();
      owner.assertCurrent();
      input.assertCurrent();
    };
    assertCurrent();
    const [{ root: fsRoot }, { stagedInputDirectory, STAGED_INPUT_GITIGNORE }] = await Promise.all([
      import("../../infra/fs-safe.js"),
      import("../../media/staged-inputs.js"),
    ]);
    const directory = stagedInputDirectory(randomUUID());
    const filePath = `${directory}/${input.prefix}.log`;
    const target = owner.bridge.resolvePath({ filePath, cwd: owner.root });
    if (target.hostPath !== path.join(owner.root, filePath)) {
      throw new Error("Sandbox input staging is shadowed by another mount");
    }
    const root = await fsRoot(owner.root);
    try {
      for (const [file, data] of [
        [`${directory}/.gitignore`, STAGED_INPUT_GITIGNORE],
        [filePath, input.content],
      ] as const) {
        assertCurrent();
        await root.create(file, data, { mode: 0o600, assertBeforeMutation: assertCurrent });
      }
      assertCurrent();
      return target.containerPath;
    } catch (error) {
      await root
        .remove(directory, { recursive: true, force: true })
        .catch((cleanupError: unknown) => {
          logVerbose(`Sandbox input cleanup failed: ${formatErrorMessage(cleanupError)}`);
        });
      throw error;
    }
  };
}
