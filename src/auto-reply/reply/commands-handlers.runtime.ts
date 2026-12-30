import { handleAcpCommand } from "./commands-acp.js";
import { handleAllowlistCommand } from "./commands-allowlist.js";
import { handleApproveCommandFromContext } from "./commands-approve.js";
import { handleBashCommand } from "./commands-bash.js";
import { handleBtwCommand } from "./commands-btw.js";
import { handleCompactCommand } from "./commands-compact.js";
import { handleConfigCommand, handleDebugCommand } from "./commands-config.js";
import { handleContextCommand } from "./commands-context-command.js";
import { handleContinuationsCommand } from "./commands-continuations.js";
import { handleDashboardCommand } from "./commands-dashboard.js";
import { handleDiagnosticsCommand } from "./commands-diagnostics.js";
import { handleFollowupCommand } from "./commands-followup.js";
import { handleForkCommand } from "./commands-fork.js";
import { handleGoalCommand } from "./commands-goal.js";
import {
  handleCommandsListCommand,
  handleExportSessionCommand,
  handleExportTrajectoryCommand,
  handleHelpCommand,
  handleSkillCommandUsage,
  handleStatusCommand,
  handleToolsCommand,
} from "./commands-info.js";
import { handleLearnCommand } from "./commands-learn.js";
import { handleLoginCommand } from "./commands-login.js";
import { handleLoopCommand } from "./commands-loop.js";
import { handleMcpCommand } from "./commands-mcp.js";
import { handleModelsCommand } from "./commands-models.js";
import { handleNameCommand } from "./commands-name.js";
import { handlePluginCommand } from "./commands-plugin.js";
import { handlePluginsCommand } from "./commands-plugins.js";
import {
  handleActivationCommand,
  handleFastCommand,
  handleRestartCommand,
  handleSendPolicyCommand,
  handleSessionCommand,
  handleStopCommand,
  handleUsageCommand,
} from "./commands-session.js";
import { handleSteerCommand } from "./commands-steer.js";
import { handleSubagentsCommand } from "./commands-subagents.js";
import { handleSystemAgentCommand } from "./commands-system-agent.js";
import { handleTtsCommands } from "./commands-tts.js";
import type { CommandHandler } from "./commands-types.js";
import { handleUpdateCommand } from "./commands-update.js";
import { handleWhoamiCommand } from "./commands-whoami.js";

export function loadCommandHandlers(): CommandHandler[] {
  return [
    handlePluginCommand,
    handleLoginCommand,
    handleBtwCommand,
    handleBashCommand,
    handleActivationCommand,
    handleSendPolicyCommand,
    handleFastCommand,
    handleUsageCommand,
    handleSessionCommand,
    handleRestartCommand,
    handleUpdateCommand,
    handleTtsCommands,
    handleHelpCommand,
    handleCommandsListCommand,
    handleSkillCommandUsage,
    handleToolsCommand,
    handleStatusCommand,
    handleGoalCommand,
    handleDashboardCommand,
    handleLearnCommand,
    handleLoopCommand,
    handleNameCommand,
    handleForkCommand,
    handleDiagnosticsCommand,
    handleSteerCommand,
    handleFollowupCommand,
    handleAllowlistCommand,
    handleApproveCommandFromContext,
    handleContextCommand,
    handleExportSessionCommand,
    handleExportTrajectoryCommand,
    handleWhoamiCommand,
    handleSystemAgentCommand,
    handleSubagentsCommand,
    handleContinuationsCommand,
    handleAcpCommand,
    handleMcpCommand,
    handlePluginsCommand,
    handleConfigCommand,
    handleDebugCommand,
    handleModelsCommand,
    handleStopCommand,
    handleCompactCommand,
  ];
}
