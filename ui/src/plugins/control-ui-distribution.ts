import type { PluginControlUiModule } from "../../../packages/gateway-protocol/src/schema/plugins.js";

export type ControlUiPluginDistribution = Pick<
  PluginControlUiModule,
  "pluginId" | "revision" | "bundledDistribution"
> & {
  entry: string;
  styles: string[];
  imports: string[];
};

export const controlUiPluginDistributions: readonly ControlUiPluginDistribution[] = [];
