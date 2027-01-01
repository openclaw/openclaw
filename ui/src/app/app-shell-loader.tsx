import type { JSX as SolidJSX } from "@solidjs/web";
import { Errored, Loading, lazy, onSettled } from "solid-js";
import { LazyViewError } from "../components/solid/lazy-view-error.tsx";
import { ConnectingSplash } from "../components/solid/loading-skeleton.tsx";
import { yieldAfterLayout } from "../lib/layout-frame.ts";
import { t } from "../lib/reactive/i18n.ts";
import type { OpenClawShellProps } from "./app-host.tsx";
import { createLazyLoadRetry } from "./app-shell-component-boundary.tsx";
import { bootComposerElement, finishBootFrame } from "./boot-composer.ts";
import { scheduleStaleChunkReload } from "./stale-chunk-reload.ts";

type ShellLoaderProps = OpenClawShellProps & { fallback: SolidJSX.Element };

export function ShellLoader(props: ShellLoaderProps): SolidJSX.Element {
  const LazyShell = lazy(
    async () => {
      const shell = await import("./app-host.tsx");
      if (!props.runtime.warmBoot) {
        await yieldAfterLayout();
      }
      return { OpenClawShell: shell.OpenClawShell };
    },
    { export: "OpenClawShell" },
  );
  return (
    <Errored fallback={(error, reset) => <ShellLoadError error={error()} reset={reset} />}>
      <Loading fallback={props.fallback}>
        <LazyShell
          runtime={props.runtime}
          getReadiness={props.getReadiness}
          onboarding={props.onboarding}
          onShell={props.onShell}
        />
      </Loading>
    </Errored>
  );
}

function ShellLoadError(props: { error: unknown; reset: () => void }): SolidJSX.Element {
  const { stale, canReload, retire, retry } = createLazyLoadRetry(
    () => props.error,
    () => props.reset(),
  );
  onSettled(() => {
    finishBootFrame();
    if (stale()) {
      void scheduleStaleChunkReload({ canReload });
    }
    return retire;
  });
  const failure = () => (
    <LazyViewError
      error={props.error}
      stale={stale()}
      subtitle={bootComposerElement() && stale() ? t("lazyView.bootDraftRecovery") : undefined}
      onRetry={() => void retry()}
    />
  );
  return (
    <openclaw-route-fragment style={{ display: "contents" }}>
      {bootComposerElement() ? (
        <ConnectingSplash
          status={t(stale() ? "lazyView.staleTitle" : "lazyView.errorTitle")}
          renderContent={failure}
        />
      ) : (
        failure()
      )}
    </openclaw-route-fragment>
  );
}
