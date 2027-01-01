# Offline XML reader for Android snooze captures

The screenshot launcher also runs from a bare checkout with a prebuilt APK,
Node, ADB and a retained AVD. These four CommonJS files are the runtime closure
of the same Saxes parser used in the workspace. The launcher can read a UI
Automator dump without installing JavaScript packages. The copy uses local
import paths, omits source map references and trims trailing whitespace.

| Package | Source | License |
| --- | --- | --- |
| saxes 6.0.0 | [npm archive](https://registry.npmjs.org/saxes/-/saxes-6.0.0.tgz), [upstream revision](https://github.com/lddubeau/saxes/tree/211fa0ebec9b628affc09219199639887174bfc3) | [Full upstream notices](saxes-LICENSE.txt) |
| xmlchars 2.2.0 | [npm archive](https://registry.npmjs.org/xmlchars/-/xmlchars-2.2.0.tgz), [upstream revision](https://github.com/lddubeau/xmlchars/tree/1b54de0e417a1744a505f101b28314466b380bb0) | [MIT](xmlchars-LICENSE.txt) |

To reproduce the files, verify each npm archive's SHA-512 against its
`resolution.integrity` in the root `pnpm-lock.yaml`, then extract each archive
to a separate directory. Saxes omits the license from its npm archive. Place
the verbatim [upstream LICENSE](https://raw.githubusercontent.com/lddubeau/saxes/211fa0ebec9b628affc09219199639887174bfc3/LICENSE)
in its extracted `package/` directory. From the repository root run:

```sh
dir=apps/android/scripts/vendor/snooze-xml
bash "$dir/rebuild.sh" "$SAXES_DIR/package" "$XMLCHARS_DIR/package"
git diff --exit-code -- "$dir"
```
