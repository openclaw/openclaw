export const SHELL_SNAPSHOT_INPUT_ENV_NAMES: ReadonlySet<string> = new Set([
  "ASDF_DIR",
  "BUN_INSTALL",
  "CARGO_HOME",
  "CDPATH",
  "GOPATH",
  "GOROOT",
  "GOENV_ROOT",
  "HOMEBREW_CELLAR",
  "HOMEBREW_PREFIX",
  "HOMEBREW_REPOSITORY",
  "INFOPATH",
  "MANPATH",
  "NVM_DIR",
  "PATH",
  "PNPM_HOME",
  "PYENV_ROOT",
  "RBENV_ROOT",
  "RUSTUP_HOME",
  "VOLTA_HOME",
]);

export const SAFE_ENV_NAMES: ReadonlySet<string> = new Set([
  ...SHELL_SNAPSHOT_INPUT_ENV_NAMES,
  "ASDF_DATA_DIR",
  "CONDA_DEFAULT_ENV",
  "CONDA_EXE",
  "CONDA_PREFIX",
  "CONDA_SHLVL",
  "MAMBA_EXE",
  "MAMBA_ROOT_PREFIX",
  "PYENV_SHELL",
  "PYENV_VERSION",
  "RBENV_SHELL",
  "RBENV_VERSION",
  "_CE_CONDA",
  "_CE_M",
]);

export const SECRET_ENV_PATTERN =
  /(secret|token|password|passwd|credential|cookie|session|auth|key)/i;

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
