import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

function operationLabels(action: string, running: string, done: string) {
  return { action, running, done };
}

const enChatToolOperations = {
  chat: {
    toolCards: {
      noResultRecorded: "No result recorded",
      operationUnknown: "{action} · outcome unknown",
      operationPendingPublication: "{action} · pending publication",
      operationNotApplied: "{action} · not applied",
      namedOperation: "{action} · {name}",
      listingChats: "Listing chats",
      listedChats: "Listed chats",
      listChats: "List chats",
      selectingTools: "Selecting tools",
      selectedTools: "Selected tools",
      selectTools: "Select tools",
      searchingTools: "Searching tools",
      searchedTools: "Searched tools",
      searchTools: "Search tools",
      conversationDelivery: {
        sent: "Sent to conversation",
        queued: "Message queued",
        suppressed: "Message not sent",
        unknown: "Delivery unconfirmed",
        replied: "Sent · reply received",
        timeout: "Sent · reply timed out",
      },
      operationLabels: {
        automations: {
          default: operationLabels(
            "Automation action",
            "Using the automation tool",
            "Automation action completed",
          ),
          status: operationLabels(
            "Check automation service",
            "Checking automation service",
            "Checked automation service",
          ),
          list: operationLabels("List automations", "Listing automations", "Listed automations"),
          get: operationLabels("Read automation", "Reading automation", "Read automation"),
          plan: operationLabels("Plan automations", "Planning automations", "Planned automations"),
          add: operationLabels("Create automation", "Creating automation", "Created automation"),
          update: operationLabels("Update automation", "Updating automation", "Updated automation"),
          remove: operationLabels("Remove automation", "Removing automation", "Removed automation"),
          run: operationLabels(
            "Request automation run",
            "Requesting automation run",
            "Requested automation run",
          ),
          runs: operationLabels(
            "List automation runs",
            "Listing automation runs",
            "Listed automation runs",
          ),
          wake: operationLabels(
            "Request agent wake",
            "Requesting agent wake",
            "Requested agent wake",
          ),
          bind: operationLabels("Bind automation", "Binding automation", "Bound automation"),
          scratch_get: operationLabels(
            "Read automation notes",
            "Reading automation notes",
            "Read automation notes",
          ),
          scratch_set: operationLabels(
            "Save automation notes",
            "Saving automation notes",
            "Saved automation notes",
          ),
          record_result: operationLabels(
            "Record automation result",
            "Recording automation result",
            "Recorded automation result",
          ),
          next_check: operationLabels(
            "Schedule next automation check",
            "Scheduling next automation check",
            "Scheduled next automation check",
          ),
        },
        gateway: {
          config_get: operationLabels(
            "Read Gateway configuration",
            "Reading Gateway configuration",
            "Read Gateway configuration",
          ),
          config_schema_lookup: operationLabels(
            "Read configuration schema",
            "Reading configuration schema",
            "Read configuration schema",
          ),
          users_getRole: operationLabels("Read user role", "Reading user role", "Read user role"),
          users_setRole: operationLabels("Set user role", "Setting user role", "Set user role"),
          update_run: operationLabels(
            "Request OpenClaw update",
            "Requesting OpenClaw update",
            "Requested OpenClaw update",
          ),
          restart: operationLabels(
            "Request Gateway restart",
            "Requesting Gateway restart",
            "Requested Gateway restart",
          ),
          update_cleanup: operationLabels(
            "Clean up previous update",
            "Cleaning up previous update",
            "Cleaned up previous update",
          ),
        },
        plugins: {
          list: operationLabels("List plugins", "Listing plugins", "Listed plugins"),
          inspect: operationLabels("Inspect plugin", "Inspecting plugin", "Inspected plugin"),
          search: operationLabels("Search plugins", "Searching plugins", "Searched plugins"),
          install: operationLabels("Install plugin", "Installing plugin", "Installed plugin"),
          enable: operationLabels("Enable plugin", "Enabling plugin", "Enabled plugin"),
          disable: operationLabels("Disable plugin", "Disabling plugin", "Disabled plugin"),
          uninstall: operationLabels(
            "Uninstall plugin",
            "Uninstalling plugin",
            "Uninstalled plugin",
          ),
          reload: operationLabels("Reload plugins", "Reloading plugins", "Reloaded plugins"),
          reloadAndResume: operationLabels(
            "Ask to reload plugins and resume chat",
            "Asking to reload plugins and resume chat",
            "Asked to reload plugins and resume chat",
          ),
        },
        openclaw: {
          status: operationLabels(
            "Check OpenClaw status",
            "Checking OpenClaw status",
            "Checked OpenClaw status",
          ),
          models: operationLabels("List models", "Listing models", "Listed models"),
          agents: operationLabels("List agents", "Listing agents", "Listed agents"),
          channels: operationLabels("List channels", "Listing channels", "Listed channels"),
          channel_info: operationLabels(
            "Read channel information",
            "Reading channel information",
            "Read channel information",
          ),
          audit: operationLabels("Audit OpenClaw", "Auditing OpenClaw", "Audited OpenClaw"),
          validate_config: operationLabels(
            "Validate configuration",
            "Validating configuration",
            "Validated configuration",
          ),
          doctor: operationLabels(
            "Check OpenClaw setup",
            "Checking OpenClaw setup",
            "Checked OpenClaw setup",
          ),
          health: operationLabels(
            "Check OpenClaw health",
            "Checking OpenClaw health",
            "Checked OpenClaw health",
          ),
          config_get: operationLabels(
            "Read configuration",
            "Reading configuration",
            "Read configuration",
          ),
          config_schema: operationLabels(
            "Read configuration schema",
            "Reading configuration schema",
            "Read configuration schema",
          ),
          gateway_status: operationLabels(
            "Check Gateway status",
            "Checking Gateway status",
            "Checked Gateway status",
          ),
          overview: operationLabels(
            "Read OpenClaw overview",
            "Reading OpenClaw overview",
            "Read OpenClaw overview",
          ),
          plugin_list: operationLabels("List plugins", "Listing plugins", "Listed plugins"),
          plugin_search: operationLabels("Search plugins", "Searching plugins", "Searched plugins"),
          template_review: operationLabels(
            "Request template review",
            "Requesting template review",
            "Requested template review",
          ),
          template_install: operationLabels(
            "Request template installation",
            "Requesting template installation",
            "Requested template installation",
          ),
          connect_channel: operationLabels(
            "Request channel setup",
            "Requesting channel setup",
            "Requested channel setup",
          ),
          configure_skills: operationLabels(
            "Request skill setup",
            "Requesting skill setup",
            "Requested skill setup",
          ),
          configure_search: operationLabels(
            "Request web search setup",
            "Requesting web search setup",
            "Requested web search setup",
          ),
          configure_gateway: operationLabels(
            "Request Gateway setup",
            "Requesting Gateway setup",
            "Requested Gateway setup",
          ),
          import_memory: operationLabels(
            "Request memory import setup",
            "Requesting memory import setup",
            "Requested memory import setup",
          ),
          configure_model_provider: operationLabels(
            "Request model provider sign-in guidance",
            "Requesting model provider sign-in guidance",
            "Requested model provider sign-in guidance",
          ),
          manage_model_accounts: operationLabels(
            "Request model account settings",
            "Requesting model account settings",
            "Requested model account settings",
          ),
          open_agent: operationLabels(
            "Request agent chat",
            "Requesting agent chat",
            "Requested agent chat",
          ),
          open_setup: operationLabels(
            "Request setup guidance",
            "Requesting setup guidance",
            "Requested setup guidance",
          ),
          setup: operationLabels(
            "Request OpenClaw setup",
            "Requesting OpenClaw setup",
            "Requested OpenClaw setup",
          ),
          set_default_model: operationLabels(
            "Request default model change",
            "Requesting default model change",
            "Requested default model change",
          ),
          config_set: operationLabels(
            "Request configuration change",
            "Requesting configuration change",
            "Requested configuration change",
          ),
          config_unset: operationLabels(
            "Request configuration value removal",
            "Requesting configuration value removal",
            "Requested configuration value removal",
          ),
          config_set_ref: operationLabels(
            "Request secret reference change",
            "Requesting secret reference change",
            "Requested secret reference change",
          ),
          create_agent: operationLabels(
            "Request agent creation",
            "Requesting agent creation",
            "Requested agent creation",
          ),
          create_team: operationLabels(
            "Request team creation",
            "Requesting team creation",
            "Requested team creation",
          ),
          gateway_start: operationLabels(
            "Request Gateway start",
            "Requesting Gateway start",
            "Requested Gateway start",
          ),
          gateway_stop: operationLabels(
            "Request Gateway stop",
            "Requesting Gateway stop",
            "Requested Gateway stop",
          ),
          gateway_restart: operationLabels(
            "Request Gateway restart",
            "Requesting Gateway restart",
            "Requested Gateway restart",
          ),
          plugin_install: operationLabels(
            "Request plugin installation",
            "Requesting plugin installation",
            "Requested plugin installation",
          ),
          plugin_activate_artifact: operationLabels(
            "Request plugin artifact activation",
            "Requesting plugin artifact activation",
            "Requested plugin artifact activation",
          ),
          plugin_uninstall: operationLabels(
            "Request plugin removal",
            "Requesting plugin removal",
            "Requested plugin removal",
          ),
        },
        structured_output: {
          default: operationLabels(
            "Return structured result",
            "Returning structured result",
            "Returned structured result",
          ),
        },
        dispatch_action: {
          default: operationLabels("Dispatch action", "Dispatching action", "Dispatched action"),
        },
        tool_call: {
          default: operationLabels("Call tool", "Calling tool", "Called tool"),
        },
        tool_call_update: {
          default: operationLabels("Update tool call", "Updating tool call", "Updated tool call"),
        },
        autoreview: {
          default: operationLabels("Review changes", "Reviewing changes", "Reviewed changes"),
        },
        github_read: {
          default: operationLabels("Read GitHub", "Reading GitHub", "Read GitHub"),
        },
        github_search: {
          default: operationLabels("Search GitHub", "Searching GitHub", "Searched GitHub"),
        },
        "llm-task": {
          default: operationLabels(
            "Run structured model task",
            "Running structured model task",
            "Ran structured model task",
          ),
        },
        lobster: {
          run: operationLabels("Run workflow", "Running workflow", "Ran workflow"),
          resume: operationLabels("Resume workflow", "Resuming workflow", "Resumed workflow"),
          cancel: operationLabels("Cancel workflow", "Canceling workflow", "Canceled workflow"),
          decline: operationLabels(
            "Decline workflow approval",
            "Declining workflow approval",
            "Declined workflow approval",
          ),
        },
        mcp_events: {
          default: operationLabels("Read MCP events", "Reading MCP events", "Read MCP events"),
        },
        node_inference: {
          discover: operationLabels(
            "Find inference nodes",
            "Finding inference nodes",
            "Found inference nodes",
          ),
          run: operationLabels("Run model on node", "Running model on node", "Ran model on node"),
        },
        onepassword: {
          list: operationLabels(
            "List 1Password items",
            "Listing 1Password items",
            "Listed 1Password items",
          ),
          get: operationLabels(
            "Read 1Password item",
            "Reading 1Password item",
            "Read 1Password item",
          ),
        },
        visitor_invite: {
          default: operationLabels("Invite visitor", "Inviting visitor", "Invited visitor"),
        },
        visitor_revoke: {
          default: operationLabels(
            "Revoke visitor access",
            "Revoking visitor access",
            "Revoked visitor access",
          ),
        },
        visitor_list: {
          default: operationLabels("List visitors", "Listing visitors", "Listed visitors"),
        },
        workboard_list: {
          default: operationLabels(
            "List workboard cards",
            "Listing workboard cards",
            "Listed workboard cards",
          ),
        },
        workboard_create: {
          default: operationLabels(
            "Create workboard card",
            "Creating workboard card",
            "Created workboard card",
          ),
        },
        workboard_link: {
          default: operationLabels(
            "Link workboard cards",
            "Linking workboard cards",
            "Linked workboard cards",
          ),
        },
        workboard_read: {
          default: operationLabels(
            "Read workboard card",
            "Reading workboard card",
            "Read workboard card",
          ),
        },
        workboard_claim: {
          default: operationLabels(
            "Claim workboard card",
            "Claiming workboard card",
            "Claimed workboard card",
          ),
        },
        workboard_heartbeat: {
          default: operationLabels("Renew card claim", "Renewing card claim", "Renewed card claim"),
        },
        workboard_complete: {
          default: operationLabels(
            "Complete workboard card",
            "Completing workboard card",
            "Completed workboard card",
          ),
        },
        workboard_attachment_add: {
          default: operationLabels(
            "Attach file to card",
            "Attaching file to card",
            "Attached file to card",
          ),
        },
        workboard_attachment_read: {
          default: operationLabels(
            "Read card attachment",
            "Reading card attachment",
            "Read card attachment",
          ),
        },
        workboard_attachment_delete: {
          default: operationLabels(
            "Delete card attachment",
            "Deleting card attachment",
            "Deleted card attachment",
          ),
        },
        workboard_block: {
          default: operationLabels(
            "Block workboard card",
            "Blocking workboard card",
            "Blocked workboard card",
          ),
        },
        workboard_boards: {
          default: operationLabels("List workboards", "Listing workboards", "Listed workboards"),
        },
        workboard_board_create: {
          default: operationLabels("Save workboard", "Saving workboard", "Saved workboard"),
        },
        workboard_board_archive: {
          default: operationLabels(
            "Archive workboard",
            "Archiving workboard",
            "Archived workboard",
          ),
          restore: operationLabels(
            "Restore workboard",
            "Restoring workboard",
            "Restored workboard",
          ),
        },
        workboard_board_delete: {
          default: operationLabels("Delete workboard", "Deleting workboard", "Deleted workboard"),
        },
        workboard_sessions_board_read: {
          default: operationLabels(
            "Read sessions board",
            "Reading sessions board",
            "Read sessions board",
          ),
        },
        workboard_sessions_board_update: {
          default: operationLabels(
            "Update sessions board",
            "Updating sessions board",
            "Updated sessions board",
          ),
        },
        workboard_sessions_board_move: {
          default: operationLabels(
            "Move sessions board card",
            "Moving sessions board card",
            "Moved sessions board card",
          ),
        },
        workboard_stats: {
          default: operationLabels(
            "Read workboard statistics",
            "Reading workboard statistics",
            "Read workboard statistics",
          ),
        },
        workboard_runs: {
          default: operationLabels(
            "List workboard runs",
            "Listing workboard runs",
            "Listed workboard runs",
          ),
        },
        workboard_specify: {
          default: operationLabels(
            "Define workboard task",
            "Defining workboard task",
            "Defined workboard task",
          ),
        },
        workboard_decompose: {
          default: operationLabels(
            "Split workboard task",
            "Splitting workboard task",
            "Split workboard task",
          ),
        },
        workboard_notify_subscribe: {
          default: operationLabels(
            "Subscribe to workboard updates",
            "Subscribing to workboard updates",
            "Subscribed to workboard updates",
          ),
        },
        workboard_notify_list: {
          default: operationLabels(
            "List workboard subscriptions",
            "Listing workboard subscriptions",
            "Listed workboard subscriptions",
          ),
        },
        workboard_notify_events: {
          default: operationLabels(
            "Read workboard events",
            "Reading workboard events",
            "Read workboard events",
          ),
        },
        workboard_notify_advance: {
          default: operationLabels(
            "Advance workboard event cursor",
            "Advancing workboard event cursor",
            "Advanced workboard event cursor",
          ),
        },
        workboard_notify_unsubscribe: {
          default: operationLabels(
            "Unsubscribe from workboard updates",
            "Unsubscribing from workboard updates",
            "Unsubscribed from workboard updates",
          ),
        },
        workboard_promote: {
          default: operationLabels(
            "Promote workboard card",
            "Promoting workboard card",
            "Promoted workboard card",
          ),
        },
        workboard_reassign: {
          default: operationLabels(
            "Reassign workboard card",
            "Reassigning workboard card",
            "Reassigned workboard card",
          ),
        },
        workboard_reclaim: {
          default: operationLabels(
            "Reclaim workboard card",
            "Reclaiming workboard card",
            "Reclaimed workboard card",
          ),
        },
        workboard_dispatch: {
          default: operationLabels(
            "Run workboard maintenance",
            "Running workboard maintenance",
            "Ran workboard maintenance",
          ),
        },
        workboard_release: {
          default: operationLabels(
            "Release card claim",
            "Releasing card claim",
            "Released card claim",
          ),
        },
        workboard_comment: {
          default: operationLabels(
            "Comment on workboard card",
            "Commenting on workboard card",
            "Commented on workboard card",
          ),
        },
        workboard_proof: {
          default: operationLabels(
            "Record workboard evidence",
            "Recording workboard evidence",
            "Recorded workboard evidence",
          ),
        },
        workboard_verify: {
          default: operationLabels(
            "Record workboard card check",
            "Recording workboard card check",
            "Recorded workboard card check",
          ),
          confirmed: operationLabels(
            "Verify workboard card",
            "Verifying workboard card",
            "Verified workboard card",
          ),
        },
        workboard_worker_log: {
          default: operationLabels(
            "Record worker log",
            "Recording worker log",
            "Recorded worker log",
          ),
        },
        workboard_protocol_violation: {
          default: operationLabels(
            "Record workboard protocol violation",
            "Recording workboard protocol violation",
            "Recorded workboard protocol violation",
          ),
        },
        workboard_unblock: {
          default: operationLabels(
            "Unblock workboard card",
            "Unblocking workboard card",
            "Unblocked workboard card",
          ),
        },
        workboard_move: {
          default: operationLabels(
            "Move workboard card",
            "Moving workboard card",
            "Moved workboard card",
          ),
        },
        reef_guard_verdict: {
          default: operationLabels(
            "Return guard decision",
            "Returning guard decision",
            "Returned guard decision",
          ),
        },
        wait: {
          default: operationLabels(
            "Wait for tool result",
            "Waiting for tool result",
            "Waited for tool result",
          ),
        },
        memory_search: {
          default: {
            action: "Search memory",
            running: "Searching memory",
            done: "Searched memory",
            actionWithQuery: "Search memory for “{query}”",
            runningWithQuery: "Searching memory for “{query}”",
            doneWithQuery: "Searched memory for “{query}”",
          },
        },
        memory_get: {
          default: operationLabels("Read memory", "Reading memory", "Read memory"),
        },
        personal_instructions: {
          get: operationLabels(
            "Read personal instructions",
            "Reading personal instructions",
            "Read personal instructions",
          ),
          set: operationLabels(
            "Update personal instructions",
            "Updating personal instructions",
            "Updated personal instructions",
          ),
        },
        knowledge_annotate: {
          default: operationLabels(
            "Annotate knowledge context",
            "Annotating knowledge context",
            "Annotated knowledge context",
          ),
        },
        knowledge_attach: {
          default: operationLabels(
            "Upload knowledge source data",
            "Uploading knowledge source data",
            "Uploaded knowledge source data",
          ),
          final: operationLabels(
            "Finish uploading knowledge source file",
            "Finishing knowledge source file upload",
            "Finished uploading knowledge source file",
          ),
        },
        knowledge_attach_file: {
          default: operationLabels(
            "Attach workspace source file",
            "Attaching workspace source file",
            "Attached workspace source file",
          ),
        },
        knowledge_attachment: {
          default: operationLabels(
            "Read knowledge source file",
            "Reading knowledge source file",
            "Read knowledge source file",
          ),
        },
        knowledge_chronicle_day: {
          default: operationLabels(
            "Read knowledge for a day",
            "Reading knowledge for a day",
            "Read knowledge for a day",
          ),
        },
        knowledge_chronicle_last_seen: {
          default: operationLabels(
            "Read latest dated context",
            "Reading latest dated context",
            "Read latest dated context",
          ),
        },
        knowledge_chronicle_since: {
          default: operationLabels(
            "Read recent knowledge",
            "Reading recent knowledge",
            "Read recent knowledge",
          ),
        },
        knowledge_connections: {
          default: operationLabels(
            "Inspect knowledge connections",
            "Inspecting knowledge connections",
            "Inspected knowledge connections",
          ),
        },
        knowledge_correct: {
          default: operationLabels(
            "Correct knowledge",
            "Correcting knowledge",
            "Corrected knowledge",
          ),
        },
        knowledge_create_claim: {
          default: operationLabels(
            "Create knowledge claim",
            "Creating knowledge claim",
            "Created knowledge claim",
          ),
        },
        knowledge_create_relationship: {
          default: operationLabels(
            "Create knowledge relationship",
            "Creating knowledge relationship",
            "Created knowledge relationship",
          ),
        },
        knowledge_diagnostics: {
          default: operationLabels(
            "Check knowledge vault",
            "Checking knowledge vault",
            "Checked knowledge vault",
          ),
        },
        knowledge_edit_body: {
          default: operationLabels(
            "Edit knowledge body",
            "Editing knowledge body",
            "Edited knowledge body",
          ),
        },
        knowledge_evidence_read: {
          default: operationLabels(
            "Read source passage",
            "Reading source passage",
            "Read source passage",
          ),
        },
        knowledge_extract_section: {
          default: operationLabels(
            "Extract knowledge section",
            "Extracting knowledge section",
            "Extracted knowledge section",
          ),
        },
        knowledge_grep: {
          default: operationLabels("Search knowledge", "Searching knowledge", "Searched knowledge"),
        },
        knowledge_history: {
          default: operationLabels(
            "Read knowledge history",
            "Reading knowledge history",
            "Read knowledge history",
          ),
        },
        knowledge_lookup: {
          default: operationLabels(
            "Resolve knowledge identity",
            "Resolving knowledge identity",
            "Resolved knowledge identity",
          ),
        },
        knowledge_merge: {
          default: operationLabels(
            "Merge duplicate pages",
            "Merging duplicate pages",
            "Merged duplicate pages",
          ),
        },
        knowledge_mutation: {
          default: operationLabels(
            "Inspect knowledge publication",
            "Inspecting knowledge publication",
            "Inspected knowledge publication",
          ),
        },
        knowledge_ontology: {
          default: operationLabels("Inspect ontology", "Inspecting ontology", "Inspected ontology"),
        },
        knowledge_publish_batch: {
          default: operationLabels(
            "Publish knowledge batch",
            "Publishing knowledge batch",
            "Published knowledge batch",
          ),
        },
        knowledge_recall: {
          default: operationLabels(
            "Curate automatic recall",
            "Curating automatic recall",
            "Curated automatic recall",
          ),
        },
        knowledge_reconcile_evidence: {
          default: operationLabels(
            "Reconcile knowledge evidence",
            "Reconciling knowledge evidence",
            "Reconciled knowledge evidence",
          ),
          preview: operationLabels(
            "Preview knowledge evidence changes",
            "Previewing knowledge evidence changes",
            "Previewed knowledge evidence changes",
          ),
        },
        knowledge_record: {
          default: operationLabels(
            "Inspect knowledge",
            "Inspecting knowledge",
            "Inspected knowledge",
          ),
        },
        knowledge_records: {
          default: operationLabels("Browse knowledge", "Browsing knowledge", "Browsed knowledge"),
        },
        knowledge_relink: {
          default: {
            action: "Relink remembered claims",
            running: "Relinking remembered claims",
            done: "Checked remembered claims for missing links",
            linked: "Relinked remembered claims",
          },
          preview: operationLabels(
            "Preview links for remembered claims",
            "Previewing links for remembered claims",
            "Previewed links for remembered claims",
          ),
        },
        knowledge_remember: {
          default: operationLabels(
            "Remember knowledge",
            "Remembering knowledge",
            "Remembered knowledge",
          ),
        },
        knowledge_resume: {
          default: operationLabels(
            "Resume knowledge publication",
            "Resuming knowledge publication",
            "Resumed knowledge publication",
          ),
        },
        knowledge_revision: {
          default: operationLabels(
            "Inspect knowledge revision",
            "Inspecting knowledge revision",
            "Inspected knowledge revision",
          ),
        },
        knowledge_save_page: {
          default: operationLabels(
            "Save knowledge page",
            "Saving knowledge page",
            "Saved knowledge page",
          ),
        },
        knowledge_source_check: {
          default: operationLabels(
            "Check ingested source",
            "Checking ingested source",
            "Checked ingested source",
          ),
        },
        knowledge_status: {
          default: operationLabels(
            "Check knowledge status",
            "Checking knowledge status",
            "Checked knowledge status",
          ),
        },
        knowledge_supersede: {
          default: operationLabels("Supersede claims", "Superseding claims", "Superseded claims"),
          restore: operationLabels(
            "Restore superseded claims",
            "Restoring superseded claims",
            "Restored superseded claims",
          ),
        },
        knowledge_timeline: {
          default: operationLabels(
            "Read knowledge timeline",
            "Reading knowledge timeline",
            "Read knowledge timeline",
          ),
        },
        knowledge_unmerge: {
          default: operationLabels(
            "Undo a page merge",
            "Undoing a page merge",
            "Undid a page merge",
          ),
        },
        knowledge_verify: {
          default: {
            action: "Verify knowledge publication",
            running: "Verifying knowledge publication",
            done: "Verified knowledge publication",
            checked: "Checked knowledge publication",
          },
        },
        knowledge_withdraw: {
          default: operationLabels(
            "Withdraw knowledge",
            "Withdrawing knowledge",
            "Withdrew knowledge",
          ),
        },
        intent: {
          create: operationLabels(
            "Create standing instruction",
            "Creating standing instruction",
            "Created standing instruction",
          ),
          list: operationLabels(
            "List standing instructions",
            "Listing standing instructions",
            "Listed standing instructions",
          ),
          cancel: operationLabels(
            "Cancel standing instruction",
            "Canceling standing instruction",
            "Canceled standing instruction",
          ),
        },
        memory_forget: {
          default: operationLabels("Forget memory", "Forgetting memory", "Forgot memory"),
        },
        memory_recall: {
          default: operationLabels(
            "Search saved memories",
            "Searching saved memories",
            "Searched saved memories",
          ),
        },
        memory_store: {
          default: operationLabels("Save memory", "Saving memory", "Saved memory"),
        },
        wiki_apply: {
          default: operationLabels(
            "Apply wiki changes",
            "Applying wiki changes",
            "Applied wiki changes",
          ),
        },
        wiki_get: {
          default: {
            action: "Read wiki page",
            running: "Reading wiki page",
            done: "Read wiki page",
            actionWithQuery: "Read wiki page “{query}”",
            runningWithQuery: "Reading wiki page “{query}”",
            doneWithQuery: "Read wiki page “{query}”",
          },
        },
        wiki_lint: {
          default: operationLabels("Check wiki", "Checking wiki", "Checked wiki"),
        },
        wiki_search: {
          default: operationLabels("Search wiki", "Searching wiki", "Searched wiki"),
        },
        wiki_status: {
          default: operationLabels(
            "Check wiki status",
            "Checking wiki status",
            "Checked wiki status",
          ),
        },
        image_generate: {
          generate: {
            action: "Generate image",
            running: "Generating image",
            done: "Generated image",
            requested: "Requested image generation",
          },
          list: operationLabels("List image models", "Listing image models", "Listed image models"),
          status: operationLabels(
            "Check image generation",
            "Checking image generation",
            "Checked image generation",
          ),
          review: operationLabels(
            "Review generated images",
            "Reviewing generated images",
            "Reviewed generated images",
          ),
          deliver: operationLabels(
            "Approve image delivery",
            "Approving image delivery",
            "Approved image delivery",
          ),
          supersede: operationLabels(
            "Suppress image delivery",
            "Suppressing image delivery",
            "Suppressed image delivery",
          ),
        },
        music_generate: {
          generate: {
            action: "Generate music",
            running: "Generating music",
            done: "Generated music",
            requested: "Requested music generation",
          },
          list: operationLabels("List music models", "Listing music models", "Listed music models"),
          status: operationLabels(
            "Check music generation",
            "Checking music generation",
            "Checked music generation",
          ),
        },
        video_generate: {
          generate: {
            action: "Generate video",
            running: "Generating video",
            done: "Generated video",
            requested: "Requested video generation",
          },
          list: operationLabels("List video models", "Listing video models", "Listed video models"),
          status: operationLabels(
            "Check video generation",
            "Checking video generation",
            "Checked video generation",
          ),
        },
        transcripts: {
          start: operationLabels(
            "Start transcription",
            "Starting transcription",
            "Started transcription",
          ),
          stop: operationLabels(
            "Stop transcription",
            "Stopping transcription",
            "Stopped transcription",
          ),
          status: operationLabels(
            "Check transcription",
            "Checking transcription",
            "Checked transcription",
          ),
          import: operationLabels(
            "Import transcript",
            "Importing transcript",
            "Imported transcript",
          ),
          summarize: operationLabels(
            "Summarize transcript",
            "Summarizing transcript",
            "Summarized transcript",
          ),
        },
        tts: {
          default: operationLabels("Generate speech", "Generating speech", "Generated speech"),
        },
        pdf: {
          default: operationLabels("Read PDF", "Reading PDF", "Read PDF"),
        },
        local_image: {
          default: operationLabels(
            "Inspect image locally",
            "Inspecting image locally",
            "Inspected image locally",
          ),
          task_ocr: operationLabels(
            "Read text in image",
            "Reading text in image",
            "Read text in image",
          ),
        },
        message: {
          send: operationLabels("Send message", "Sending message", "Send message"),
          broadcast: operationLabels(
            "Broadcast message",
            "Broadcasting message",
            "Broadcast message",
          ),
          poll: operationLabels("Create poll", "Creating poll", "Created poll"),
          "poll-vote": operationLabels("Vote in poll", "Voting in poll", "Voted in poll"),
          react: {
            action: "React to message",
            running: "Reacting to message",
            done: "Reacted to message",
            unchanged: "Reaction already present",
          },
          remove_reaction: {
            action: "Remove reaction",
            running: "Removing reaction",
            done: "Removed reaction",
            unchanged: "No reaction removed",
          },
          clear_reactions: {
            action: "Clear reactions",
            running: "Clearing reactions",
            done: "Cleared reactions",
            unchanged: "No reactions cleared",
          },
          reactions: operationLabels("Read reactions", "Reading reactions", "Read reactions"),
          read: operationLabels("Read messages", "Reading messages", "Read messages"),
          edit: operationLabels("Edit message", "Editing message", "Edited message"),
          unsend: operationLabels("Unsend message", "Unsending message", "Unsent message"),
          reply: operationLabels("Reply to message", "Replying to message", "Replied to message"),
          sendWithEffect: operationLabels(
            "Send message with effect",
            "Sending message with effect",
            "Send message with effect",
          ),
          renameGroup: operationLabels("Rename group", "Renaming group", "Renamed group"),
          setGroupIcon: operationLabels("Set group icon", "Setting group icon", "Set group icon"),
          addParticipant: operationLabels(
            "Add participant",
            "Adding participant",
            "Added participant",
          ),
          removeParticipant: operationLabels(
            "Remove participant",
            "Removing participant",
            "Removed participant",
          ),
          leaveGroup: operationLabels("Leave group", "Leaving group", "Left group"),
          sendAttachment: operationLabels(
            "Send attachment",
            "Sending attachment",
            "Sent attachment",
          ),
          delete: operationLabels("Delete message", "Deleting message", "Deleted message"),
          pin: operationLabels("Pin message", "Pinning message", "Pinned message"),
          unpin: operationLabels("Unpin message", "Unpinning message", "Unpinned message"),
          "list-pins": operationLabels(
            "List pinned messages",
            "Listing pinned messages",
            "Listed pinned messages",
          ),
          permissions: operationLabels(
            "Read conversation permissions",
            "Reading conversation permissions",
            "Read conversation permissions",
          ),
          "thread-create": operationLabels("Create thread", "Creating thread", "Created thread"),
          "thread-list": operationLabels("List threads", "Listing threads", "Listed threads"),
          "thread-reply": operationLabels(
            "Reply to thread",
            "Replying to thread",
            "Replied to thread",
          ),
          search: operationLabels("Search messages", "Searching messages", "Searched messages"),
          sticker: operationLabels("Send sticker", "Sending sticker", "Sent sticker"),
          "sticker-search": operationLabels(
            "Search stickers",
            "Searching stickers",
            "Searched stickers",
          ),
          "member-info": operationLabels(
            "Read member information",
            "Reading member information",
            "Read member information",
          ),
          "role-info": operationLabels(
            "Read role information",
            "Reading role information",
            "Read role information",
          ),
          "emoji-list": operationLabels("List emoji", "Listing emoji", "Listed emoji"),
          "emoji-upload": operationLabels("Upload emoji", "Uploading emoji", "Uploaded emoji"),
          "sticker-upload": operationLabels(
            "Upload sticker",
            "Uploading sticker",
            "Uploaded sticker",
          ),
          "role-add": operationLabels("Add role", "Adding role", "Added role"),
          "role-remove": operationLabels("Remove role", "Removing role", "Removed role"),
          "channel-info": operationLabels(
            "Read channel information",
            "Reading channel information",
            "Read channel information",
          ),
          "channel-list": operationLabels("List channels", "Listing channels", "Listed channels"),
          "channel-create": operationLabels(
            "Create channel",
            "Creating channel",
            "Created channel",
          ),
          "conversation-open": operationLabels(
            "Open conversation",
            "Opening conversation",
            "Opened conversation",
          ),
          "channel-edit": operationLabels("Edit channel", "Editing channel", "Edited channel"),
          "channel-delete": operationLabels(
            "Delete channel",
            "Deleting channel",
            "Deleted channel",
          ),
          "channel-move": operationLabels("Move channel", "Moving channel", "Moved channel"),
          "category-create": operationLabels(
            "Create category",
            "Creating category",
            "Created category",
          ),
          "category-edit": operationLabels("Edit category", "Editing category", "Edited category"),
          "category-delete": operationLabels(
            "Delete category",
            "Deleting category",
            "Deleted category",
          ),
          "topic-create": operationLabels("Create topic", "Creating topic", "Created topic"),
          "topic-edit": operationLabels("Edit topic", "Editing topic", "Edited topic"),
          "voice-status": operationLabels(
            "Check voice status",
            "Checking voice status",
            "Checked voice status",
          ),
          "event-list": operationLabels("List events", "Listing events", "Listed events"),
          "event-create": operationLabels("Create event", "Creating event", "Created event"),
          timeout: operationLabels("Time out member", "Timing out member", "Timed out member"),
          kick: operationLabels("Remove member", "Removing member", "Removed member"),
          ban: operationLabels("Ban member", "Banning member", "Banned member"),
          "set-profile": operationLabels("Set profile", "Setting profile", "Set profile"),
          "set-presence": operationLabels("Set presence", "Setting presence", "Set presence"),
          "download-file": operationLabels(
            "Download message file",
            "Downloading message file",
            "Downloaded message file",
          ),
          "upload-file": operationLabels(
            "Upload message file",
            "Uploading message file",
            "Uploaded message file",
          ),
        },
        discussion: {
          default: operationLabels("Discuss question", "Discussing question", "Discussed question"),
        },
        facetime_call: {
          get_status: operationLabels(
            "Check FaceTime call",
            "Checking FaceTime call",
            "Checked FaceTime call",
          ),
          check_readiness: operationLabels(
            "Check FaceTime setup",
            "Checking FaceTime setup",
            "Checked FaceTime setup",
          ),
          initiate_call: operationLabels(
            "Request FaceTime call",
            "Requesting FaceTime call",
            "Requested FaceTime call",
          ),
          end_call: operationLabels(
            "End FaceTime call",
            "Ending FaceTime call",
            "Ended FaceTime call",
          ),
        },
        feishu_app_scopes: {
          default: operationLabels(
            "Read Feishu app permissions",
            "Reading Feishu app permissions",
            "Read Feishu app permissions",
          ),
        },
        feishu_bitable_create_app: {
          default: operationLabels(
            "Create Feishu table app",
            "Creating Feishu table app",
            "Created Feishu table app",
          ),
        },
        feishu_bitable_create_field: {
          default: operationLabels(
            "Create Feishu table field",
            "Creating Feishu table field",
            "Created Feishu table field",
          ),
        },
        feishu_bitable_create_record: {
          default: operationLabels(
            "Create Feishu table record",
            "Creating Feishu table record",
            "Created Feishu table record",
          ),
        },
        feishu_bitable_get_meta: {
          default: operationLabels(
            "Read Feishu table metadata",
            "Reading Feishu table metadata",
            "Read Feishu table metadata",
          ),
        },
        feishu_bitable_get_record: {
          default: operationLabels(
            "Read Feishu table record",
            "Reading Feishu table record",
            "Read Feishu table record",
          ),
        },
        feishu_bitable_list_fields: {
          default: operationLabels(
            "List Feishu table fields",
            "Listing Feishu table fields",
            "Listed Feishu table fields",
          ),
        },
        feishu_bitable_list_records: {
          default: operationLabels(
            "List Feishu table records",
            "Listing Feishu table records",
            "Listed Feishu table records",
          ),
        },
        feishu_bitable_update_record: {
          default: operationLabels(
            "Update Feishu table record",
            "Updating Feishu table record",
            "Updated Feishu table record",
          ),
        },
        feishu_chat: {
          members: operationLabels(
            "List Feishu chat members",
            "Listing Feishu chat members",
            "Listed Feishu chat members",
          ),
          info: operationLabels("Read Feishu chat", "Reading Feishu chat", "Read Feishu chat"),
          member_info: operationLabels(
            "Read Feishu member",
            "Reading Feishu member",
            "Read Feishu member",
          ),
        },
        feishu_doc: {
          read: operationLabels(
            "Read Feishu document",
            "Reading Feishu document",
            "Read Feishu document",
          ),
          write: operationLabels(
            "Write Feishu document",
            "Writing Feishu document",
            "Wrote Feishu document",
          ),
          append: operationLabels(
            "Append to Feishu document",
            "Appending to Feishu document",
            "Appended to Feishu document",
          ),
          insert: operationLabels(
            "Insert into Feishu document",
            "Inserting into Feishu document",
            "Inserted into Feishu document",
          ),
          create: operationLabels(
            "Create Feishu document",
            "Creating Feishu document",
            "Created Feishu document",
          ),
          list_blocks: operationLabels(
            "List document blocks",
            "Listing document blocks",
            "Listed document blocks",
          ),
          get_block: operationLabels(
            "Read document block",
            "Reading document block",
            "Read document block",
          ),
          update_block: operationLabels(
            "Update document block",
            "Updating document block",
            "Updated document block",
          ),
          delete_block: operationLabels(
            "Delete document block",
            "Deleting document block",
            "Deleted document block",
          ),
          create_table: operationLabels(
            "Create document table",
            "Creating document table",
            "Created document table",
          ),
          write_table_cells: operationLabels(
            "Write table cells",
            "Writing table cells",
            "Wrote table cells",
          ),
          create_table_with_values: operationLabels(
            "Create populated document table",
            "Creating populated document table",
            "Created populated document table",
          ),
          insert_table_row: operationLabels(
            "Insert table row",
            "Inserting table row",
            "Inserted table row",
          ),
          insert_table_column: operationLabels(
            "Insert table column",
            "Inserting table column",
            "Inserted table column",
          ),
          delete_table_rows: operationLabels(
            "Delete table rows",
            "Deleting table rows",
            "Deleted table rows",
          ),
          delete_table_columns: operationLabels(
            "Delete table columns",
            "Deleting table columns",
            "Deleted table columns",
          ),
          merge_table_cells: operationLabels(
            "Merge table cells",
            "Merging table cells",
            "Merged table cells",
          ),
          upload_image: operationLabels(
            "Upload document image",
            "Uploading document image",
            "Uploaded document image",
          ),
          upload_file: operationLabels(
            "Upload document file",
            "Uploading document file",
            "Uploaded document file",
          ),
          color_text: operationLabels("Set text color", "Setting text color", "Set text color"),
        },
        feishu_drive: {
          list: operationLabels("List Feishu files", "Listing Feishu files", "Listed Feishu files"),
          info: operationLabels(
            "Read Feishu file information",
            "Reading Feishu file information",
            "Read Feishu file information",
          ),
          create_folder: operationLabels(
            "Create Feishu folder",
            "Creating Feishu folder",
            "Created Feishu folder",
          ),
          move: operationLabels("Move Feishu file", "Moving Feishu file", "Moved Feishu file"),
          delete: operationLabels(
            "Delete Feishu file",
            "Deleting Feishu file",
            "Deleted Feishu file",
          ),
          list_comments: operationLabels(
            "List file comments",
            "Listing file comments",
            "Listed file comments",
          ),
          list_comment_replies: operationLabels(
            "List comment replies",
            "Listing comment replies",
            "Listed comment replies",
          ),
          add_comment: operationLabels(
            "Comment on Feishu file",
            "Commenting on Feishu file",
            "Commented on Feishu file",
          ),
          reply_comment: operationLabels(
            "Reply to file comment",
            "Replying to file comment",
            "Replied to file comment",
          ),
        },
        feishu_perm: {
          list: operationLabels(
            "List Feishu permissions",
            "Listing Feishu permissions",
            "Listed Feishu permissions",
          ),
          add: operationLabels(
            "Add Feishu permission",
            "Adding Feishu permission",
            "Added Feishu permission",
          ),
          remove: operationLabels(
            "Remove Feishu permission",
            "Removing Feishu permission",
            "Removed Feishu permission",
          ),
        },
        feishu_wiki: {
          spaces: operationLabels(
            "List Feishu wiki spaces",
            "Listing Feishu wiki spaces",
            "Listed Feishu wiki spaces",
          ),
          nodes: operationLabels(
            "List Feishu wiki pages",
            "Listing Feishu wiki pages",
            "Listed Feishu wiki pages",
          ),
          get: operationLabels(
            "Read Feishu wiki page",
            "Reading Feishu wiki page",
            "Read Feishu wiki page",
          ),
          search: operationLabels(
            "Search Feishu wiki",
            "Searching Feishu wiki",
            "Searched Feishu wiki",
          ),
          create: operationLabels(
            "Create Feishu wiki page",
            "Creating Feishu wiki page",
            "Created Feishu wiki page",
          ),
          move: operationLabels(
            "Move Feishu wiki page",
            "Moving Feishu wiki page",
            "Moved Feishu wiki page",
          ),
          rename: operationLabels(
            "Rename Feishu wiki page",
            "Renaming Feishu wiki page",
            "Renamed Feishu wiki page",
          ),
        },
        google_meet: {
          join: operationLabels("Join Google Meet", "Joining Google Meet", "Joined Google Meet"),
          create: operationLabels(
            "Create Google Meet",
            "Creating Google Meet",
            "Created Google Meet",
          ),
          status: operationLabels(
            "Check Google Meet",
            "Checking Google Meet",
            "Checked Google Meet",
          ),
          transcript: operationLabels(
            "Read meeting transcript",
            "Reading meeting transcript",
            "Read meeting transcript",
          ),
          participation_context: operationLabels(
            "Read meeting participation context",
            "Reading meeting participation context",
            "Read meeting participation context",
          ),
          participate: operationLabels(
            "Participate in meeting",
            "Participating in meeting",
            "Participated in meeting",
          ),
          setup_status: operationLabels(
            "Check meeting setup",
            "Checking meeting setup",
            "Checked meeting setup",
          ),
          resolve_space: operationLabels(
            "Resolve meeting space",
            "Resolving meeting space",
            "Resolved meeting space",
          ),
          preflight: operationLabels(
            "Check meeting readiness",
            "Checking meeting readiness",
            "Checked meeting readiness",
          ),
          latest: operationLabels(
            "Read latest meeting",
            "Reading latest meeting",
            "Read latest meeting",
          ),
          calendar_events: operationLabels(
            "List calendar meetings",
            "Listing calendar meetings",
            "Listed calendar meetings",
          ),
          artifacts: operationLabels(
            "List meeting artifacts",
            "Listing meeting artifacts",
            "Listed meeting artifacts",
          ),
          attendance: operationLabels(
            "Read meeting attendance",
            "Reading meeting attendance",
            "Read meeting attendance",
          ),
          export: operationLabels("Export meeting", "Exporting meeting", "Exported meeting"),
          recover_current_tab: operationLabels(
            "Recover meeting tab",
            "Recovering meeting tab",
            "Recovered meeting tab",
          ),
          leave: operationLabels("Leave Google Meet", "Leaving Google Meet", "Left Google Meet"),
          end_active_conference: operationLabels(
            "End active conference",
            "Ending active conference",
            "Ended active conference",
          ),
          speak: operationLabels("Speak in meeting", "Speaking in meeting", "Spoke in meeting"),
          test_speech: operationLabels(
            "Check meeting speech",
            "Checking meeting speech",
            "Checked meeting speech",
          ),
          test_listen: operationLabels(
            "Check meeting audio",
            "Checking meeting audio",
            "Checked meeting audio",
          ),
        },
        slack_huddles: {
          join: operationLabels("Join Slack huddle", "Joining Slack huddle", "Joined Slack huddle"),
          leave: operationLabels("Leave Slack huddle", "Leaving Slack huddle", "Left Slack huddle"),
          status: operationLabels(
            "Check Slack huddle",
            "Checking Slack huddle",
            "Checked Slack huddle",
          ),
          transcript: operationLabels(
            "Read Slack huddle transcript",
            "Reading Slack huddle transcript",
            "Read Slack huddle transcript",
          ),
          speak: operationLabels(
            "Speak in Slack huddle",
            "Speaking in Slack huddle",
            "Spoke in Slack huddle",
          ),
        },
        talk_voice: {
          list: operationLabels("List voices", "Listing voices", "Listed voices"),
          set: operationLabels("Set voice", "Setting voice", "Set voice"),
        },
        teams_meetings: {
          join: operationLabels(
            "Join Teams meeting",
            "Joining Teams meeting",
            "Joined Teams meeting",
          ),
          leave: operationLabels(
            "Leave Teams meeting",
            "Leaving Teams meeting",
            "Left Teams meeting",
          ),
          status: operationLabels(
            "Check Teams meeting",
            "Checking Teams meeting",
            "Checked Teams meeting",
          ),
          transcript: operationLabels(
            "Read Teams meeting transcript",
            "Reading Teams meeting transcript",
            "Read Teams meeting transcript",
          ),
          speak: operationLabels(
            "Speak in Teams meeting",
            "Speaking in Teams meeting",
            "Spoke in Teams meeting",
          ),
        },
        voice_call: {
          initiate_call: operationLabels(
            "Request voice call",
            "Requesting voice call",
            "Requested voice call",
          ),
          steer_call: operationLabels(
            "Guide voice call",
            "Guiding voice call",
            "Guided voice call",
          ),
          continue_call: operationLabels(
            "Continue voice call",
            "Continuing voice call",
            "Continued voice call",
          ),
          speak_to_user: operationLabels("Speak in call", "Speaking in call", "Spoke in call"),
          send_dtmf: operationLabels(
            "Send call keypad tones",
            "Sending call keypad tones",
            "Sent call keypad tones",
          ),
          end_call: operationLabels("End voice call", "Ending voice call", "Ended voice call"),
          get_status: operationLabels(
            "Check voice call",
            "Checking voice call",
            "Checked voice call",
          ),
        },
        whatsapp_call: {
          status: operationLabels(
            "Check WhatsApp call",
            "Checking WhatsApp call",
            "Checked WhatsApp call",
          ),
          call: operationLabels(
            "Request WhatsApp call",
            "Requesting WhatsApp call",
            "Requested WhatsApp call",
          ),
        },
        whatsapp_login: {
          start: operationLabels(
            "Start WhatsApp sign-in",
            "Starting WhatsApp sign-in",
            "Started WhatsApp sign-in",
          ),
          wait: operationLabels(
            "Wait for WhatsApp sign-in",
            "Waiting for WhatsApp sign-in",
            "Waited for WhatsApp sign-in",
          ),
        },
        zalouser: {
          send: operationLabels("Send Zalo message", "Sending Zalo message", "Sent Zalo message"),
          image: operationLabels("Send Zalo image", "Sending Zalo image", "Sent Zalo image"),
          link: operationLabels("Send Zalo link", "Sending Zalo link", "Sent Zalo link"),
          friends: operationLabels(
            "List Zalo friends",
            "Listing Zalo friends",
            "Listed Zalo friends",
          ),
          groups: operationLabels("List Zalo groups", "Listing Zalo groups", "Listed Zalo groups"),
          me: operationLabels("Read Zalo profile", "Reading Zalo profile", "Read Zalo profile"),
          status: operationLabels(
            "Check Zalo connection",
            "Checking Zalo connection",
            "Checked Zalo connection",
          ),
        },
        zoom_meetings: {
          join: operationLabels("Join Zoom meeting", "Joining Zoom meeting", "Joined Zoom meeting"),
          leave: operationLabels("Leave Zoom meeting", "Leaving Zoom meeting", "Left Zoom meeting"),
          status: operationLabels(
            "Check Zoom meeting",
            "Checking Zoom meeting",
            "Checked Zoom meeting",
          ),
          transcript: operationLabels(
            "Read Zoom meeting transcript",
            "Reading Zoom meeting transcript",
            "Read Zoom meeting transcript",
          ),
          speak: operationLabels(
            "Speak in Zoom meeting",
            "Speaking in Zoom meeting",
            "Spoke in Zoom meeting",
          ),
        },
        facetime_end_call: {
          default: operationLabels(
            "End FaceTime call",
            "Ending FaceTime call",
            "Ended FaceTime call",
          ),
        },
        openclaw_end_call: {
          default: operationLabels("End voice call", "Ending voice call", "Ended voice call"),
        },
        web_search: {
          default: {
            action: "Search the web",
            running: "Searching the web",
            done: "Searched the web",
            actionWithQuery: "Search the web for “{query}”",
            runningWithQuery: "Searching the web for “{query}”",
            doneWithQuery: "Searched the web for “{query}”",
          },
        },
        web_fetch: {
          default: operationLabels("Read webpage", "Reading webpage", "Read webpage"),
        },
        x_search: {
          default: operationLabels("Search X", "Searching X", "Searched X"),
        },
        browser: {
          doctor: operationLabels(
            "Check browser setup",
            "Checking browser setup",
            "Checked browser setup",
          ),
          status: operationLabels(
            "Check browser status",
            "Checking browser status",
            "Checked browser status",
          ),
          start: operationLabels("Start browser", "Starting browser", "Started browser"),
          stop: operationLabels("Stop browser", "Stopping browser", "Stopped browser"),
          profiles: operationLabels(
            "List browser profiles",
            "Listing browser profiles",
            "Listed browser profiles",
          ),
          importprofile: operationLabels(
            "Import browser profile",
            "Importing browser profile",
            "Imported browser profile",
          ),
          tabs: operationLabels("List browser tabs", "Listing browser tabs", "Listed browser tabs"),
          open: operationLabels("Open browser tab", "Opening browser tab", "Opened browser tab"),
          focus: operationLabels(
            "Focus browser tab",
            "Focusing browser tab",
            "Focused browser tab",
          ),
          close: operationLabels("Close browser tab", "Closing browser tab", "Closed browser tab"),
          snapshot: operationLabels(
            "Read browser page",
            "Reading browser page",
            "Read browser page",
          ),
          screenshot: operationLabels(
            "Capture browser screenshot",
            "Capturing browser screenshot",
            "Captured browser screenshot",
          ),
          navigate: operationLabels("Navigate browser", "Navigating browser", "Navigated browser"),
          console: operationLabels(
            "Read browser console",
            "Reading browser console",
            "Read browser console",
          ),
          requests: operationLabels(
            "Read browser requests",
            "Reading browser requests",
            "Read browser requests",
          ),
          errors: operationLabels(
            "Read browser errors",
            "Reading browser errors",
            "Read browser errors",
          ),
          text: operationLabels("Read page text", "Reading page text", "Read page text"),
          judge: operationLabels("Evaluate page", "Evaluating page", "Evaluated page"),
          emulate: operationLabels(
            "Emulate browser environment",
            "Emulating browser environment",
            "Emulated browser environment",
          ),
          pdf: operationLabels("Save page as PDF", "Saving page as PDF", "Saved page as PDF"),
          download: operationLabels(
            "Download browser file",
            "Downloading browser file",
            "Downloaded browser file",
          ),
          waitfordownload: operationLabels(
            "Wait for browser download",
            "Waiting for browser download",
            "Waited for browser download",
          ),
          upload: operationLabels(
            "Upload browser file",
            "Uploading browser file",
            "Uploaded browser file",
          ),
          dialog: operationLabels(
            "Handle browser dialog",
            "Handling browser dialog",
            "Handled browser dialog",
          ),
          act: operationLabels(
            "Interact with browser",
            "Interacting with browser",
            "Interacted with browser",
          ),
          act_batch: operationLabels(
            "Run browser actions",
            "Running browser actions",
            "Ran browser actions",
          ),
          act_click: operationLabels(
            "Click browser element",
            "Clicking browser element",
            "Clicked browser element",
          ),
          act_clickCoords: operationLabels(
            "Click browser coordinates",
            "Clicking browser coordinates",
            "Clicked browser coordinates",
          ),
          act_type: operationLabels("Type in browser", "Typing in browser", "Typed in browser"),
          act_press: operationLabels(
            "Press browser key",
            "Pressing browser key",
            "Pressed browser key",
          ),
          act_hover: operationLabels(
            "Hover over browser element",
            "Hovering over browser element",
            "Hovered over browser element",
          ),
          act_scrollIntoView: operationLabels(
            "Scroll browser element into view",
            "Scrolling browser element into view",
            "Scrolled browser element into view",
          ),
          act_drag: operationLabels(
            "Drag browser element",
            "Dragging browser element",
            "Dragged browser element",
          ),
          act_select: operationLabels(
            "Select browser option",
            "Selecting browser option",
            "Selected browser option",
          ),
          act_fill: operationLabels(
            "Fill browser fields",
            "Filling browser fields",
            "Filled browser fields",
          ),
          act_resize: operationLabels(
            "Resize browser viewport",
            "Resizing browser viewport",
            "Resized browser viewport",
          ),
          act_wait: operationLabels(
            "Wait for browser condition",
            "Waiting for browser condition",
            "Waited for browser condition",
          ),
          act_evaluate: operationLabels(
            "Run browser JavaScript",
            "Running browser JavaScript",
            "Ran browser JavaScript",
          ),
          act_close: operationLabels(
            "Close browser tab",
            "Closing browser tab",
            "Closed browser tab",
          ),
        },
        screen: {
          default: operationLabels("Read screen", "Reading screen", "Read screen"),
          split_right: operationLabels(
            "Split pane to the right",
            "Splitting pane to the right",
            "Split pane to the right",
          ),
          split_down: operationLabels(
            "Split pane below",
            "Splitting pane below",
            "Split pane below",
          ),
          close_pane: operationLabels("Close pane", "Closing pane", "Closed pane"),
          focus: operationLabels("Focus pane", "Focusing pane", "Focused pane"),
          sidebar_show: operationLabels("Show sidebar", "Showing sidebar", "Showed sidebar"),
          sidebar_hide: operationLabels("Hide sidebar", "Hiding sidebar", "Hid sidebar"),
          terminal_show: operationLabels("Show terminal", "Showing terminal", "Showed terminal"),
          terminal_hide: operationLabels("Hide terminal", "Hiding terminal", "Hid terminal"),
          browser_show: operationLabels("Show browser", "Showing browser", "Showed browser"),
          browser_hide: operationLabels("Hide browser", "Hiding browser", "Hid browser"),
          desktop_show: operationLabels("Show desktop", "Showing desktop", "Showed desktop"),
          desktop_hide: operationLabels("Hide desktop", "Hiding desktop", "Hid desktop"),
          portal_show: operationLabels("Show portal", "Showing portal", "Showed portal"),
          portal_hide: operationLabels("Hide portal", "Hiding portal", "Hid portal"),
          navigate: operationLabels(
            "Navigate OpenClaw",
            "Navigating OpenClaw",
            "Navigated OpenClaw",
          ),
          template_review: operationLabels(
            "Show template review",
            "Showing template review",
            "Showed template review",
          ),
          github_identity_settings: operationLabels(
            "Open GitHub identity settings",
            "Opening GitHub identity settings",
            "Opened GitHub identity settings",
          ),
        },
        theme: {
          list: operationLabels("List themes", "Listing themes", "Listed themes"),
          get: operationLabels("Read theme", "Reading theme", "Read theme"),
          set: operationLabels("Set theme", "Setting theme", "Set theme"),
          import: operationLabels("Import theme", "Importing theme", "Imported theme"),
        },
        dashboard: {
          read: operationLabels("Read dashboard", "Reading dashboard", "Read dashboard"),
          tab_create: operationLabels(
            "Create dashboard tab",
            "Creating dashboard tab",
            "Created dashboard tab",
          ),
          tab_update: operationLabels(
            "Update dashboard tab",
            "Updating dashboard tab",
            "Updated dashboard tab",
          ),
          tab_delete: operationLabels(
            "Delete dashboard tab",
            "Deleting dashboard tab",
            "Deleted dashboard tab",
          ),
          tabs_reorder: operationLabels(
            "Reorder dashboard tabs",
            "Reordering dashboard tabs",
            "Reordered dashboard tabs",
          ),
          widget_put: operationLabels(
            "Set dashboard widget",
            "Setting dashboard widget",
            "Set dashboard widget",
          ),
          widget_move: operationLabels(
            "Move dashboard widget",
            "Moving dashboard widget",
            "Moved dashboard widget",
          ),
          widget_resize: operationLabels(
            "Resize dashboard widget",
            "Resizing dashboard widget",
            "Resized dashboard widget",
          ),
          widget_remove: operationLabels(
            "Remove dashboard widget",
            "Removing dashboard widget",
            "Removed dashboard widget",
          ),
          focus_tab: operationLabels(
            "Focus dashboard tab",
            "Focusing dashboard tab",
            "Focused dashboard tab",
          ),
          set_presentation: operationLabels(
            "Set dashboard layout",
            "Setting dashboard layout",
            "Set dashboard layout",
          ),
          set_default_presentation: operationLabels(
            "Set default dashboard layout",
            "Setting default dashboard layout",
            "Set default dashboard layout",
          ),
        },
        terminal: {
          read: operationLabels("Read terminal", "Reading terminal", "Read terminal"),
          list: operationLabels("List terminals", "Listing terminals", "Listed terminals"),
          resize: operationLabels("Resize terminal", "Resizing terminal", "Resized terminal"),
          close: operationLabels("Close terminal", "Closing terminal", "Closed terminal"),
          input: operationLabels(
            "Send terminal input",
            "Sending terminal input",
            "Sent terminal input",
          ),
        },
        portal: {
          open: operationLabels("Open portal", "Opening portal", "Opened portal"),
          list: operationLabels("List portals", "Listing portals", "Listed portals"),
          close: operationLabels("Close portal", "Closing portal", "Closed portal"),
        },
        canvas: {
          present: operationLabels("Show canvas", "Showing canvas", "Showed canvas"),
          hide: operationLabels("Hide canvas", "Hiding canvas", "Hid canvas"),
          navigate: operationLabels("Navigate canvas", "Navigating canvas", "Navigated canvas"),
        },
        show_widget: {
          default: operationLabels("Show widget", "Showing widget", "Showed widget"),
        },
        nodes: {
          status: operationLabels("Check nodes", "Checking nodes", "Checked nodes"),
          describe: operationLabels("Describe node", "Describing node", "Described node"),
          pending: operationLabels(
            "List node requests",
            "Listing node requests",
            "Listed node requests",
          ),
          approve: operationLabels(
            "Approve node request",
            "Approving node request",
            "Approved node request",
          ),
          reject: operationLabels(
            "Reject node request",
            "Rejecting node request",
            "Rejected node request",
          ),
          notify: operationLabels(
            "Send node notification",
            "Sending node notification",
            "Sent node notification",
          ),
          camera_snap: operationLabels(
            "Capture camera photo",
            "Capturing camera photo",
            "Captured camera photo",
          ),
          camera_list: operationLabels("List cameras", "Listing cameras", "Listed cameras"),
          camera_clip: operationLabels(
            "Record camera clip",
            "Recording camera clip",
            "Recorded camera clip",
          ),
          camera_ptz: operationLabels("Move camera", "Moving camera", "Moved camera"),
          photos_latest: operationLabels(
            "Read latest photos",
            "Reading latest photos",
            "Read latest photos",
          ),
          screen_record: operationLabels(
            "Record node screen",
            "Recording node screen",
            "Recorded node screen",
          ),
          screen_snapshot: operationLabels(
            "Capture node screen",
            "Capturing node screen",
            "Captured node screen",
          ),
          location_get: operationLabels(
            "Read node location",
            "Reading node location",
            "Read node location",
          ),
          notifications_list: operationLabels(
            "List node notifications",
            "Listing node notifications",
            "Listed node notifications",
          ),
          notifications_action: operationLabels(
            "Act on node notification",
            "Acting on node notification",
            "Acted on node notification",
          ),
          device_status: operationLabels(
            "Check device status",
            "Checking device status",
            "Checked device status",
          ),
          device_info: operationLabels(
            "Read device information",
            "Reading device information",
            "Read device information",
          ),
          device_permissions: operationLabels(
            "Read device permissions",
            "Reading device permissions",
            "Read device permissions",
          ),
          device_health: operationLabels(
            "Check device health",
            "Checking device health",
            "Checked device health",
          ),
          which: operationLabels(
            "Locate node executable",
            "Locating node executable",
            "Located node executable",
          ),
          invoke: operationLabels(
            "Invoke node command",
            "Invoking node command",
            "Invoked node command",
          ),
        },
        computer: {
          screenshot: operationLabels("Capture screen", "Capturing screen", "Captured screen"),
          left_click: operationLabels("Click", "Clicking", "Clicked"),
          right_click: operationLabels("Right-click", "Right-clicking", "Right-clicked"),
          middle_click: operationLabels("Middle-click", "Middle-clicking", "Middle-clicked"),
          double_click: operationLabels("Double-click", "Double-clicking", "Double-clicked"),
          triple_click: operationLabels("Triple-click", "Triple-clicking", "Triple-clicked"),
          mouse_move: operationLabels("Move pointer", "Moving pointer", "Moved pointer"),
          left_click_drag: operationLabels("Drag", "Dragging", "Dragged"),
          left_mouse_down: operationLabels(
            "Press mouse button",
            "Pressing mouse button",
            "Pressed mouse button",
          ),
          left_mouse_up: operationLabels(
            "Release mouse button",
            "Releasing mouse button",
            "Released mouse button",
          ),
          scroll: operationLabels("Scroll", "Scrolling", "Scrolled"),
          type: operationLabels("Type text", "Typing text", "Typed text"),
          key: operationLabels("Press key", "Pressing key", "Pressed key"),
          hold_key: operationLabels("Hold key", "Holding key", "Held key"),
          wait: operationLabels("Wait", "Waiting", "Waited"),
          list_apps: operationLabels("List apps", "Listing apps", "Listed apps"),
          list_windows: operationLabels("List windows", "Listing windows", "Listed windows"),
          get_accessibility_tree: operationLabels(
            "Read accessibility tree",
            "Reading accessibility tree",
            "Read accessibility tree",
          ),
          get_cursor_position: operationLabels(
            "Read pointer position",
            "Reading pointer position",
            "Read pointer position",
          ),
          get_window_state: operationLabels("Read window", "Reading window", "Read window"),
          launch_app: operationLabels("Launch app", "Launching app", "Launched app"),
          kill_app: operationLabels("Stop app", "Stopping app", "Stopped app"),
          bring_to_front: operationLabels("Focus window", "Focusing window", "Focused window"),
          set_value: operationLabels("Set field value", "Setting field value", "Set field value"),
          zoom: operationLabels("Zoom", "Zooming", "Zoomed"),
          get_browser_state: operationLabels(
            "Read browser state",
            "Reading browser state",
            "Read browser state",
          ),
          browser_prepare: operationLabels(
            "Prepare browser",
            "Preparing browser",
            "Prepared browser",
          ),
          browser_navigate: operationLabels(
            "Navigate browser",
            "Navigating browser",
            "Navigated browser",
          ),
          browser_click: operationLabels(
            "Click browser element",
            "Clicking browser element",
            "Clicked browser element",
          ),
          browser_type: operationLabels("Type in browser", "Typing in browser", "Typed in browser"),
          browser_dialog: operationLabels(
            "Handle browser dialog",
            "Handling browser dialog",
            "Handled browser dialog",
          ),
          browser_set_input_files: operationLabels(
            "Select browser upload files",
            "Selecting browser upload files",
            "Selected browser upload files",
          ),
          browser_download: operationLabels(
            "Download browser file",
            "Downloading browser file",
            "Downloaded browser file",
          ),
          browser_pointer: operationLabels(
            "Move browser pointer",
            "Moving browser pointer",
            "Moved browser pointer",
          ),
          escalate_scope: operationLabels(
            "Request broader computer access",
            "Requesting broader computer access",
            "Requested broader computer access",
          ),
          get_recording_state: operationLabels(
            "Check screen recording",
            "Checking screen recording",
            "Checked screen recording",
          ),
          start_recording: operationLabels(
            "Start screen recording",
            "Starting screen recording",
            "Started screen recording",
          ),
          stop_recording: operationLabels(
            "Stop screen recording",
            "Stopping screen recording",
            "Stopped screen recording",
          ),
          replay_trajectory: operationLabels(
            "Replay computer actions",
            "Replaying computer actions",
            "Replayed computer actions",
          ),
          invoke_menu: operationLabels(
            "Select menu item",
            "Selecting menu item",
            "Selected menu item",
          ),
          take_control: operationLabels(
            "Request computer control",
            "Requesting computer control",
            "Requested computer control",
          ),
        },
        mobile_ui: {
          observe: operationLabels(
            "Read mobile screen",
            "Reading mobile screen",
            "Read mobile screen",
          ),
          act: operationLabels(
            "Interact with mobile app",
            "Interacting with mobile app",
            "Interacted with mobile app",
          ),
        },
        deep_research: {
          start: operationLabels("Start research", "Starting research", "Started research"),
          status: operationLabels("Check research", "Checking research", "Checked research"),
          result: operationLabels(
            "Read research result",
            "Reading research result",
            "Read research result",
          ),
          resume: operationLabels("Resume research", "Resuming research", "Resumed research"),
          cancel: operationLabels("Cancel research", "Canceling research", "Canceled research"),
          capabilities: operationLabels(
            "Read research capabilities",
            "Reading research capabilities",
            "Read research capabilities",
          ),
        },
        firecrawl_search: {
          default: operationLabels(
            "Search the web with Firecrawl",
            "Searching the web with Firecrawl",
            "Searched the web with Firecrawl",
          ),
        },
        firecrawl_scrape: {
          default: operationLabels(
            "Read webpage with Firecrawl",
            "Reading webpage with Firecrawl",
            "Read webpage with Firecrawl",
          ),
        },
        tavily_search: {
          default: operationLabels(
            "Search the web with Tavily",
            "Searching the web with Tavily",
            "Searched the web with Tavily",
          ),
        },
        tavily_extract: {
          default: operationLabels(
            "Read webpage with Tavily",
            "Reading webpage with Tavily",
            "Read webpage with Tavily",
          ),
        },
        ls: {
          default: operationLabels("List files", "Listing files", "Listed files"),
        },
        process: {
          list: operationLabels("List processes", "Listing processes", "Listed processes"),
          poll: operationLabels("Check process", "Checking process", "Checked process"),
          log: operationLabels("Read process log", "Reading process log", "Read process log"),
          write: operationLabels("Write to process", "Writing to process", "Wrote to process"),
          "send-keys": operationLabels(
            "Send keys to process",
            "Sending keys to process",
            "Sent keys to process",
          ),
          submit: operationLabels(
            "Submit process input",
            "Submitting process input",
            "Submitted process input",
          ),
          paste: operationLabels(
            "Paste into process",
            "Pasting into process",
            "Pasted into process",
          ),
          kill: operationLabels(
            "Request process stop",
            "Requesting process stop",
            "Requested process stop",
          ),
          clear: operationLabels(
            "Remove finished process record",
            "Removing finished process record",
            "Removed finished process record",
          ),
          remove: operationLabels(
            "Remove process record",
            "Removing process record",
            "Removed process record",
          ),
        },
        code_execution: {
          default: operationLabels("Run code", "Running code", "Ran code"),
        },
        secrets: {
          request: operationLabels("Request secret", "Requesting secret", "Requested secret"),
          list: operationLabels("List secret names", "Listing secret names", "Listed secret names"),
          delete: operationLabels("Delete secret", "Deleting secret", "Deleted secret"),
        },
        search: {
          default: operationLabels("Search files", "Searching files", "Searched files"),
        },
        find: {
          default: operationLabels("Find files", "Finding files", "Found files"),
        },
        grep: {
          default: operationLabels(
            "Search file contents",
            "Searching file contents",
            "Searched file contents",
          ),
        },
        glob: {
          default: operationLabels("Find files", "Finding files", "Found files"),
        },
        crabbox: {
          profiles: operationLabels(
            "List Crabbox profiles",
            "Listing Crabbox profiles",
            "Listed Crabbox profiles",
          ),
          create: {
            action: "Create Crabbox",
            running: "Creating Crabbox",
            done: "Created Crabbox",
            reused: "Reused Crabbox",
          },
          status: operationLabels("Check Crabbox", "Checking Crabbox", "Checked Crabbox"),
          exec: operationLabels(
            "Run command in Crabbox",
            "Running command in Crabbox",
            "Ran command in Crabbox",
          ),
          process_status: operationLabels(
            "Check Crabbox process",
            "Checking Crabbox process",
            "Checked Crabbox process",
          ),
          process_stop: operationLabels(
            "Stop Crabbox process",
            "Stopping Crabbox process",
            "Stopped Crabbox process",
          ),
          stop: {
            action: "Stop Crabbox",
            running: "Stopping Crabbox",
            done: "Stopped Crabbox",
            nothingToStop: "No Crabbox to stop",
          },
        },
        diffs: {
          default: operationLabels(
            "Show file differences",
            "Showing file differences",
            "Showed file differences",
          ),
        },
        file_fetch: {
          default: operationLabels("Fetch file", "Fetching file", "Fetched file"),
        },
        dir_list: {
          default: operationLabels("List directory", "Listing directory", "Listed directory"),
        },
        dir_fetch: {
          default: operationLabels("Fetch directory", "Fetching directory", "Fetched directory"),
        },
        file_write: {
          default: operationLabels("Write file", "Writing file", "Wrote file"),
        },
        qa_restart_wait: {
          default: operationLabels(
            "Wait through restart",
            "Waiting through restart",
            "Waited through restart",
          ),
        },
        decision_evaluate: {
          default: operationLabels(
            "Evaluate criteria",
            "Evaluating criteria",
            "Evaluated criteria",
          ),
        },
        presence: {
          list: operationLabels("List presence", "Listing presence", "Listed presence"),
          person: operationLabels(
            "Read person presence",
            "Reading person presence",
            "Read person presence",
          ),
          device: operationLabels(
            "Read device presence",
            "Reading device presence",
            "Read device presence",
          ),
        },
        sessions: {
          patch: operationLabels("Update chat", "Updating chat", "Updated chat"),
          group_list: operationLabels(
            "List chat groups",
            "Listing chat groups",
            "Listed chat groups",
          ),
          group_set: operationLabels("Set chat group", "Setting chat group", "Set chat group"),
          group_rename: operationLabels(
            "Rename chat group",
            "Renaming chat group",
            "Renamed chat group",
          ),
          group_delete: operationLabels(
            "Delete chat group",
            "Deleting chat group",
            "Deleted chat group",
          ),
        },
        sessions_create: {
          default: operationLabels("Create chat", "Creating chat", "Created chat"),
        },
        conversations_list: {
          default: operationLabels(
            "List conversations",
            "Listing conversations",
            "Listed conversations",
          ),
        },
        conversations_send: {
          default: {
            action: "Send to conversation",
            running: "Sending to conversation",
          },
        },
        conversations_turn: {
          default: {
            action: "Send and wait for a reply",
            running: "Sending and waiting for a reply",
          },
        },
        github_identity_status: {
          default: operationLabels(
            "Check GitHub identity",
            "Checking GitHub identity",
            "Checked GitHub identity",
          ),
        },
        github_publish: {
          publish: operationLabels(
            "Publish GitHub changes",
            "Publishing GitHub changes",
            "Published GitHub changes",
          ),
          readiness: operationLabels(
            "Check publication readiness",
            "Checking publication readiness",
            "Checked publication readiness",
          ),
          inspect_pr: operationLabels(
            "Inspect pull request",
            "Inspecting pull request",
            "Inspected pull request",
          ),
          create_issue: operationLabels(
            "Create GitHub issue",
            "Creating GitHub issue",
            "Created GitHub issue",
          ),
          prepare_pr: operationLabels(
            "Prepare pull request",
            "Preparing pull request",
            "Prepared pull request",
          ),
          refresh_base: operationLabels(
            "Refresh pull request base",
            "Refreshing pull request base",
            "Refreshed pull request base",
          ),
          edit: operationLabels("Edit pull request", "Editing pull request", "Edited pull request"),
          ready: operationLabels(
            "Mark pull request ready",
            "Marking pull request ready",
            "Marked pull request ready",
          ),
          request_review: operationLabels(
            "Request review",
            "Requesting review",
            "Requested review",
          ),
          upload_evidence: operationLabels(
            "Upload review evidence",
            "Uploading review evidence",
            "Uploaded review evidence",
          ),
        },
        session_project: {
          list: operationLabels("List projects", "Listing projects", "Listed projects"),
          move: {
            ...operationLabels(
              "Move chat to project",
              "Moving chat to project",
              "Moved chat to project",
            ),
            requested: "Project move requested · chat resumes automatically",
          },
        },
        subagents: {
          wait: operationLabels(
            "Wait for subagents",
            "Waiting for subagents",
            "Waited for subagents",
          ),
        },
        session_status: {
          default: operationLabels(
            "Check chat status",
            "Checking chat status",
            "Checked chat status",
          ),
        },
        suggest_task: {
          default: operationLabels("Suggest task", "Suggesting task", "Suggested task"),
        },
        dismiss_task: {
          default: operationLabels("Dismiss task", "Dismissing task", "Dismissed task"),
        },
        agents_list: {
          default: operationLabels("List agents", "Listing agents", "Listed agents"),
        },
        create_goal: {
          default: operationLabels("Create goal", "Creating goal", "Created goal"),
        },
        update_goal: {
          default: operationLabels("Update goal", "Updating goal", "Updated goal"),
          status_complete: operationLabels(
            "Mark goal complete",
            "Marking goal complete",
            "Marked goal complete",
          ),
          status_paused: operationLabels("Pause goal", "Pausing goal", "Paused goal"),
          status_blocked: operationLabels(
            "Mark goal blocked",
            "Marking goal blocked",
            "Marked goal blocked",
          ),
        },
        skill_workshop: {
          list: operationLabels(
            "List workspace skills",
            "Listing workspace skills",
            "Listed workspace skills",
          ),
          view: operationLabels(
            "Read workspace skill",
            "Reading workspace skill",
            "Read workspace skill",
          ),
          create: operationLabels(
            "Create workspace skill",
            "Creating workspace skill",
            "Created workspace skill",
          ),
          patch: operationLabels(
            "Patch workspace skill",
            "Patching workspace skill",
            "Patched workspace skill",
          ),
          write_file: operationLabels("Write skill file", "Writing skill file", "Wrote skill file"),
          remove_file: operationLabels(
            "Remove skill file",
            "Removing skill file",
            "Removed skill file",
          ),
          archive: operationLabels("Archive skill", "Archiving skill", "Archived skill"),
          restore: operationLabels("Restore skill", "Restoring skill", "Restored skill"),
          draft: operationLabels(
            "Draft skill changes",
            "Drafting skill changes",
            "Drafted skill changes",
          ),
          discard: operationLabels(
            "Discard skill draft",
            "Discarding skill draft",
            "Discarded skill draft",
          ),
        },
        skill_library: {
          list: operationLabels(
            "List library skills",
            "Listing library skills",
            "Listed library skills",
          ),
          read: operationLabels(
            "Read library skill",
            "Reading library skill",
            "Read library skill",
          ),
          create: operationLabels(
            "Create library skill",
            "Creating library skill",
            "Created library skill",
          ),
          update: operationLabels(
            "Update library skill",
            "Updating library skill",
            "Updated library skill",
          ),
          share: operationLabels("Share skill", "Sharing skill", "Shared skill"),
          unshare: operationLabels(
            "Stop sharing skill",
            "Stopping sharing skill",
            "Stopped sharing skill",
          ),
          transfer: operationLabels("Transfer skill", "Transferring skill", "Transferred skill"),
          activate: operationLabels("Activate skill", "Activating skill", "Activated skill"),
          remove: operationLabels(
            "Remove library skill",
            "Removing library skill",
            "Removed library skill",
          ),
          rollback: operationLabels(
            "Restore skill version",
            "Restoring skill version",
            "Restored skill version",
          ),
        },
        tool_describe: {
          default: operationLabels(
            "Read tool instructions",
            "Reading tool instructions",
            "Read tool instructions",
          ),
        },
        codex_threads: {
          default: operationLabels(
            "Manage Codex chats",
            "Managing Codex chats",
            "Managed Codex chats",
          ),
          list: operationLabels("List Codex chats", "Listing Codex chats", "Listed Codex chats"),
          read: operationLabels("Read Codex chat", "Reading Codex chat", "Read Codex chat"),
          fork: operationLabels("Fork Codex chat", "Forking Codex chat", "Forked Codex chat"),
          rename: operationLabels("Rename Codex chat", "Renaming Codex chat", "Renamed Codex chat"),
          archive: operationLabels(
            "Archive Codex chat",
            "Archiving Codex chat",
            "Archived Codex chat",
          ),
          unarchive: operationLabels(
            "Restore Codex chat",
            "Restoring Codex chat",
            "Restored Codex chat",
          ),
        },
        codex_plugins: {
          default: operationLabels(
            "List Codex plugins",
            "Listing Codex plugins",
            "Listed Codex plugins",
          ),
        },
        codex_endpoint_probe: {
          default: operationLabels(
            "Check Codex connection",
            "Checking Codex connection",
            "Checked Codex connection",
          ),
        },
        codex_sessions_list: {
          default: operationLabels("List Codex chats", "Listing Codex chats", "Listed Codex chats"),
        },
        codex_session_read: {
          default: operationLabels("Read Codex chat", "Reading Codex chat", "Read Codex chat"),
        },
        codex_session_send: {
          default: operationLabels(
            "Send to Codex chat",
            "Sending to Codex chat",
            "Sent to Codex chat",
          ),
        },
        codex_session_interrupt: {
          default: operationLabels(
            "Interrupt Codex chat",
            "Interrupting Codex chat",
            "Interrupted Codex chat",
          ),
        },
      },
    },
  },
} satisfies TranslationMap;

export const registerChatToolOperationsEnglish = Object.assign(
  () => Object.assign(en.chat.toolCards, enChatToolOperations.chat.toolCards),
  { catalog: enChatToolOperations },
);
