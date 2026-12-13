export const SECRET_ENV_NAME_RE = /_?(API_KEY|TOKEN|PASSWORD|PRIVATE_KEY|SECRET)$/i;

export function isSensitiveEnvName(name: string): boolean {
  return SECRET_ENV_NAME_RE.test(name);
}
