// Internal to container cleanup and its managed-workspace wrapper. Do not extend
// the public SandboxBackendHandle contract for this implementation detail.
export const sandboxSurvivors = Symbol("sandboxSurvivors");

export type SandboxSurvivors = {
  probe: () => Promise<boolean>;
  confirmStopped?: () => Promise<boolean>;
  retain?: () => () => void;
};

export function getSandboxSurvivors(cleanup: object | undefined) {
  // SAFETY: Only container cleanup and its projection attach this private symbol, both with SandboxSurvivors values.
  return (cleanup as { [sandboxSurvivors]?: SandboxSurvivors } | undefined)?.[sandboxSurvivors];
}
