import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";

export const ACCESS_PROGRAM_FALLBACK_CUSTOM_TYPE = "openclaw.access-program-fallback";

export type AccessProgramFallback = {
  previous: CyberAccessProgram;
  program: CyberAccessProgram;
};

export function formatAccessProgramFallbackNotice({
  previous,
  program,
}: AccessProgramFallback): string {
  return `Access level \`${previous.replace("daybreak_", "")}\` not available on this model, falling back to \`${program.replace("daybreak_", "")}\`.`;
}
