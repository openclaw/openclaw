import type { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasUnsavedCronEdit } from "../../lib/cron/index.ts";
import type { CronDraft, CronFormState, CronState } from "../../lib/cron/types.ts";

type Scope = ReturnType<typeof gatewayPresentationScope>;

const drafts = new WeakMap<Scope, Map<string, CronDraft>>();

export function keepCronDraft(scope: Scope, state: CronState): void {
  const job = state.cronEditingJob;
  if (!job) {
    return;
  }
  const kept = drafts.get(scope) ?? new Map<string, CronDraft>();
  drafts.set(scope, kept);
  if (hasUnsavedCronEdit(state, job)) {
    kept.set(job.id, { job, form: state.cronForm, conflict: state.cronDraftConflict });
  } else {
    kept.delete(job.id);
  }
}

export function takeCronDraft(scope: Scope, jobId: string): CronDraft | undefined {
  const draft = drafts.get(scope)?.get(jobId);
  drafts.get(scope)?.delete(jobId);
  return draft;
}

export function dropSavedCronDraft(scope: Scope, jobId: string, form: CronFormState): void {
  const kept = drafts.get(scope);
  if (kept?.get(jobId)?.form === form) {
    kept.delete(jobId);
  }
}

const newDrafts = new WeakMap<Scope, Map<string, CronFormState>>();

export function keepNewCronDraft(scope: Scope, agentId: string, form: CronFormState): void {
  const kept = newDrafts.get(scope) ?? new Map<string, CronFormState>();
  newDrafts.set(scope, kept);
  kept.set(agentId, form);
}

export function takeNewCronDraft(scope: Scope, agentId: string): CronFormState | undefined {
  const form = newDrafts.get(scope)?.get(agentId);
  newDrafts.get(scope)?.delete(agentId);
  return form;
}
