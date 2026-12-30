type Json5Module = { parse: (text: string) => unknown };

let json5: Json5Module | null = null;
let json5Loading: Promise<Json5Module> | null = null;

export function isJson5Warm(): boolean {
  return json5 !== null;
}

export function warmJson5(): Promise<Json5Module> {
  return (json5Loading ??= import("json5").then(
    (mod) => (json5 = mod.default),
    (error: unknown) => {
      json5Loading = null;
      throw error;
    },
  ));
}

export function parseJson5Text(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (jsonError) {
    if (json5) {
      return json5.parse(raw);
    }
    void warmJson5().catch(() => undefined);
    throw jsonError;
  }
}
