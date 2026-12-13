import type {
  TemplatesAddStatusParams,
  TemplatesAddStatusResult,
} from "@openclaw/gateway-protocol";
import { racePromiseWithAbortSignal, sleepWithAbort } from "@openclaw/retry";
import { waitForGatewayClient } from "../../app/gateway-readiness.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { CreationComposer } from "../new-session/creation-composer.ts";

/** Observe only this Add. The composer registry aborts the observation when its scope retires. */
export async function observeAdmittedTemplateAdd(
  gateway: ApplicationGateway,
  composer: CreationComposer,
  receipt: TemplatesAddStatusParams,
  signal: AbortSignal,
) {
  composer.error = null;
  composer.recovery = undefined;
  const show = (message: string, check?: () => void) => {
    composer.setupStatus = {
      message,
      ...(check ? { check: { label: t("templatesCatalog.checkSetupStatus"), read: check } } : {}),
    };
    composer.notify();
  };
  show(t("templatesCatalog.checkingSetup"));
  try {
    while (composer.canRecover() && !signal.aborted) {
      const client = await waitForGatewayClient(gateway, signal);
      if (!composer.canRecover() || signal.aborted) {
        return undefined;
      }
      const outcome = await client
        .request<TemplatesAddStatusResult>("templates.add.status", receipt, { signal })
        .catch(() => ({ status: "unknown" as const }));
      if (!composer.canRecover() || signal.aborted) {
        return undefined;
      }
      if (gateway.snapshot.phase !== "connected" || gateway.snapshot.client !== client) {
        continue;
      }
      if (outcome.status === "settled" || outcome.status === "rejected") {
        return { client, outcome };
      }
      if (outcome.status === "running") {
        show(t("templatesCatalog.setupRunning"));
        await sleepWithAbort(2_000, signal);
      } else {
        // A missing/expired receipt is not a failed setup. Check again only on
        // demand; this control has no path back to templates.add.apply.
        const check = Promise.withResolvers<void>();
        show(t("templatesCatalog.setupUnconfirmed"), check.resolve);
        await racePromiseWithAbortSignal(check.promise, signal);
        show(t("templatesCatalog.checkingSetup"));
      }
    }
    return undefined;
  } finally {
    composer.setupStatus = undefined;
    composer.notify();
  }
}
