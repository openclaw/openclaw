export const TEMPLATE_AGENT_OPENING_MESSAGE = [
  "This ordinary conversation was just created from a Template. Your instruction files and active runtime are ready.",
  "Use your workspace instructions and SOUL personality. Give a brief, natural greeting and orientation in your own voice.",
  "The shared installer owns all remaining declared setup. Do not install integrations, create routines, change instructions, or duplicate setup. Tools are unavailable in this opening turn.",
  "Do not claim integrations or schedules are ready: the installer has not confirmed them yet. If useful, mention briefly that setup is continuing while you are here.",
  "Do not ask the user to choose a role or reconfigure the personality already provided by the Template.",
].join("\n\n");

export type TemplateSetupFailure = {
  kind: "skill" | "plugin" | "mcpServer";
  name: string;
  reason: string;
};

export type TemplateSetupReport = {
  failures: TemplateSetupFailure[];
  mcpServers: string[];
};

export type TemplateSetupOpening = {
  report: TemplateSetupReport;
  deviceTimeZone?: string;
  dependenciesPending?: true;
  declared?: TemplateSetupDeclarations;
};

export type TemplateSetupDeclarations = {
  automations: { id: string; name: string; cron: string; timezone: string; message: string }[];
  plugins: string[];
  pluginRefs?: { ref: string; version: string }[];
};

const MAX_DECLARED_AUTOMATIONS = 24;
const MAX_DECLARED_PLUGINS = 20;
const MAX_DECLARED_BYTES = 16_384;

export function readTemplateSetupDeclarations(manifest: {
  automations?: readonly {
    id: string;
    name?: string;
    schedule: { cron: string; timezone: string };
    message: string;
  }[];
  plugins?: readonly unknown[];
}): TemplateSetupDeclarations | undefined {
  const plugins: string[] = [];
  const pluginRefs: NonNullable<TemplateSetupDeclarations["pluginRefs"]> = [];
  for (const plugin of manifest.plugins ?? []) {
    if (
      typeof plugin !== "object" ||
      plugin === null ||
      !("ref" in plugin) ||
      typeof plugin.ref !== "string"
    ) {
      continue;
    }
    plugins.push(plugin.ref);
    if ("version" in plugin && typeof plugin.version === "string") {
      pluginRefs.push({ ref: plugin.ref, version: plugin.version });
    }
  }
  const declared: TemplateSetupDeclarations = {
    automations: (manifest.automations ?? []).map((job) => ({
      id: job.id,
      name: job.name ?? job.id,
      cron: job.schedule.cron,
      timezone: job.schedule.timezone,
      message: job.message,
    })),
    plugins,
    ...(pluginRefs.length ? { pluginRefs } : {}),
  };
  return declared.automations.length <= MAX_DECLARED_AUTOMATIONS &&
    declared.plugins.length <= MAX_DECLARED_PLUGINS &&
    Buffer.byteLength(JSON.stringify(declared)) <= MAX_DECLARED_BYTES
    ? declared
    : undefined;
}
