import { type registerHooks, stripTypeScriptTypes } from "node:module";

export function createPerfSourceLoader(ownerUrl: URL, source: string) {
  let loaded = false;
  const load: NonNullable<Parameters<typeof registerHooks>[0]["load"]> = (
    url,
    context,
    nextLoad,
  ) => {
    if (url !== ownerUrl.href) {
      return nextLoad(url, context);
    }
    loaded = true;
    return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
  };
  return {
    load,
    get loaded() {
      return loaded;
    },
  };
}
