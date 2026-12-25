import codexPluginPackage from "../package.json" with { type: "json" };

export function codexBuildSymbol(name: string, version = codexPluginPackage.version): symbol {
  return Symbol.for(`${name}@${version}`);
}

export function defineCodexBuildState<T extends object>(name: string, create: () => T): () => T {
  const key = codexBuildSymbol(name);
  // SAFETY: the key embeds this plugin build's version; a record under it came from this build's initializer.
  const globalState = globalThis as Record<symbol, T | undefined>;
  return () => (globalState[key] ??= create());
}
