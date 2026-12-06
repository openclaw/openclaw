import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const release = pathToFileURL(process.cwd() + "/").href;
registerHooks({
  resolve(id, context, next) {
    const result = next(id, context);
    if (result.url.includes("/dist/plugin-sdk/") && !result.url.startsWith(release)) {
      throw new Error("Bundled plugin imported an SDK outside the release: " + result.url);
    }
    return result;
  },
});
for (const id of ["a2a", "reef"]) {
  await import(new URL(`dist/extensions/${id}/setup-entry.js`, release).href);
}
