import type { CronStoredJob } from "./types.js";

export class CronDeclarationExistsError extends Error {
  constructor(readonly job: CronStoredJob) {
    super("cron declarationKey already exists in this conversation; nothing was changed");
    this.name = "CronDeclarationExistsError";
  }
}
