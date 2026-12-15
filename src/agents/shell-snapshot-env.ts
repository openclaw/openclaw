export const SAFE_ENV_NAMES: ReadonlySet<string> = new Set([
  "ASDF_DATA_DIR",
  "ASDF_DIR",
  "BUN_INSTALL",
  "CARGO_HOME",
  "CDPATH",
  "CONDA_EXE",
  "CONDA_PREFIX",
  "CONDA_SHLVL",
  "GOPATH",
  "GOROOT",
  "GOENV_ROOT",
  "HOMEBREW_CELLAR",
  "HOMEBREW_PREFIX",
  "HOMEBREW_REPOSITORY",
  "INFOPATH",
  "MAMBA_EXE",
  "MAMBA_ROOT_PREFIX",
  "MANPATH",
  "NVM_DIR",
  "PATH",
  "PNPM_HOME",
  "PYENV_ROOT",
  "PYENV_SHELL",
  "PYENV_VERSION",
  "RBENV_ROOT",
  "RBENV_SHELL",
  "RBENV_VERSION",
  "RUSTUP_HOME",
  "VOLTA_HOME",
  "_CE_CONDA",
  "_CE_M",
]);

const SECRET_ENV_PATTERN = /(secret|token|password|passwd|credential|cookie|session|auth|key)/i;

export function isSafeShellSnapshotEnvironmentName(key: string): boolean {
  return (
    (SAFE_ENV_NAMES.has(key) || /^CONDA_(?:PREFIX|STACKED)_[1-9][0-9]*$/.test(key)) &&
    !SECRET_ENV_PATTERN.test(key)
  );
}

export function captureShellSnapshotEnvironment(
  env: Record<string, unknown>,
): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (isSafeShellSnapshotEnvironmentName(key) && typeof value === "string") {
      captured[key] = value;
    }
  }
  return captured;
}
