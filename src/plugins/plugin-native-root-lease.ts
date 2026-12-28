import { snapshotOwners } from "./plugin-native-admission-state.js";
import type { PluginNativeCaptureRoot } from "./plugin-native-root.types.js";

const leases = new WeakMap<object, { root: PluginNativeCaptureRoot; release(): void }>();

export function snapshotPluginNativeRootLease(value: object) {
  return leases.get(value);
}

export function retainPluginNativeRoot(root: PluginNativeCaptureRoot) {
  const owner = {};
  const owners = snapshotOwners.get(root)!;
  owners.add(owner);
  let released = false;
  const release = () => {
    if (released) {
      return false;
    }
    released = true;
    owners.delete(owner);
    return owners.size === 0;
  };
  const lease = {
    directory: root.directory,
    generationRoot: root.generationRoot,
    redirectedGeneration: root.redirectedGeneration,
    commit: () => root.commit(),
    dispose: () => {
      if (release()) {
        root.dispose();
      }
    },
    disposeAsync: async () => {
      if (release()) {
        await root.disposeAsync();
      }
    },
  };
  leases.set(lease, { root: leases.get(root)?.root ?? root, release: lease.dispose });
  return lease;
}
