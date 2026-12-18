import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export async function inlineControlUiDocumentTheme(
  html: string,
  define: Record<string, string> = {},
): Promise<string> {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const result = await build({
    absWorkingDir: root,
    entryPoints: [fileURLToPath(new URL("../src/app/theme-document.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "bootTheme",
    platform: "browser",
    target: "es2022",
    minify: true,
    pure: ["Intl.Segmenter"],
    define: { "import.meta.env.MODE": '"production"', ...define },
  });
  return html.replace(
    "/* control-ui-document-theme */",
    result.outputFiles[0]!.text.replaceAll("</script", "<\\/script"),
  );
}
