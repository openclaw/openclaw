export const CRON_DECLARATION_EXISTS_CODE = "cron_declaration_exists";

export function readCronDeclarationExists(
  error: unknown,
): { message: string; ownedByCaller: boolean } | undefined {
  if (!(error instanceof Error) || typeof error !== "object") {
    return undefined;
  }
  const details = (error as { details?: unknown }).details;
  if (
    typeof details !== "object" ||
    details === null ||
    (details as { code?: unknown }).code !== CRON_DECLARATION_EXISTS_CODE
  ) {
    return undefined;
  }
  return {
    message: error.message,
    ownedByCaller: (details as { ownedByCaller?: unknown }).ownedByCaller === true,
  };
}
