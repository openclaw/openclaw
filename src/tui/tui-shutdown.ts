import { throwCollectedErrors } from "../infra/error-graph-internal.js";

type TuiShutdownTask = () => void | Promise<void>;

export async function beginTuiShutdown(params: {
  stopCommandScopes?: TuiShutdownTask;
  stopClient: TuiShutdownTask;
  stopTui: TuiShutdownTask;
  disposeStatus: () => void;
  requestFinish: () => void;
  onError: (error: unknown) => void;
}): Promise<void> {
  params.disposeStatus();
  try {
    const errors: unknown[] = [];
    const runtimeTasks = [params.stopCommandScopes, params.stopClient].map(async (task) =>
      task?.(),
    );
    for (const result of await Promise.allSettled(runtimeTasks)) {
      if (result.status === "rejected") {
        errors.push(result.reason);
      }
    }
    try {
      await params.stopTui();
    } catch (error) {
      errors.push(error);
    }
    throwCollectedErrors(errors, "TUI shutdown failed");
  } catch (error) {
    params.onError(error);
  } finally {
    params.disposeStatus();
    params.requestFinish();
  }
}
