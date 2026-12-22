export type PackageDistImport = { importerPath: string; importedPath: string; kind?: "require" };
export type PackageDistImportOccurrence = {
  importerPath: string;
  kind: "static-import" | "static-export" | "dynamic-import" | "require" | "import-meta-url";
  start: number;
  end: number;
  specifier?: string;
  importedPath?: string;
};

export function preparePackageDistJavaScript(file: string, source: string): string;

export function resolvePackageDistCommonJs(
  importedPath: string,
  fileSet: ReadonlySet<string>,
  packageJsons: ReadonlyMap<string, string>,
): string | undefined;

export function collectPackageDistImportErrors(
  params: { files: readonly string[]; packageJsons?: ReadonlyMap<string, string> } & (
    | {
        readText: (relativePath: string) => string;
        imports?: readonly PackageDistImport[];
      }
    | {
        imports: readonly PackageDistImport[];
        readText?: (relativePath: string) => string;
      }
  ),
): string[];

export function collectPackageDistImports(params: {
  files: readonly string[];
  packageJsons?: ReadonlyMap<string, string>;
  readText: (relativePath: string) => string;
  includeTypeScript?: boolean;
  onStaticImport?: (specifier: string) => void;
  onLiteralCall?: (specifier: string) => void;
  onImportOccurrence?: (occurrence: PackageDistImportOccurrence) => void;
  /** Once per successful file parse, with unique import and relative call hints. */
  onDependencyHints?: (hints: ReadonlySet<string>) => void;
}): PackageDistImport[];
