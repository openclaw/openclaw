import { loadBundledPluginPublicSurfaceModuleSyncCore } from "./facade-loader.js";

type FacadeModule = {
  isQaLabCliAvailable: () => boolean;
  registerQaLabCli: (program: unknown) => void;
};

function loadFacadeModule(): FacadeModule {
  return loadBundledPluginPublicSurfaceModuleSyncCore<FacadeModule>({
    dirName: "qa-lab",
    artifactBasename: "cli.js",
  });
}

export const registerQaLabCli: FacadeModule["registerQaLabCli"] = (...args) =>
  loadFacadeModule().registerQaLabCli(...args);

export const isQaLabCliAvailable: FacadeModule["isQaLabCliAvailable"] = () => {
  try {
    return loadFacadeModule().isQaLabCliAvailable();
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message === "Unable to resolve bundled plugin public surface qa-lab/cli.js" ||
        err.message.startsWith("Unable to open bundled plugin public surface "))
    ) {
      return false;
    }
    throw err;
  }
};
