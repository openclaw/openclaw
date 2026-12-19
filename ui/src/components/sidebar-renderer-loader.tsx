import { Errored, Loading, onCleanup, type ParentProps } from "solid-js";
import { createIdleImport } from "../lib/idle-import.ts";

export function createSidebarRendererLoader(preload: () => Promise<unknown>) {
  const resets = new Set<() => void>();
  const importer = createIdleImport(
    async () => {
      await preload();
    },
    () => {
      const mountedResets = [...resets];
      for (const reset of mountedResets) {
        reset();
      }
    },
  );

  function Boundary(props: ParentProps) {
    return (
      <Errored
        fallback={(_error, reset) => {
          resets.add(reset);
          onCleanup(() => resets.delete(reset));
          return null;
        }}
      >
        <Loading fallback={null}>{props.children}</Loading>
      </Errored>
    );
  }

  return { ...importer, Boundary };
}
