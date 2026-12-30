import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withoutFileLogging } from "../logging/state.js";
import { ExitError, type RuntimeEnv } from "../runtime.js";
import { formatCliCommand } from "./command-format.js";
import { isTerminalInteractive } from "./terminal-interactivity.js";

export async function offerInvalidConfigRecovery(params: {
  runtime: RuntimeEnv;
  runDoctor?: () => Promise<void>;
  retry: () => Promise<void>;
}): Promise<boolean> {
  const command = formatCliCommand("openclaw doctor --fix");
  const printCommand = () =>
    withoutFileLogging(() =>
      params.runtime.error(`Run "${command}" to repair the config, then retry.`),
    );
  if (!isTerminalInteractive()) {
    printCommand();
    return false;
  }

  const { promptYesNo } = await import("./prompt.js");
  const question = `Run "${command}" now?`;
  let consent: boolean;
  if (process.env.OPENCLAW_LAUNCHER_IPC === "1") {
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(),
      resolveTimeoutMs("cli.invalid-config-recovery.offer-invalid-config-recovery", 30_000),
    );
    consent = await promptYesNo(question, true, deadline.signal)
      .catch((error: unknown) => {
        if (!deadline.signal.aborted) {
          throw error;
        }
        return false;
      })
      .finally(() => clearTimeout(timer));
  } else {
    consent = await promptYesNo(question, true);
  }
  if (!consent) {
    printCommand();
    return false;
  }

  try {
    if (params.runDoctor) {
      await params.runDoctor();
    } else {
      const { doctorCommand } = await import("../commands/doctor.js");
      await doctorCommand(params.runtime, { repair: true });
    }
  } catch (error) {
    if (error instanceof ExitError) {
      throw error;
    }
    params.runtime.error(`Failed to run "${command}": ${formatErrorMessage(error)}`);
    return false;
  }

  try {
    await params.retry();
    return true;
  } catch (error) {
    const { isInvalidConfigError } = await import("../config/io.invalid-config.js");
    if (!isInvalidConfigError(error)) {
      throw error;
    }
    params.runtime.error(`Config is still invalid after "${command}":`);
    params.runtime.error(formatErrorMessage(error));
    return false;
  }
}
