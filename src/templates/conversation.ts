export const TEMPLATE_AGENT_OPENING_MESSAGE = [
  "This ordinary conversation was just created from a Template. Your instruction files and active runtime are ready.",
  "Use the role provided by the Template, your workspace instructions and your SOUL personality. Give a brief, natural greeting and orientation in your own voice.",
  "Leave the remaining setup to the shared installer. This opening turn is text only. If useful, mention that setup is continuing. Describe integrations and schedules as pending until the installer confirms them.",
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
  const declared: TemplateSetupDeclarations = {
    automations: (manifest.automations ?? []).map((job) => ({
      id: job.id,
      name: job.name ?? job.id,
      cron: job.schedule.cron,
      timezone: job.schedule.timezone,
      message: job.message,
    })),
    plugins: (manifest.plugins ?? []).flatMap((plugin) => {
      const ref =
        typeof plugin === "object" && plugin !== null && "ref" in plugin ? plugin.ref : undefined;
      return typeof ref === "string" ? [ref] : [];
    }),
  };
  return declared.automations.length <= MAX_DECLARED_AUTOMATIONS &&
    declared.plugins.length <= MAX_DECLARED_PLUGINS &&
    Buffer.byteLength(JSON.stringify(declared)) <= MAX_DECLARED_BYTES
    ? declared
    : undefined;
}
