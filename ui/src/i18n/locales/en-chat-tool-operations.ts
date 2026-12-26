import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

function operationLabels(action: string, running: string, done: string, subject: string) {
  return {
    action: `${action} ${subject}`,
    running: `${running} ${subject}`,
    done: `${done} ${subject}`,
  };
}

export const operationRole = Symbol("operationRole");

function resultLabels(action: string, running: string, done: string, subject: string) {
  return { ...operationLabels(action, running, done, subject), [operationRole]: "result" as const };
}

function labelsFor(action: string, running: string, done: string) {
  return (subject: string) => operationLabels(action, running, done, subject);
}

function resultFor(action: string, running: string, done: string) {
  return (subject: string) => resultLabels(action, running, done, subject);
}

const addLabels = resultFor("Add", "Adding", "Added");
const archiveLabels = resultFor("Archive", "Archiving", "Archived");
const cancelLabels = resultFor("Cancel", "Canceling", "Canceled");
const captureLabels = labelsFor("Capture", "Capturing", "Captured");
const checkLabels = labelsFor("Check", "Checking", "Checked");
const clickLabels = labelsFor("Click", "Clicking", "Clicked");
const closeLabels = labelsFor("Close", "Closing", "Closed");
const createLabels = resultFor("Create", "Creating", "Created");
const deleteLabels = resultFor("Delete", "Deleting", "Deleted");
const downloadLabels = labelsFor("Download", "Downloading", "Downloaded");
const editLabels = resultFor("Edit", "Editing", "Edited");
const endLabels = labelsFor("End", "Ending", "Ended");
const findLabels = labelsFor("Find", "Finding", "Found");
const focusLabels = labelsFor("Focus", "Focusing", "Focused");
const hideLabels = labelsFor("Hide", "Hiding", "Hid");
const importLabels = resultFor("Import", "Importing", "Imported");
const insertLabels = resultFor("Insert", "Inserting", "Inserted");
const inspectLabels = labelsFor("Inspect", "Inspecting", "Inspected");
const joinLabels = labelsFor("Join", "Joining", "Joined");
const leaveLabels = labelsFor("Leave", "Leaving", "Left");
const listLabels = labelsFor("List", "Listing", "Listed");
const markLabels = resultFor("Mark", "Marking", "Marked");
const moveLabels = resultFor("Move", "Moving", "Moved");
const navigateLabels = labelsFor("Navigate", "Navigating", "Navigated");
const openLabels = labelsFor("Open", "Opening", "Opened");
const pressLabels = labelsFor("Press", "Pressing", "Pressed");
const readLabels = labelsFor("Read", "Reading", "Read");
const recordLabels = resultFor("Record", "Recording", "Recorded");
const removeLabels = resultFor("Remove", "Removing", "Removed");
const renameLabels = resultFor("Rename", "Renaming", "Renamed");
const replyLabels = resultFor("Reply", "Replying", "Replied");
const requestLabels = (subject: string) => ({
  ...operationLabels("Request", "Requesting", "Requested", subject),
  [operationRole]: "request" as const,
});
const resizeLabels = labelsFor("Resize", "Resizing", "Resized");
const restoreLabels = resultFor("Restore", "Restoring", "Restored");
const resumeLabels = labelsFor("Resume", "Resuming", "Resumed");
const runLabels = labelsFor("Run", "Running", "Ran");
const saveLabels = resultFor("Save", "Saving", "Saved");
const searchLabels = labelsFor("Search", "Searching", "Searched");
const selectLabels = labelsFor("Select", "Selecting", "Selected");
const sendLabels = resultFor("Send", "Sending", "Sent");
const setLabels = resultFor("Set", "Setting", "Set");
const showLabels = labelsFor("Show", "Showing", "Showed");
const speakLabels = labelsFor("Speak", "Speaking", "Spoke");
const splitLabels = labelsFor("Split", "Splitting", "Split");
const startLabels = resultFor("Start", "Starting", "Started");
const stopLabels = resultFor("Stop", "Stopping", "Stopped");
const typeLabels = labelsFor("Type", "Typing", "Typed");
const updateLabels = resultFor("Update", "Updating", "Updated");
const uploadLabels = resultFor("Upload", "Uploading", "Uploaded");
const waitLabels = labelsFor("Wait", "Waiting", "Waited");
const writeLabels = resultFor("Write", "Writing", "Wrote");

const enChatToolOperations = {
  chat: {
    toolCards: {
      noResultRecorded: "No result recorded",
      operationUnknown: "{action} · outcome unknown",
      operationPendingPublication: "{action} · pending publication",
      operationNotApplied: "{action} · not applied",
      namedOperation: "{action} · {name}",
      checkingGoal: "Checking goal",
      checkedGoal: "Checked goal",
      checkGoal: "Check goal",
      viewingImage: "Viewing image",
      viewedImage: "Viewed image",
      viewedImages: "Viewed {count} images",
      viewImage: "View image",
      askingQuestion: "Asking you a question",
      askedQuestion: "Asked you a question",
      askingQuestions: "Asking you questions",
      askedQuestions: "Asked you questions",
      questionRequest: "Question request",
      listingSubagents: "Listing subagents",
      listedSubagents: "Listed subagents",
      listSubagents: "List subagents",
      readChat: "Read chat",
      readingChat: "Reading chat",
      sessionSend: {
        sending: "Sending message",
        sendingNamed: "Sending message to {name}",
        sent: "Sent message",
        sentNamed: "Sent message to {name}",
        replyTimedOut: "Sent · reply timed out",
        replyTimedOutNamed: "Sent · reply timed out · {name}",
        replyUnavailable: "Sent · reply unavailable",
        replyUnavailableNamed: "Sent · reply unavailable · {name}",
        unconfirmed: "Delivery unconfirmed",
        unconfirmedNamed: "Delivery unconfirmed · {name}",
        queued: "Message queued",
        queuedNamed: "Queued message to {name}",
        deferred: "Message deferred",
        deferredNamed: "Message deferred · {name}",
        send: "Send message",
        sendNamed: "Send message to {name}",
      },
      waitingForAgents: "Waiting for subagents",
      waitedForAgents: "Waited for agents",
      waitForAgents: "Wait for subagents",
      waitingForNamedAgents: "Waiting for {names}",
      waitedForNamedAgents: "Waited for {names}",
      waitForNamedAgents: "Wait for {names}",
      searchingSkills: "Searching skills",
      searchedSkills: "Searched skills",
      skillSearch: "Search skills",
      readingSkill: "Reading skill",
      readSkill: "Read skill",
      chatRead: "Chat history",
      searchedChats: "Searched chats",
      searchingChats: "Searching chats",
      chatSearch: "Chat search",
      listingChats: "Listing chats",
      listedChats: "Listed chats",
      listChats: "List chats",
      selectingTools: "Selecting tools",
      selectedTools: "Selected tools",
      selectTools: "Select tools",
      operationPreview: "Preview: {action}",
      openChildChat: "Open child chat",
      searchingTools: "Searching tools",
      searchedTools: "Searched tools",
      searchTools: "Search tools",
      waitingForReview: "Not sent · Waiting for review",
      reviewUnavailable: "Review status unavailable",
      reviewDenied: "Denied · Not sent",
      reviewApproved: "Approved",
      reviewRejected: "Not sent. Check your friendship before sending again.",
      reviewUnconfirmed: "Send unconfirmed. Check with your friend before sending again.",
      reviewHeld: "Review closed",
      conversationDelivery: {
        sent: "Sent to conversation",
        queued: "Message queued",
        suppressed: "Message not sent",
        held: "Message held for review",
        failed: "Message delivery failed",
        partial: "Message partially delivered",
        broadcastFailed: "Broadcast failed",
        broadcastPartial: "Broadcast partially delivered",
        unknown: "Delivery unconfirmed",
        replied: "Sent · reply received",
        timeout: "Sent · reply timed out",
        replyUnavailable: "Sent · reply unavailable",
      },
      group: {
        viewedImages: "Viewed images",
        imageFailed: "Image inspection failed",
        checkedChats: "Checked chats",
        checkedChatsAndSubagents: "Checked chats and subagents",
        exploredWeb: "Searched and read web pages",
        readAndFetched: "Read files, fetched pages",
        updatedMemory: "Updated memory",
        filesAndKnowledge: "Updated files and Knowledge",
        knowledgePending: "Knowledge update pending",
        knowledgeUnchanged: "Knowledge already saved",
        knowledgeNotApplied: "Knowledge update not applied",
        knowledgeUnconfirmed: "Knowledge update unconfirmed",
        sentCount: "{count} sent",
        sentMessages: "Sent {count} messages",
        couldNotSend: "Couldn’t send message",
        couldNotSendNamed: "Couldn’t send to {name}",
        failedCount: "{count} failed",
        failedMessages: "{count} messages failed",
        partialCount: "{count} partially sent",
        suppressedCount: "{count} not sent",
        unknownCount: "{count} unconfirmed",
        deferredCount: "{count} deferred",
        heldCount: "{count} held for review",
        timedOut: "Reply timed out",
        replyUnavailable: "Reply unavailable",
        webSearchFailed: "Web search failed",
        searchFailed: "Search failed",
        pendingPublication: "Update pending",
        requests: "Requested changes",
        queuedCount: "{count} queued",
        unconfirmedAction: "{action} unconfirmed",
        unconfirmedActions: "{count} actions unconfirmed",
        failedActions: "{count} actions failed",
        filesFailed: "File operations failed",
      },
      operationLabels: {
        automations: {
          default: {
            action: "Automation action",
            running: "Using the automation tool",
            done: "Automation action completed",
          },
          status: checkLabels("automation service"),
          list: listLabels("automations"),
          get: readLabels("automation"),
          plan: operationLabels("Plan", "Planning", "Planned", "automations"),
          add: createLabels("automation"),
          update: updateLabels("automation"),
          remove: removeLabels("automation"),
          run: requestLabels("automation run"),
          runs: listLabels("automation runs"),
          wake: requestLabels("agent wake"),
          bind: resultLabels("Bind", "Binding", "Bound", "automation"),
          scratch_get: readLabels("automation notes"),
          scratch_set: saveLabels("automation notes"),
          record_result: recordLabels("automation result"),
          next_check: resultLabels("Schedule", "Scheduling", "Scheduled", "next automation check"),
        },
        gateway: {
          config_get: readLabels("Gateway configuration"),
          config_schema_lookup: readLabels("configuration schema"),
          users_getRole: readLabels("user role"),
          users_setRole: setLabels("user role"),
          update_run: requestLabels("OpenClaw update"),
          restart: requestLabels("Gateway restart"),
          update_cleanup: operationLabels("Clean", "Cleaning", "Cleaned", "up previous update"),
        },
        plugins: {
          list: listLabels("plugins"),
          inspect: inspectLabels("plugin"),
          search: searchLabels("plugins"),
          install: resultLabels("Install", "Installing", "Installed", "plugin"),
          enable: resultLabels("Enable", "Enabling", "Enabled", "plugin"),
          disable: resultLabels("Disable", "Disabling", "Disabled", "plugin"),
          uninstall: resultLabels("Uninstall", "Uninstalling", "Uninstalled", "plugin"),
          reload: operationLabels("Reload", "Reloading", "Reloaded", "plugins"),
          reloadAndResume: operationLabels(
            "Ask",
            "Asking",
            "Asked",
            "to reload plugins and resume chat",
          ),
        },
        openclaw: {
          status: checkLabels("OpenClaw status"),
          models: listLabels("models"),
          agents: listLabels("agents"),
          channels: listLabels("channels"),
          channel_info: readLabels("channel information"),
          audit: operationLabels("Audit", "Auditing", "Audited", "OpenClaw"),
          validate_config: operationLabels("Validate", "Validating", "Validated", "configuration"),
          doctor: checkLabels("OpenClaw setup"),
          health: checkLabels("OpenClaw health"),
          config_get: readLabels("configuration"),
          config_schema: readLabels("configuration schema"),
          gateway_status: checkLabels("Gateway status"),
          overview: readLabels("OpenClaw overview"),
          plugin_list: listLabels("plugins"),
          plugin_search: searchLabels("plugins"),
          template_review: requestLabels("template review"),
          template_install: requestLabels("template installation"),
          connect_channel: requestLabels("channel setup"),
          configure_skills: requestLabels("skill setup"),
          configure_search: requestLabels("web search setup"),
          configure_gateway: requestLabels("Gateway setup"),
          import_memory: requestLabels("memory import setup"),
          configure_model_provider: requestLabels("model provider sign-in guidance"),
          manage_model_accounts: requestLabels("model account settings"),
          open_agent: requestLabels("agent chat"),
          open_setup: requestLabels("setup guidance"),
          setup: requestLabels("OpenClaw setup"),
          set_default_model: requestLabels("default model change"),
          config_set: requestLabels("configuration change"),
          config_unset: requestLabels("configuration value removal"),
          config_set_ref: requestLabels("secret reference change"),
          create_agent: requestLabels("agent creation"),
          create_team: requestLabels("team creation"),
          gateway_start: requestLabels("Gateway start"),
          gateway_stop: requestLabels("Gateway stop"),
          gateway_restart: requestLabels("Gateway restart"),
          plugin_install: requestLabels("plugin installation"),
          plugin_activate_artifact: requestLabels("plugin artifact activation"),
          plugin_uninstall: requestLabels("plugin removal"),
        },
        structured_output: {
          default: operationLabels("Return", "Returning", "Returned", "structured result"),
        },
        dispatch_action: {
          default: operationLabels("Dispatch", "Dispatching", "Dispatched", "action"),
        },
        tool_call: {
          default: operationLabels("Call", "Calling", "Called", "tool"),
        },
        tool_call_update: {
          default: updateLabels("tool call"),
        },
        autoreview: {
          default: operationLabels("Review", "Reviewing", "Reviewed", "changes"),
        },
        github_read: {
          default: readLabels("GitHub"),
        },
        github_search: {
          default: searchLabels("GitHub"),
        },
        "llm-task": {
          default: runLabels("structured model task"),
        },
        lobster: {
          run: runLabels("workflow"),
          resume: resumeLabels("workflow"),
          cancel: cancelLabels("workflow"),
          decline: operationLabels("Decline", "Declining", "Declined", "workflow approval"),
        },
        mcp_events: {
          default: readLabels("MCP events"),
        },
        node_inference: {
          discover: findLabels("inference nodes"),
          run: runLabels("model on node"),
        },
        onepassword: {
          list: listLabels("1Password items"),
          get: readLabels("1Password item"),
        },
        visitor_invite: {
          default: resultLabels("Invite", "Inviting", "Invited", "visitor"),
        },
        visitor_revoke: {
          default: resultLabels("Revoke", "Revoking", "Revoked", "visitor access"),
        },
        visitor_list: {
          default: listLabels("visitors"),
        },
        workboard_list: {
          default: listLabels("workboard cards"),
        },
        workboard_create: {
          default: createLabels("workboard card"),
        },
        workboard_link: {
          default: resultLabels("Link", "Linking", "Linked", "workboard cards"),
        },
        workboard_read: {
          default: readLabels("workboard card"),
        },
        workboard_claim: {
          default: resultLabels("Claim", "Claiming", "Claimed", "workboard card"),
        },
        workboard_heartbeat: {
          default: resultLabels("Renew", "Renewing", "Renewed", "card claim"),
        },
        workboard_complete: {
          default: resultLabels("Complete", "Completing", "Completed", "workboard card"),
        },
        workboard_attachment_add: {
          default: resultLabels("Attach", "Attaching", "Attached", "file to card"),
        },
        workboard_attachment_read: {
          default: readLabels("card attachment"),
        },
        workboard_attachment_delete: {
          default: deleteLabels("card attachment"),
        },
        workboard_block: {
          default: resultLabels("Block", "Blocking", "Blocked", "workboard card"),
        },
        workboard_boards: {
          default: listLabels("workboards"),
        },
        workboard_board_create: {
          default: saveLabels("workboard"),
        },
        workboard_board_archive: {
          default: archiveLabels("workboard"),
          restore: restoreLabels("workboard"),
        },
        workboard_board_delete: {
          default: deleteLabels("workboard"),
        },
        workboard_sessions_board_read: {
          default: readLabels("sessions board"),
        },
        workboard_sessions_board_update: {
          default: updateLabels("sessions board"),
        },
        workboard_sessions_board_move: {
          default: moveLabels("sessions board card"),
        },
        workboard_stats: {
          default: readLabels("workboard statistics"),
        },
        workboard_runs: {
          default: listLabels("workboard runs"),
        },
        workboard_specify: {
          default: resultLabels("Define", "Defining", "Defined", "workboard task"),
        },
        workboard_decompose: {
          default: splitLabels("workboard task"),
        },
        workboard_notify_subscribe: {
          default: resultLabels("Subscribe", "Subscribing", "Subscribed", "to workboard updates"),
        },
        workboard_notify_list: {
          default: listLabels("workboard subscriptions"),
        },
        workboard_notify_events: {
          default: readLabels("workboard events"),
        },
        workboard_notify_advance: {
          default: resultLabels("Advance", "Advancing", "Advanced", "workboard event cursor"),
        },
        workboard_notify_unsubscribe: {
          default: resultLabels(
            "Unsubscribe",
            "Unsubscribing",
            "Unsubscribed",
            "from workboard updates",
          ),
        },
        workboard_promote: {
          default: resultLabels("Promote", "Promoting", "Promoted", "workboard card"),
        },
        workboard_reassign: {
          default: resultLabels("Reassign", "Reassigning", "Reassigned", "workboard card"),
        },
        workboard_reclaim: {
          default: resultLabels("Reclaim", "Reclaiming", "Reclaimed", "workboard card"),
        },
        workboard_dispatch: {
          default: runLabels("workboard maintenance"),
        },
        workboard_release: {
          default: resultLabels("Release", "Releasing", "Released", "card claim"),
        },
        workboard_comment: {
          default: resultLabels("Comment", "Commenting", "Commented", "on workboard card"),
        },
        workboard_proof: {
          default: recordLabels("workboard evidence"),
        },
        workboard_verify: {
          default: recordLabels("workboard card check"),
          confirmed: operationLabels("Verify", "Verifying", "Verified", "workboard card"),
        },
        workboard_worker_log: {
          default: recordLabels("worker log"),
        },
        workboard_protocol_violation: {
          default: recordLabels("workboard protocol violation"),
        },
        workboard_unblock: {
          default: resultLabels("Unblock", "Unblocking", "Unblocked", "workboard card"),
        },
        workboard_move: {
          default: moveLabels("workboard card"),
        },
        reef_guard_verdict: {
          default: operationLabels("Return", "Returning", "Returned", "guard decision"),
        },
        wait: {
          default: waitLabels("for tool result"),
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
          default: readLabels("memory"),
        },
        personal_instructions: {
          get: readLabels("personal instructions"),
          set: updateLabels("personal instructions"),
        },
        knowledge_annotate: {
          default: resultLabels("Annotate", "Annotating", "Annotated", "knowledge context"),
        },
        knowledge_attach: {
          default: uploadLabels("knowledge source data"),
          final: {
            action: "Finish uploading knowledge source file",
            running: "Finishing knowledge source file upload",
            done: "Finished uploading knowledge source file",
          },
        },
        knowledge_attach_file: {
          default: resultLabels("Attach", "Attaching", "Attached", "workspace source file"),
        },
        knowledge_attachment: {
          default: readLabels("knowledge source file"),
        },
        knowledge_chronicle_day: {
          default: readLabels("knowledge for a day"),
        },
        knowledge_chronicle_last_seen: {
          default: readLabels("latest dated context"),
        },
        knowledge_chronicle_since: {
          default: readLabels("recent knowledge"),
        },
        knowledge_connections: {
          default: inspectLabels("knowledge connections"),
        },
        knowledge_correct: {
          default: resultLabels("Correct", "Correcting", "Corrected", "knowledge"),
        },
        knowledge_create_claim: {
          default: createLabels("knowledge claim"),
        },
        knowledge_create_relationship: {
          default: createLabels("knowledge relationship"),
        },
        knowledge_diagnostics: {
          default: checkLabels("knowledge vault"),
        },
        knowledge_edit_body: {
          default: editLabels("knowledge body"),
        },
        knowledge_evidence_read: {
          default: readLabels("source passage"),
        },
        knowledge_extract_section: {
          default: operationLabels("Extract", "Extracting", "Extracted", "knowledge section"),
        },
        knowledge_grep: {
          default: searchLabels("knowledge"),
        },
        knowledge_history: {
          default: readLabels("knowledge history"),
        },
        knowledge_lookup: {
          default: operationLabels("Resolve", "Resolving", "Resolved", "knowledge identity"),
        },
        knowledge_merge: {
          default: resultLabels("Merge", "Merging", "Merged", "duplicate pages"),
        },
        knowledge_mutation: {
          default: inspectLabels("knowledge publication"),
        },
        knowledge_ontology: {
          default: inspectLabels("ontology"),
        },
        knowledge_publish_batch: {
          default: resultLabels("Publish", "Publishing", "Published", "knowledge batch"),
        },
        knowledge_recall: {
          default: operationLabels("Curate", "Curating", "Curated", "automatic recall"),
        },
        knowledge_reconcile_evidence: {
          default: resultLabels("Reconcile", "Reconciling", "Reconciled", "knowledge evidence"),
          preview: operationLabels(
            "Preview",
            "Previewing",
            "Previewed",
            "knowledge evidence changes",
          ),
        },
        knowledge_record: {
          default: inspectLabels("knowledge"),
        },
        knowledge_records: {
          default: operationLabels("Browse", "Browsing", "Browsed", "knowledge"),
        },
        knowledge_relink: {
          default: {
            action: "Relink remembered claims",
            running: "Relinking remembered claims",
            done: "Checked remembered claims for missing links",
            linked: "Relinked remembered claims",
          },
          preview: operationLabels(
            "Preview",
            "Previewing",
            "Previewed",
            "links for remembered claims",
          ),
        },
        knowledge_remember: {
          default: resultLabels("Remember", "Remembering", "Remembered", "knowledge"),
        },
        knowledge_resume: {
          default: resumeLabels("knowledge publication"),
        },
        knowledge_revision: {
          default: inspectLabels("knowledge revision"),
        },
        knowledge_save_page: {
          default: saveLabels("knowledge page"),
        },
        knowledge_source_check: {
          default: checkLabels("ingested source"),
        },
        knowledge_status: {
          default: checkLabels("knowledge status"),
        },
        knowledge_supersede: {
          default: resultLabels("Supersede", "Superseding", "Superseded", "claims"),
          restore: restoreLabels("superseded claims"),
        },
        knowledge_timeline: {
          default: readLabels("knowledge timeline"),
        },
        knowledge_unmerge: {
          default: resultLabels("Undo", "Undoing", "Undid", "a page merge"),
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
          default: resultLabels("Withdraw", "Withdrawing", "Withdrew", "knowledge"),
        },
        intent: {
          create: createLabels("standing instruction"),
          list: listLabels("standing instructions"),
          cancel: cancelLabels("standing instruction"),
        },
        memory_forget: {
          default: resultLabels("Forget", "Forgetting", "Forgot", "memory"),
        },
        memory_recall: {
          default: searchLabels("saved memories"),
        },
        memory_store: {
          default: { ...saveLabels("memory"), unchanged: "Memory already saved" },
        },
        wiki_apply: {
          default: resultLabels("Apply", "Applying", "Applied", "wiki changes"),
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
          default: checkLabels("wiki"),
        },
        wiki_search: {
          default: searchLabels("wiki"),
        },
        wiki_status: {
          default: checkLabels("wiki status"),
        },
        image_generate: {
          generate: {
            ...resultLabels("Generate", "Generating", "Generated", "image"),
            requested: "Requested image generation",
          },
          list: listLabels("image models"),
          status: checkLabels("image generation"),
          review: operationLabels("Review", "Reviewing", "Reviewed", "generated images"),
          deliver: resultLabels("Approve", "Approving", "Approved", "image delivery"),
          supersede: operationLabels("Suppress", "Suppressing", "Suppressed", "image delivery"),
        },
        music_generate: {
          generate: {
            ...resultLabels("Generate", "Generating", "Generated", "music"),
            requested: "Requested music generation",
          },
          list: listLabels("music models"),
          status: checkLabels("music generation"),
        },
        video_generate: {
          generate: {
            ...resultLabels("Generate", "Generating", "Generated", "video"),
            requested: "Requested video generation",
          },
          list: listLabels("video models"),
          status: checkLabels("video generation"),
        },
        transcripts: {
          start: startLabels("transcription"),
          stop: stopLabels("transcription"),
          status: checkLabels("transcription"),
          import: importLabels("transcript"),
          summarize: operationLabels("Summarize", "Summarizing", "Summarized", "transcript"),
        },
        tts: {
          default: operationLabels("Generate", "Generating", "Generated", "speech"),
        },
        pdf: {
          default: readLabels("PDF"),
        },
        local_image: {
          default: inspectLabels("image locally"),
          task_ocr: readLabels("text in image"),
        },
        message: {
          send: operationLabels("Send", "Sending", "Send", "message"),
          broadcast: operationLabels("Broadcast", "Broadcasting", "Broadcast", "message"),
          poll: createLabels("poll"),
          "poll-vote": resultLabels("Vote", "Voting", "Voted", "in poll"),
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
          reactions: readLabels("reactions"),
          read: readLabels("messages"),
          edit: editLabels("message"),
          unsend: resultLabels("Unsend", "Unsending", "Unsent", "message"),
          reply: replyLabels("to message"),
          sendWithEffect: resultLabels("Send", "Sending", "Send", "message with effect"),
          renameGroup: renameLabels("group"),
          setGroupIcon: setLabels("group icon"),
          addParticipant: addLabels("participant"),
          removeParticipant: removeLabels("participant"),
          leaveGroup: leaveLabels("group"),
          sendAttachment: sendLabels("attachment"),
          delete: deleteLabels("message"),
          pin: resultLabels("Pin", "Pinning", "Pinned", "message"),
          unpin: resultLabels("Unpin", "Unpinning", "Unpinned", "message"),
          "list-pins": listLabels("pinned messages"),
          permissions: readLabels("conversation permissions"),
          "thread-create": createLabels("thread"),
          "thread-list": listLabels("threads"),
          "thread-reply": replyLabels("to thread"),
          search: searchLabels("messages"),
          sticker: sendLabels("sticker"),
          "sticker-search": searchLabels("stickers"),
          "member-info": readLabels("member information"),
          "role-info": readLabels("role information"),
          "emoji-list": listLabels("emoji"),
          "emoji-upload": uploadLabels("emoji"),
          "sticker-upload": uploadLabels("sticker"),
          "role-add": addLabels("role"),
          "role-remove": removeLabels("role"),
          "channel-info": readLabels("channel information"),
          "channel-list": listLabels("channels"),
          "channel-create": createLabels("channel"),
          "conversation-open": openLabels("conversation"),
          "channel-edit": editLabels("channel"),
          "channel-delete": deleteLabels("channel"),
          "channel-move": moveLabels("channel"),
          "category-create": createLabels("category"),
          "category-edit": editLabels("category"),
          "category-delete": deleteLabels("category"),
          "topic-create": createLabels("topic"),
          "topic-edit": editLabels("topic"),
          "voice-status": checkLabels("voice status"),
          "event-list": listLabels("events"),
          "event-create": createLabels("event"),
          timeout: operationLabels("Time", "Timing", "Timed", "out member"),
          kick: removeLabels("member"),
          ban: resultLabels("Ban", "Banning", "Banned", "member"),
          "set-profile": setLabels("profile"),
          "set-presence": setLabels("presence"),
          "download-file": downloadLabels("message file"),
          "upload-file": uploadLabels("message file"),
        },
        discussion: {
          default: operationLabels("Discuss", "Discussing", "Discussed", "question"),
        },
        facetime_call: {
          get_status: checkLabels("FaceTime call"),
          check_readiness: checkLabels("FaceTime setup"),
          initiate_call: requestLabels("FaceTime call"),
          end_call: endLabels("FaceTime call"),
        },
        feishu_app_scopes: {
          default: readLabels("Feishu app permissions"),
        },
        feishu_bitable_create_app: {
          default: createLabels("Feishu table app"),
        },
        feishu_bitable_create_field: {
          default: createLabels("Feishu table field"),
        },
        feishu_bitable_create_record: {
          default: createLabels("Feishu table record"),
        },
        feishu_bitable_get_meta: {
          default: readLabels("Feishu table metadata"),
        },
        feishu_bitable_get_record: {
          default: readLabels("Feishu table record"),
        },
        feishu_bitable_list_fields: {
          default: listLabels("Feishu table fields"),
        },
        feishu_bitable_list_records: {
          default: listLabels("Feishu table records"),
        },
        feishu_bitable_update_record: {
          default: updateLabels("Feishu table record"),
        },
        feishu_chat: {
          members: listLabels("Feishu chat members"),
          info: readLabels("Feishu chat"),
          member_info: readLabels("Feishu member"),
        },
        feishu_doc: {
          read: readLabels("Feishu document"),
          write: writeLabels("Feishu document"),
          append: resultLabels("Append", "Appending", "Appended", "to Feishu document"),
          insert: insertLabels("into Feishu document"),
          create: createLabels("Feishu document"),
          list_blocks: listLabels("document blocks"),
          get_block: readLabels("document block"),
          update_block: updateLabels("document block"),
          delete_block: deleteLabels("document block"),
          create_table: createLabels("document table"),
          write_table_cells: writeLabels("table cells"),
          create_table_with_values: createLabels("populated document table"),
          insert_table_row: insertLabels("table row"),
          insert_table_column: insertLabels("table column"),
          delete_table_rows: deleteLabels("table rows"),
          delete_table_columns: deleteLabels("table columns"),
          merge_table_cells: resultLabels("Merge", "Merging", "Merged", "table cells"),
          upload_image: uploadLabels("document image"),
          upload_file: uploadLabels("document file"),
          color_text: setLabels("text color"),
        },
        feishu_drive: {
          list: listLabels("Feishu files"),
          info: readLabels("Feishu file information"),
          create_folder: createLabels("Feishu folder"),
          move: moveLabels("Feishu file"),
          delete: deleteLabels("Feishu file"),
          list_comments: listLabels("file comments"),
          list_comment_replies: listLabels("comment replies"),
          add_comment: resultLabels("Comment", "Commenting", "Commented", "on Feishu file"),
          reply_comment: replyLabels("to file comment"),
        },
        feishu_perm: {
          list: listLabels("Feishu permissions"),
          add: addLabels("Feishu permission"),
          remove: removeLabels("Feishu permission"),
        },
        feishu_wiki: {
          spaces: listLabels("Feishu wiki spaces"),
          nodes: listLabels("Feishu wiki pages"),
          get: readLabels("Feishu wiki page"),
          search: searchLabels("Feishu wiki"),
          create: createLabels("Feishu wiki page"),
          move: moveLabels("Feishu wiki page"),
          rename: renameLabels("Feishu wiki page"),
        },
        google_meet: {
          join: joinLabels("Google Meet"),
          create: createLabels("Google Meet"),
          status: checkLabels("Google Meet"),
          transcript: readLabels("meeting transcript"),
          participation_context: readLabels("meeting participation context"),
          participate: operationLabels(
            "Participate",
            "Participating",
            "Participated",
            "in meeting",
          ),
          setup_status: checkLabels("meeting setup"),
          resolve_space: operationLabels("Resolve", "Resolving", "Resolved", "meeting space"),
          preflight: checkLabels("meeting readiness"),
          latest: readLabels("latest meeting"),
          calendar_events: listLabels("calendar meetings"),
          artifacts: listLabels("meeting artifacts"),
          attendance: readLabels("meeting attendance"),
          export: operationLabels("Export", "Exporting", "Exported", "meeting"),
          recover_current_tab: operationLabels("Recover", "Recovering", "Recovered", "meeting tab"),
          leave: leaveLabels("Google Meet"),
          end_active_conference: endLabels("active conference"),
          speak: speakLabels("in meeting"),
          test_speech: checkLabels("meeting speech"),
          test_listen: checkLabels("meeting audio"),
        },
        slack_huddles: {
          join: joinLabels("Slack huddle"),
          leave: leaveLabels("Slack huddle"),
          status: checkLabels("Slack huddle"),
          transcript: readLabels("Slack huddle transcript"),
          speak: speakLabels("in Slack huddle"),
        },
        talk_voice: {
          list: listLabels("voices"),
          set: setLabels("voice"),
        },
        teams_meetings: {
          join: joinLabels("Teams meeting"),
          leave: leaveLabels("Teams meeting"),
          status: checkLabels("Teams meeting"),
          transcript: readLabels("Teams meeting transcript"),
          speak: speakLabels("in Teams meeting"),
        },
        voice_call: {
          initiate_call: requestLabels("voice call"),
          steer_call: operationLabels("Guide", "Guiding", "Guided", "voice call"),
          continue_call: operationLabels("Continue", "Continuing", "Continued", "voice call"),
          speak_to_user: speakLabels("in call"),
          send_dtmf: sendLabels("call keypad tones"),
          end_call: endLabels("voice call"),
          get_status: checkLabels("voice call"),
        },
        whatsapp_call: {
          status: checkLabels("WhatsApp call"),
          call: requestLabels("WhatsApp call"),
        },
        whatsapp_login: {
          start: startLabels("WhatsApp sign-in"),
          wait: waitLabels("for WhatsApp sign-in"),
        },
        zalouser: {
          send: sendLabels("Zalo message"),
          image: sendLabels("Zalo image"),
          link: sendLabels("Zalo link"),
          friends: listLabels("Zalo friends"),
          groups: listLabels("Zalo groups"),
          me: readLabels("Zalo profile"),
          status: checkLabels("Zalo connection"),
        },
        zoom_meetings: {
          join: joinLabels("Zoom meeting"),
          leave: leaveLabels("Zoom meeting"),
          status: checkLabels("Zoom meeting"),
          transcript: readLabels("Zoom meeting transcript"),
          speak: speakLabels("in Zoom meeting"),
        },
        facetime_end_call: {
          default: endLabels("FaceTime call"),
        },
        openclaw_end_call: {
          default: endLabels("voice call"),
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
          default: readLabels("webpage"),
        },
        x_search: {
          default: searchLabels("X"),
        },
        browser: {
          doctor: checkLabels("browser setup"),
          status: checkLabels("browser status"),
          start: startLabels("browser"),
          stop: stopLabels("browser"),
          profiles: listLabels("browser profiles"),
          importprofile: importLabels("browser profile"),
          tabs: listLabels("browser tabs"),
          open: openLabels("browser tab"),
          focus: focusLabels("browser tab"),
          close: closeLabels("browser tab"),
          snapshot: readLabels("browser page"),
          screenshot: captureLabels("browser screenshot"),
          navigate: navigateLabels("browser"),
          console: readLabels("browser console"),
          requests: readLabels("browser requests"),
          errors: readLabels("browser errors"),
          text: readLabels("page text"),
          judge: operationLabels("Evaluate", "Evaluating", "Evaluated", "page"),
          emulate: operationLabels("Emulate", "Emulating", "Emulated", "browser environment"),
          pdf: saveLabels("page as PDF"),
          download: downloadLabels("browser file"),
          waitfordownload: waitLabels("for browser download"),
          upload: uploadLabels("browser file"),
          dialog: operationLabels("Handle", "Handling", "Handled", "browser dialog"),
          act: operationLabels("Interact", "Interacting", "Interacted", "with browser"),
          act_batch: runLabels("browser actions"),
          act_click: clickLabels("browser element"),
          act_clickCoords: clickLabels("browser coordinates"),
          act_type: typeLabels("in browser"),
          act_press: pressLabels("browser key"),
          act_hover: operationLabels("Hover", "Hovering", "Hovered", "over browser element"),
          act_scrollIntoView: operationLabels(
            "Scroll",
            "Scrolling",
            "Scrolled",
            "browser element into view",
          ),
          act_drag: operationLabels("Drag", "Dragging", "Dragged", "browser element"),
          act_select: selectLabels("browser option"),
          act_fill: operationLabels("Fill", "Filling", "Filled", "browser fields"),
          act_resize: resizeLabels("browser viewport"),
          act_wait: waitLabels("for browser condition"),
          act_evaluate: runLabels("browser JavaScript"),
          act_close: closeLabels("browser tab"),
        },
        screen: {
          default: readLabels("screen"),
          split_right: splitLabels("pane to the right"),
          split_down: splitLabels("pane below"),
          close_pane: closeLabels("pane"),
          focus: focusLabels("pane"),
          sidebar_show: showLabels("sidebar"),
          sidebar_hide: hideLabels("sidebar"),
          terminal_show: showLabels("terminal"),
          terminal_hide: hideLabels("terminal"),
          browser_show: showLabels("browser"),
          browser_hide: hideLabels("browser"),
          desktop_show: showLabels("desktop"),
          desktop_hide: hideLabels("desktop"),
          portal_show: showLabels("portal"),
          portal_hide: hideLabels("portal"),
          navigate: navigateLabels("OpenClaw"),
          template_review: showLabels("template review"),
          github_identity_settings: openLabels("GitHub identity settings"),
        },
        theme: {
          list: listLabels("themes"),
          get: readLabels("theme"),
          set: setLabels("theme"),
          import: importLabels("theme"),
        },
        dashboard: {
          read: readLabels("dashboard"),
          tab_create: createLabels("dashboard tab"),
          tab_update: updateLabels("dashboard tab"),
          tab_delete: deleteLabels("dashboard tab"),
          tabs_reorder: resultLabels("Reorder", "Reordering", "Reordered", "dashboard tabs"),
          widget_put: setLabels("dashboard widget"),
          widget_move: moveLabels("dashboard widget"),
          widget_resize: resizeLabels("dashboard widget"),
          widget_remove: removeLabels("dashboard widget"),
          focus_tab: focusLabels("dashboard tab"),
          set_presentation: setLabels("dashboard layout"),
          set_default_presentation: setLabels("default dashboard layout"),
        },
        terminal: {
          read: readLabels("terminal"),
          list: listLabels("terminals"),
          resize: resizeLabels("terminal"),
          close: closeLabels("terminal"),
          input: sendLabels("terminal input"),
        },
        portal: {
          open: openLabels("portal"),
          list: listLabels("portals"),
          close: closeLabels("portal"),
        },
        canvas: {
          present: showLabels("canvas"),
          hide: hideLabels("canvas"),
          navigate: navigateLabels("canvas"),
        },
        show_widget: {
          default: showLabels("widget"),
        },
        nodes: {
          status: checkLabels("nodes"),
          describe: operationLabels("Describe", "Describing", "Described", "node"),
          pending: listLabels("node requests"),
          approve: resultLabels("Approve", "Approving", "Approved", "node request"),
          reject: resultLabels("Reject", "Rejecting", "Rejected", "node request"),
          notify: sendLabels("node notification"),
          camera_snap: captureLabels("camera photo"),
          camera_list: listLabels("cameras"),
          camera_clip: recordLabels("camera clip"),
          camera_ptz: moveLabels("camera"),
          photos_latest: readLabels("latest photos"),
          screen_record: recordLabels("node screen"),
          screen_snapshot: captureLabels("node screen"),
          location_get: readLabels("node location"),
          notifications_list: listLabels("node notifications"),
          notifications_action: operationLabels("Act", "Acting", "Acted", "on node notification"),
          device_status: checkLabels("device status"),
          device_info: readLabels("device information"),
          device_permissions: readLabels("device permissions"),
          device_health: checkLabels("device health"),
          which: operationLabels("Locate", "Locating", "Located", "node executable"),
          invoke: operationLabels("Invoke", "Invoking", "Invoked", "node command"),
        },
        computer: {
          screenshot: captureLabels("screen"),
          left_click: { action: "Click", running: "Clicking", done: "Clicked" },
          right_click: { action: "Right-click", running: "Right-clicking", done: "Right-clicked" },
          middle_click: {
            action: "Middle-click",
            running: "Middle-clicking",
            done: "Middle-clicked",
          },
          double_click: {
            action: "Double-click",
            running: "Double-clicking",
            done: "Double-clicked",
          },
          triple_click: {
            action: "Triple-click",
            running: "Triple-clicking",
            done: "Triple-clicked",
          },
          mouse_move: moveLabels("pointer"),
          left_click_drag: { action: "Drag", running: "Dragging", done: "Dragged" },
          left_mouse_down: pressLabels("mouse button"),
          left_mouse_up: resultLabels("Release", "Releasing", "Released", "mouse button"),
          scroll: { action: "Scroll", running: "Scrolling", done: "Scrolled" },
          type: typeLabels("text"),
          key: pressLabels("key"),
          hold_key: operationLabels("Hold", "Holding", "Held", "key"),
          wait: { action: "Wait", running: "Waiting", done: "Waited" },
          list_apps: listLabels("apps"),
          list_windows: listLabels("windows"),
          get_accessibility_tree: readLabels("accessibility tree"),
          get_cursor_position: readLabels("pointer position"),
          get_window_state: readLabels("window"),
          launch_app: operationLabels("Launch", "Launching", "Launched", "app"),
          kill_app: stopLabels("app"),
          bring_to_front: focusLabels("window"),
          set_value: setLabels("field value"),
          zoom: { action: "Zoom", running: "Zooming", done: "Zoomed" },
          get_browser_state: readLabels("browser state"),
          browser_prepare: operationLabels("Prepare", "Preparing", "Prepared", "browser"),
          browser_navigate: navigateLabels("browser"),
          browser_click: clickLabels("browser element"),
          browser_type: typeLabels("in browser"),
          browser_dialog: operationLabels("Handle", "Handling", "Handled", "browser dialog"),
          browser_set_input_files: selectLabels("browser upload files"),
          browser_download: downloadLabels("browser file"),
          browser_pointer: moveLabels("browser pointer"),
          escalate_scope: requestLabels("broader computer access"),
          get_recording_state: checkLabels("screen recording"),
          start_recording: startLabels("screen recording"),
          stop_recording: stopLabels("screen recording"),
          replay_trajectory: operationLabels("Replay", "Replaying", "Replayed", "computer actions"),
          invoke_menu: selectLabels("menu item"),
          take_control: requestLabels("computer control"),
        },
        mobile_ui: {
          observe: readLabels("mobile screen"),
          act: operationLabels("Interact", "Interacting", "Interacted", "with mobile app"),
        },
        deep_research: {
          start: startLabels("research"),
          status: checkLabels("research"),
          result: readLabels("research result"),
          resume: resumeLabels("research"),
          cancel: cancelLabels("research"),
          capabilities: readLabels("research capabilities"),
        },
        firecrawl_search: {
          default: searchLabels("the web with Firecrawl"),
        },
        firecrawl_scrape: {
          default: readLabels("webpage with Firecrawl"),
        },
        tavily_search: {
          default: searchLabels("the web with Tavily"),
        },
        tavily_extract: {
          default: readLabels("webpage with Tavily"),
        },
        ls: {
          default: listLabels("files"),
        },
        process: {
          list: listLabels("processes"),
          poll: checkLabels("process"),
          log: readLabels("process log"),
          write: writeLabels("to process"),
          "send-keys": sendLabels("keys to process"),
          submit: resultLabels("Submit", "Submitting", "Submitted", "process input"),
          paste: operationLabels("Paste", "Pasting", "Pasted", "into process"),
          kill: requestLabels("process stop"),
          clear: removeLabels("finished process record"),
          remove: removeLabels("process record"),
        },
        code_execution: {
          default: runLabels("code"),
        },
        secrets: {
          request: requestLabels("secret"),
          list: listLabels("secret names"),
          delete: deleteLabels("secret"),
        },
        search: {
          default: searchLabels("files"),
        },
        find: {
          default: findLabels("files"),
        },
        grep: {
          default: searchLabels("file contents"),
        },
        glob: {
          default: findLabels("files"),
        },
        crabbox: {
          profiles: listLabels("Crabbox profiles"),
          create: {
            ...resultLabels("Create", "Creating", "Created", "Crabbox"),
            reused: "Reused Crabbox",
          },
          status: checkLabels("Crabbox"),
          exec: runLabels("command in Crabbox"),
          process_status: checkLabels("Crabbox process"),
          process_stop: stopLabels("Crabbox process"),
          stop: {
            ...resultLabels("Stop", "Stopping", "Stopped", "Crabbox"),
            nothingToStop: "No Crabbox to stop",
          },
        },
        diffs: {
          default: showLabels("file differences"),
        },
        file_fetch: {
          default: operationLabels("Fetch", "Fetching", "Fetched", "file"),
        },
        dir_list: {
          default: listLabels("directory"),
        },
        dir_fetch: {
          default: operationLabels("Fetch", "Fetching", "Fetched", "directory"),
        },
        file_write: {
          default: writeLabels("file"),
        },
        qa_restart_wait: {
          default: waitLabels("through restart"),
        },
        decision_evaluate: {
          default: operationLabels("Evaluate", "Evaluating", "Evaluated", "criteria"),
        },
        presence: {
          list: listLabels("presence"),
          person: readLabels("person presence"),
          device: readLabels("device presence"),
        },
        sessions: {
          patch: updateLabels("chat"),
          group_list: listLabels("chat groups"),
          group_set: setLabels("chat group"),
          group_rename: renameLabels("chat group"),
          group_delete: deleteLabels("chat group"),
        },
        sessions_create: {
          default: createLabels("chat"),
        },
        conversations_list: {
          default: listLabels("conversations"),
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
          default: checkLabels("GitHub identity"),
        },
        github_publish: {
          publish: resultLabels("Publish", "Publishing", "Published", "GitHub changes"),
          readiness: checkLabels("publication readiness"),
          inspect_pr: inspectLabels("pull request"),
          create_issue: createLabels("GitHub issue"),
          prepare_pr: operationLabels("Prepare", "Preparing", "Prepared", "pull request"),
          refresh_base: operationLabels("Refresh", "Refreshing", "Refreshed", "pull request base"),
          edit: editLabels("pull request"),
          ready: markLabels("pull request ready"),
          request_review: requestLabels("review"),
          upload_evidence: uploadLabels("review evidence"),
        },
        session_project: {
          list: listLabels("projects"),
          move: {
            ...moveLabels("chat to project"),
            requested: "Requested project move",
          },
        },
        subagents: {
          wait: waitLabels("for subagents"),
        },
        session_status: {
          default: checkLabels("chat status"),
        },
        suggest_task: {
          default: operationLabels("Suggest", "Suggesting", "Suggested", "task"),
        },
        dismiss_task: {
          default: resultLabels("Dismiss", "Dismissing", "Dismissed", "task"),
        },
        agents_list: {
          default: listLabels("agents"),
        },
        create_goal: {
          default: createLabels("goal"),
        },
        update_goal: {
          default: updateLabels("goal"),
          status_complete: markLabels("goal complete"),
          status_paused: resultLabels("Pause", "Pausing", "Paused", "goal"),
          status_blocked: markLabels("goal blocked"),
        },
        skill_workshop: {
          list: listLabels("workspace skills"),
          view: readLabels("workspace skill"),
          create: createLabels("workspace skill"),
          patch: resultLabels("Patch", "Patching", "Patched", "workspace skill"),
          write_file: writeLabels("skill file"),
          remove_file: removeLabels("skill file"),
          archive: archiveLabels("skill"),
          restore: restoreLabels("skill"),
          draft: resultLabels("Draft", "Drafting", "Drafted", "skill changes"),
          discard: resultLabels("Discard", "Discarding", "Discarded", "skill draft"),
        },
        skill_library: {
          list: listLabels("library skills"),
          read: readLabels("library skill"),
          create: createLabels("library skill"),
          update: updateLabels("library skill"),
          share: resultLabels("Share", "Sharing", "Shared", "skill"),
          unshare: stopLabels("sharing skill"),
          transfer: resultLabels("Transfer", "Transferring", "Transferred", "skill"),
          activate: resultLabels("Activate", "Activating", "Activated", "skill"),
          remove: removeLabels("library skill"),
          rollback: restoreLabels("skill version"),
        },
        tool_describe: {
          default: readLabels("tool instructions"),
        },
        codex_threads: {
          default: operationLabels("Manage", "Managing", "Managed", "Codex chats"),
          list: listLabels("Codex chats"),
          read: readLabels("Codex chat"),
          fork: resultLabels("Fork", "Forking", "Forked", "Codex chat"),
          rename: renameLabels("Codex chat"),
          archive: archiveLabels("Codex chat"),
          unarchive: restoreLabels("Codex chat"),
        },
        codex_plugins: {
          default: listLabels("Codex plugins"),
        },
        codex_endpoint_probe: {
          default: checkLabels("Codex connection"),
        },
        codex_sessions_list: {
          default: listLabels("Codex chats"),
        },
        codex_session_read: {
          default: readLabels("Codex chat"),
        },
        codex_session_send: {
          default: sendLabels("to Codex chat"),
        },
        codex_session_interrupt: {
          default: resultLabels("Interrupt", "Interrupting", "Interrupted", "Codex chat"),
        },
      },
    },
  },
} satisfies TranslationMap;

export const registerChatToolOperationsEnglish = Object.assign(
  () => Object.assign(en.chat.toolCards, enChatToolOperations.chat.toolCards),
  { catalog: enChatToolOperations },
);
