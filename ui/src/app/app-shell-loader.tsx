import type { JSX as SolidJSX } from "@solidjs/web";
import { Errored, Loading, lazy, onSettled } from "solid-js";
import { StaleChunkLazyError } from "../components/solid/lazy-view-error.tsx";
import { ConnectingSplash } from "../components/solid/loading-skeleton.tsx";
import { yieldAfterLayout } from "../lib/layout-frame.ts";
import { t } from "../lib/reactive/i18n.ts";
import type { OpenClawShellProps } from "./app-host.tsx";
import { bootComposerElement, finishBootFrame } from "./boot-composer.ts";
import { isStaleChunkImportError, scheduleStaleChunkReload } from "./stale-chunk-reload.ts";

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
  let active = true;
  onSettled(() => {
    finishBootFrame();
    if (isStaleChunkImportError(props.error)) {
      void scheduleStaleChunkReload({ canReload: () => active });
    }
    return () => {
      active = false;
    };
  });
  const failure = () => (
    <StaleChunkLazyError
      error={props.error}
      reset={props.reset}
      cancelOnDispose
      resetOnReloadFailure
      subtitle={
        bootComposerElement() && isStaleChunkImportError(props.error)
          ? t("lazyView.bootDraftRecovery")
          : undefined
      }
    />
  );
  return (
    <openclaw-route-fragment style={{ display: "contents" }}>
      {bootComposerElement() ? (
        <ConnectingSplash
          status={t(
            isStaleChunkImportError(props.error) ? "lazyView.staleTitle" : "lazyView.errorTitle",
          )}
          renderContent={failure}
        />
      ) : (
        failure()
      )}
    </openclaw-route-fragment>
  );
}
