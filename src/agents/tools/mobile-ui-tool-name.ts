import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import type { AnyAgentTool } from "./common.js";

export const MOBILE_UI_TOOL_NAME = "mobile_ui";

export function isBuiltInMobileUiTool(tool: Pick<AnyAgentTool, "name">): boolean {
  return tool.name === MOBILE_UI_TOOL_NAME && !getPluginToolMeta(tool);
}
