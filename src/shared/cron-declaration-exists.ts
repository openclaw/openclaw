export const CRON_DECLARATION_EXISTS_CODE = "cron_declaration_exists";

export function readCronDeclarationExists(
  error: unknown,
): { message: string; ownedByCaller: boolean } | undefined {
  if (!(error instanceof Error) || !("details" in error)) {
    return undefined;
  }
  const { details } = error;
  if (
    typeof details !== "object" ||
    details === null ||
    !("code" in details) ||
    details.code !== CRON_DECLARATION_EXISTS_CODE
  ) {
    return undefined;
  }
  return {
    message: error.message,
    ownedByCaller: "ownedByCaller" in details && details.ownedByCaller === true,
  };
}
