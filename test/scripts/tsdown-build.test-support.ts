import { build, type InlineConfig } from "tsdown";

type Bundles = Awaited<ReturnType<typeof build>>["bundles"];

export async function withFixtureBuild<T>(
  options: InlineConfig,
  inspect: (bundles: Bundles) => T | Promise<T>,
): Promise<T> {
  const { bundles } = await build({ ...options, config: false, logLevel: "silent" });
  try {
    return await inspect(bundles);
  } finally {
    for (const bundle of bundles) {
      await bundle[Symbol.asyncDispose]();
    }
  }
}
