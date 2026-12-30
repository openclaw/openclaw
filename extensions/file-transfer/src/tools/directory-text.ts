export function renderDirectoryText<T>(params: {
  entries: readonly T[];
  project: (entry: T) => Record<string, unknown>;
  render: (visible: readonly string[]) => string;
  fallback: string;
}): string {
  const visible: string[] = [];
  const render = () => {
    const text = params.render(visible);
    return Buffer.byteLength(text, "utf8") <= 8192 ? text : undefined;
  };
  let text = render();
  for (const entry of params.entries) {
    visible.push(JSON.stringify(params.project(entry)));
    const candidate = render();
    if (!candidate) {
      break;
    }
    text = candidate;
  }
  return text ?? params.fallback;
}
