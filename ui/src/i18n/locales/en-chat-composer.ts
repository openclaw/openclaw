import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    view: {
      workingDetails: "Agent is working. View details",
    },
    composer: {
      textOnlySuggestions: "Suggestions are text only.",
      composerInput: "Chat composer",
      workspaceRemoved: "This conversation’s workspace was removed.",
      workspaceRestoring: "Restoring workspace…",
      workspaceUnavailableDetail:
        "OpenClaw can’t restore this conversation’s workspace automatically. Ask an administrator to recover the original workspace, or start a new conversation.",
      predictionHint: "Tab to complete",
      predictionAvailable:
        "Suggested message: {text}. Press Tab to use it, or Escape to dismiss. It won’t be sent automatically.",
      proposal: {
        use: "Use",
        dismiss: "Dismiss",
        dismissKey: "Esc",
        useKey: "Tab",
        undo: "Undo",
        notSent: "not sent",
        replacesDraft: "replaces your draft · not sent",
        accepted: "Draft replaced",
        available:
          "{title}. Press Tab to use it, or Escape to dismiss. It won’t be sent automatically.",
        unavailable:
          "This composer can’t show suggested drafts. Switch back to the built-in composer and try again.",
      },
      task: {
        cancel: "Cancel",
        starting: "Starting",
        failedTitle: "Couldn’t finish",
        draftUnchanged: "your draft is unchanged",
        retry: "Try again",
        working: "{title}. Your draft won’t change until you choose.",
        failed: "{title} couldn’t finish. Your draft is unchanged.",
      },
      emojiSuggestions: "Emoji suggestions",
      placeholder: "Message {name}",
      emptyHint: "Type a message first.",
      responding: "{name} is responding",
      sendingMessage: "Sending message",
      working: "{name} is working",
      runDone: "Done",
      runInterrupted: "Interrupted",
      localCancellationCaveat: "Cancellation requested; the local model may still be finishing.",
      modelFallbackEvent: "Model fallback: {from} → {to}",
      modelRestoredEvent: "Returned to selected model: {from} → {to}",
      fallbackCleared: "Fallback cleared: {model}",
      fallbackSelected: "Selected: {model}",
      fallbackCurrent: "Active: {model}",
      fallbackPrevious: "Previous fallback: {model}",
      fallbackSpeed: "Speed: {speed}",
      fallbackReason: "Reason: {reason}",
      fallbackAttempts: "Attempts: {attempts}",
      cancelReply: "Cancel reply",
      attachmentPreview: "Attachment preview",
      browserAnnotation: "Browser annotation",
      browserAnnotationPreview: "Browser annotation preview",
      browserAnnotationRegion: "{count} marked region",
      browserAnnotationRegions: "{count} marked regions",
      browserAnnotationRemoved: "Browser annotation removed.",
      browserAnnotationUndoUnavailable:
        "Couldn’t restore the annotation. It would put this message over the browser annotation limit.",
      preparingAttachments: "Preparing attachments…",
      preparingAttachmentCount: "Preparing {count} attachment",
      preparingAttachmentsCount: "Preparing {count} attachments",
      removeAttachment: "Remove attachment",
      removeNamedAttachment: "Remove {name}",
      removeBrowserAnnotation: "Remove browser annotation: {name}",
      addAttachment: "Add attachment",
      attach: "Add attachment…",
      attachPhoto: "Photo",
      attachMedia: "Media",
      attachFileOption: "File",
      menu: {
        toolAccess: {
          loadFailed: "Couldn’t load tools. Try again.",
        },
        offlineBlocked: "Reconnect to change tools for this session.",
        adminBlocked: "You need admin access to manage MCP servers.",
        savingBlocked: "OpenClaw is still saving a tool change. Wait for it to finish.",
      },
      contextUsage: {
        title: "Context usage details",
        percentUsed: "Context: {pct}% used",
        summary: "Session context usage: {used} of {limit} ({pct}%)",
        compact: "Compact",
      },
      cameraAccessFailed:
        "Couldn’t access the camera. Check this browser’s camera permission and try again.",
      cameraBusy:
        "This browser can’t use the camera right now. If another app is using it, close that app and try again.",
      cameraFallback: "Camera {number}",
      cameraInput: "Camera",
      cameraInsecureContext:
        "Camera access needs HTTPS or localhost. Open this dashboard over HTTPS, or at localhost on the computer running OpenClaw.",
      cameraListUnsupported: "This browser cannot list cameras.",
      cameraNoneFound: "No camera was found.",
      cameraPageInactive: "The browser couldn’t use the camera from this page. Try again.",
      cameraPermissionBlocked:
        "Camera access is blocked. Allow camera access in browser site settings.",
      cameraPreview: "Camera preview",
      dismissVoiceInputError: "Dismiss voice input error",
      microphoneAccessFailed:
        "Couldn’t access microphones. Check this browser’s microphone permission and try again.",
      microphoneAccessPending:
        "Waiting for microphone access. Bring this tab to the foreground and allow access if prompted.",
      microphoneBusy:
        "This browser can’t use the microphone right now. If another app is using it, close that app and try again.",
      microphoneStopped: "Microphone input stopped. Choose an available input and start again.",
      microphoneFallback: "Microphone {number}",
      recordAudio: "Record audio",
      sideChatQuotedSkill:
        "Not sent. The quote could activate a skill. Cancel the reply and send your question again.",
      recordingMainChatOnly:
        "Side chat cannot send recordings. Remove the command to send this recording in the main chat.",
      recordingAudio: "Recording…",
      stopRecording: "Stop recording",
      recordingLimit: "Recording stopped at the attachment size limit.",
      microphoneInput: "Microphone input",
      microphoneOptions: "Microphone options",
      microphoneAppliesNextSession: "Changes apply when you start your next Talk session.",
      microphoneInsecureContext:
        "Microphone access needs HTTPS or localhost. Open this dashboard over HTTPS, or at localhost on the computer running OpenClaw.",
      microphoneListUnsupported: "This browser can’t list microphones.",
      noCameras: "No additional cameras found",
      noMicrophones: "No additional microphones found",
      microphoneNoneFound: "No microphone found. Plug one in and it appears here.",
      microphonePageInactive: "The browser couldn’t use the microphone from this page. Try again.",
      microphonePermissionBlocked:
        "Microphone access is blocked. If this site is blocked in your browser settings, allow microphone access and try again.",
      realtimeTalkCapability: "Tap to talk",
      dictationCapability: "Dictation",
      realtimeTalkProviderUnavailable: "No realtime voice provider is configured.",
      splitTalkProvidersUnavailable: "Talk needs a transcription provider and a speech provider.",
      splitTalkSpeechUnavailable: "No speech provider is configured.",
      dictationProviderUnavailableShort: "No transcription provider is configured.",
      dictationDeferred: "Dictation isn’t available in external sessions.",
      talkCapabilityChecking: "Checking provider availability…",
      talkCapabilityUnknown: "Couldn’t check provider availability. Try again.",
      configureCapability: "Configure",
      dictationDisconnected: "Dictation stopped because the Gateway disconnected.",
      dictationRecovered: "Partial dictation recovered",
      dictationInsertRecovered: "Insert",
      dictationInterruptedRecovery: "Text kept in your draft.",
      dictationStartRecovery: "Check microphone access and transcription settings, then try again.",
      dictationFinalizing: "Transcribing…",
      dictationListening: "Listening…",
      dictationStarting: "Starting microphone…",
      dictationStopAndKeep: "Stop and keep text",
      realtimeTalkRequiresMicrophone: "Realtime voice input requires browser microphone access.",
      selectedMicrophoneUnavailable:
        "The selected microphone is unavailable. Choose another input or System default.",
      selectedCameraUnavailable:
        "The selected camera is unavailable. Choose another camera or System default.",
      stillListening: "Still listening",
      stopVoiceInput: "Stop voice input",
      systemDefaultMicrophone: "System default",
      useSystemDefaultMicrophoneForCall: "Use System default for this call",
      systemDefaultCamera: "System default",
      switchCamera: "Switch camera",
      turnCameraOff: "Turn camera off",
      turnCameraOn: "Turn camera on",
      voiceTranscript: "Voice transcript",
    },
    queue: {
      storageFailed: "Couldn’t save this message. Free browser storage or reconnect to send it.",
      cleanupFailed:
        "The Gateway accepted this message, but browser cleanup could not be confirmed. Reload, then review your saved messages.",
      verificationFailed:
        "Couldn’t check saved messages in this browser. Reload and review them before sending again.",
      removeFailed:
        "Couldn’t confirm that your browser removed this message. If Remove is still available, try it again.",
      discardFailed:
        "Couldn’t confirm that your browser discarded this message. If Discard is still available, try it again.",
      draftStorageFailed:
        "Couldn’t save the previous draft. Keep this tab open or copy it before reloading.",
      reviewEdit: "Review edit",
      reloadBlocked: "Save or cancel your queued message edit before reloading.",
      memoryOnlyReloadBlocked:
        "This pending message is only saved in this tab. Keep it open until the message is sent, or copy it before discarding and reloading.",
      memoryOnlyReview: "Review pending input",
      memoryOnlyTitle: "Unsent pending message",
      memoryOnlyDescription:
        "This pending message stays only in this tab. Copy its text or download its attachments before discarding the local copy to refresh. Discarding does not cancel a message already received by the Gateway.",
      memoryOnlyText: "Message text",
      memoryOnlyDiscard: "Discard local copy and refresh",
      memoryOnlyChanged:
        "This message changed or is being edited. It hasn’t been discarded. Review it again before refreshing.",
      memoryOnlyUnavailable:
        "Couldn’t open the pending input. It’s saved in this tab. Try Review pending input again.",
      connectionPending: "Finishing connection recovery. Try sending again when it is ready.",
      destinationMismatch:
        "The saved destination doesn’t match this queued message. Nothing was sent. Review or discard it.",
      recordingDestinationUnknown:
        "Chat couldn’t verify this recording’s destination. Choose Play to listen or Retry to send it here.",
      savedRecording: "Saved on this device",
      sendRecording: "Send",
      recordingStorageFull: "This recording is only in this tab. Download it before leaving.",
      editSourceChanged:
        "The queued message changed. Your edit is still here. Copy it, cancel editing, then review the queue and try again.",
      editStorageFailed:
        "Couldn’t save your edit. Keep this tab open. Copy your edit, free browser storage, then try again.",
      full: "The message queue is full. Remove a queued message to make room.",
      initialTurnPending: "Follow-ups are on hold. Check the first message.",
      notSent: "Not sent",
      retry: "Retry",
      retryQueuedMessage: "Retry queued message",
      discard: "Discard",
      discardPendingMessage:
        "Discard this local copy. This does not cancel a message already received by the Gateway.",
      steer: "Steer",
      steerQueuedMessage: "Steer queued message",
      resume: "Resume",
      resumePaused: "Resume paused",
      clearPaused: "Clear paused",
      clearPausedQueue: "Clear paused messages",
      removeQueuedMessage: "Remove queued message",
      reorderQueuedMessage: "Reorder queued message with the arrow keys",
      reorderUnavailable: "This message holds its place and cannot be reordered",
      editQueuedMessage: "Edit queued message",
      moreActions: "More queued message actions",
      cancelEdit: "Cancel editing and keep the queued message",
      states: {
        followup: "Queued",
        waitingForAutomation: "Waiting for automation to finish",
        waitingForBackground: "Waiting for background work to finish",
        blockedByReview:
          "Queue paused. Review or discard the earlier held message in the conversation.",
        pausedByStop: "Queue paused",
        somePausedByStop: "{count} paused",
        paused: "Paused",
        pausedByStopReason: "You requested a stop",
        runningCommand: "Running command",
        waitingToSend: "Waiting to send",
        waitingForReconnect: "Waiting for reconnect",
        needsReview: "Needs review",
      },
      imageCount: "Image ({count})",
      annotationCount: "{count} annotation",
      annotationsCount: "{count} annotations",
    },
    mentions: {
      menu: "Mention a person",
      empty: "No people found",
      truncated: "Keep typing to find more people.",
      online: "Online",
      invitePending: "Invited · pending",
      inviteNew: "Invite someone new…",
      unavailable: "Couldn’t load people. Try again.",
      accessDenied:
        "You don’t have access to search for people here. Sign in or ask an admin for help.",
      profileUnavailable:
        "OpenClaw couldn’t verify your profile. Reconnect or ask an admin for help.",
      rejected: "People search rejected. Remove the @.",
      limit: "You can mention up to 10 people per message.",
      selectedLabel: "Notify or invite",
      invite:
        "Mentioned people are notified when you send. If you created this session or are an admin, mentioning someone outside it invites them.",
      remove: "Remove mention",
      restoreFailed:
        "Mention selection could not be restored. Edit this message and select its recipients again.",
      unsupported:
        "Human mentions are not available in this mode. Remove the selected mentions or send from a normal session.",
    },
    permissions: {},
    voice: {
      remoteEnded: "The remote Talk session ended.",
      asking: "Asking the agent…",
      replyFailed: "The voice reply was interrupted. Start Talk again to retry.",
      replyTimedOut: "Talk stopped waiting for the reply. Check Chat for a response.",
      preparing: "Preparing voice session…",
      connecting: "Connecting voice input…",
      listening: "Listening…",
      selectionFailed: "Couldn’t change the voice. Restart the call.",
      selectionTimedOut: "Voice change timed out. Restart the call.",
      selectionConfirmationFailed: "OpenClaw couldn’t confirm the voice change. Restart the call.",
    },
    sendErrors: {
      disconnected: "Reconnect to continue.",
      newSessionBusy:
        "Wait for the current reply and queued messages before starting a new session.",
      newSessionLoading: "Sessions are still loading. Try again in a moment.",
      newSessionFailed: "Couldn’t create a new session. Try again.",
      sendFailed: "Couldn’t send your message. Try again.",
      messageNotAccepted: "Your message wasn’t accepted before the reply ended. Try again.",
      detachedMessageNotAccepted:
        "The current reply ended before your message was accepted. Try again.",
      outboxPayloadCapacity:
        "Browser attachment storage is full. Try a smaller batch or send/discard queued messages to free space. No new message was sent; your input is retained.",
      outboxPayloadUnavailable:
        "Browser attachment storage is unavailable. Allow browser storage and close older OpenClaw tabs before reconnecting and retrying. No new message was sent.",
      outboxPayloadMissing:
        "Queued attachments are missing or unreadable. This may be a stale copy from another tab. Check the conversation, then discard this row and attach the files again if needed. No new message was sent.",
      activeLeafChanged: "The conversation changed. Check the current branch and try again.",
    },
    outboxRecoveryStorageFailed:
      "Couldn’t access your saved messages. Reload to try again. Do not clear browser site data if you want to keep them.",
    outboxRecoveryFull: "Some messages are still saved but aren’t shown.",
    outboxRecoveryAttachmentMissing:
      "An attachment could not be loaded. Review the message and reattach the file before sending.",
    attachments: {
      allowImage: "Allow image",
      attachedFile: "Attached file",
      audio: "Audio",
      download: "Download",
      expand: "Open {filename} in the side panel",
      open: "Open",
      chooseLinkedFile: "Browse Files to choose “{path}”. This attachment stays open.",
      previewUnavailable: "Preview unavailable",
      textPreviewUnavailable:
        "Could not preview this file. Text previews require UTF-8 files up to 256 KiB. Download it to read the full file.",
      htmlPreviewUnavailable:
        "Could not preview this HTML file. HTML previews require UTF-8 files up to 2 MiB. Download it to read the full file.",
      emptyFile: "OpenClaw can’t attach empty files.",
      readFailed: "Couldn’t attach this file. Try adding it again.",
      imagesOnly: "Side chat accepts image attachments only.",
      tooLarge:
        "The attachments exceed the size limit ({names}{more}). Use smaller files or send fewer at once if each fits on its own.",
      tooLargeToast: "Over the size limit. Try a smaller file.",
      openOriginal: "Open original",
      compressionRequired: "Video is too large to send. Compress a copy or remove it.",
      compressingVideo: "Compressing video…",
      compressToFit: "Compress to fit",
      retryCompression: "Retry compression",
      retryCompressionForAttachment: "{action} for attachment {position} of {count}: {name}",
      compressionHint: "Compress a smaller copy on this device. The original is unchanged.",
      compressing: "Compressing · {progress}%",
      compressionUnsupported:
        "This browser can’t compress this video. Attach a smaller video instead.",
      compressionTooLarge: "Video is still too large. Try a smaller file.",
      compressionFailed: "Couldn’t compress this video. Try again.",
      showInTextField: "Show in text field",
      pastedText: "Pasted text",
      outsideAllowedFolders: "Outside allowed folders",
      unavailable: "Unavailable",
      retryFor: "{action} {name}",
      failureDeliveryFailed: "OpenClaw couldn’t deliver this file. Ask the agent to send it again.",
      failureFileTooLarge: "This file is too large to attach.",
      findInFiles: "Find in Files",
      findInFilesFor: "Find {name} in Files",
      showInChatFor: "Show {name} in chat",
      failureInvalidReference:
        "OpenClaw couldn’t attach the file from that location. Ask the agent to attach it from an allowed folder or use an existing public HTTPS link that doesn’t require sign-in.",
      failureFileNotFound: "File not found. Check the path and try again.",
      failureUnsupportedFormat:
        "OpenClaw can’t attach this file type. If the file is saved in this session, download it from Files, or ask the agent for a ZIP containing the original file.",
      history: "History",
      image: "Image",
      notSent: "Not sent",
      omittedFromHistory: "Omitted from history",
      omittedFromHistoryWithSize: "Omitted from history · {size}",
      video: "Video",
    },
    privateDraftReload: {
      blocked:
        "This page can’t refresh while you have an unsent Incognito draft. Review the draft first.",
      review: "Review private draft",
      title: "Unsent Incognito draft",
      description:
        "This draft stays only in this tab. Copy its text or download its attachments before discarding it to refresh. Keeping this tab open leaves the draft unchanged.",
      text: "Draft text",
      copy: "Copy text",
      goal: "This draft includes an unsent goal change.",
      reading:
        "Some attachments are still being read. Keep this tab open, then review the draft again when they finish.",
      changed:
        "The draft changed while you were reviewing it. It has not been discarded; review the current draft before refreshing.",
      copyFailed: "Couldn’t copy the text. Select it in the text field and copy it manually.",
      attachmentUnavailable:
        "This attachment is no longer available to download. Keep the draft open and recover the original file before discarding it.",
      download: "Download {name}",
      discard: "Discard this draft and refresh",
      keep: "Keep in this tab",
      unavailable:
        "The private draft could not be opened. It remains in this tab; try Review private draft again.",
    },
    progressLabels: {
      shelling: "Shelling",
      scuttling: "Scuttling",
      clawing: "Clawing",
      pinching: "Pinching",
      molting: "Molting",
      bubbling: "Bubbling",
      tiding: "Tiding",
      reefing: "Reefing",
      cracking: "Cracking",
      sifting: "Sifting",
      brining: "Brining",
      nautiling: "Nautiling",
      krilling: "Krilling",
      barnacling: "Barnacling",
      lobstering: "Lobstering",
      tidepooling: "Tidepooling",
      pearling: "Pearling",
      snapping: "Snapping",
      surfacing: "Surfacing",
    },
  },
} satisfies TranslationMap;

export const registerChatComposerEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
