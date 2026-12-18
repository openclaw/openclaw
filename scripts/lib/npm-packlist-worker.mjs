import { createRequire } from "node:module";
import path from "node:path";

const [npmPackageJson, packageRoot, prefix] = process.argv.slice(2);
const npmRequire = createRequire(npmPackageJson);
const Arborist = npmRequire("@npmcli/arborist");
const packlist = npmRequire("npm-packlist");
const pacote = npmRequire("pacote");
const { _id: packageId } = await pacote.manifest(packageRoot, {
  Arborist,
  allowDirectory: "all",
  offline: true,
  ignoreScripts: true,
  _isRoot: true,
});
if (!packageId) {
  throw new Error("Invalid package, must have name and version");
}
const tree = await new Arborist({ path: packageRoot }).loadActual();
const files = await packlist(tree, {
  path: packageRoot,
  prefix,
  globalIgnoreFile: path.join(prefix, "etc/npmignore"),
});
process.stdout.write(JSON.stringify([{ files: files.map((file) => ({ path: file })) }]));
