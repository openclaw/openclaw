export const CRON_DECLARATION_EXISTS_CODE = "cron_declaration_exists";

export type CronDeclarationExistsJob = {
  id: string;
  name: string;
  enabled: boolean;
  hasTrigger: boolean;
  promptPreview?: string;
  promptLength?: number;
};

export type CronDeclarationExists = {
  inThisConversation: true;
  ownedByCaller: boolean;
  job?: CronDeclarationExistsJob;
};

export function readCronDeclarationExists(error: unknown): CronDeclarationExists | undefined {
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
  const ownedByCaller = "ownedByCaller" in details && details.ownedByCaller === true;
  const job = ownedByCaller && "job" in details ? readJob(details.job) : undefined;
  return { inThisConversation: true, ownedByCaller, ...(job ? { job } : {}) };
}

function readJob(value: unknown): CronDeclarationExistsJob | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !("enabled" in value) ||
    typeof value.enabled !== "boolean" ||
    !("hasTrigger" in value) ||
    typeof value.hasTrigger !== "boolean"
  ) {
    return undefined;
  }
  const promptPreview =
    "promptPreview" in value && typeof value.promptPreview === "string"
      ? value.promptPreview
      : undefined;
  const promptLength =
    "promptLength" in value && typeof value.promptLength === "number"
      ? value.promptLength
      : undefined;
  return {
    id: value.id,
    name: value.name,
    enabled: value.enabled,
    hasTrigger: value.hasTrigger,
    ...(promptPreview === undefined ? {} : { promptPreview }),
    ...(promptLength === undefined ? {} : { promptLength }),
  };
}
