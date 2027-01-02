import BackgroundTasks
import Foundation
import OpenClawChatUI
import OpenClawKit
import os
import SwiftUI
import TipKit
import UIKit
@preconcurrency import UserNotifications

/// Keep native menu actions neutral without changing link or button tints elsewhere.
private struct PrimaryInkMenuStyle: MenuStyle {
    func makeBody(configuration: Configuration) -> some View {
        Menu(configuration).tint(.primary)
    }
}

enum WatchPromptAction: Sendable {
    case delivery(OpenClawWatchChatDeliveryCommand)
    case upgradeRequired
}

/// BackgroundTasks expires on a background queue; settle there before a delayed
/// main-actor waiter can report success or complete the same delivery twice.
final class BackgroundWakeRefreshAttempt: @unchecked Sendable {
    private let lock = NSLock()
    private var wakeTask: Task<Bool, Never>?
    private var completion: ((Bool) -> Void)?

    init(wakeTask: Task<Bool, Never>, completion: @escaping (Bool) -> Void) {
        self.wakeTask = wakeTask
        self.completion = completion
    }

    func complete(success: Bool) {
        self.lock.lock()
        guard let completion = self.completion else {
            self.lock.unlock()
            return
        }
        self.completion = nil
        let wakeTask = self.wakeTask
        self.wakeTask = nil
        self.lock.unlock()

        if !success {
            wakeTask?.cancel()
        }
        completion(success)
    }

    func expire() {
        self.complete(success: false)
    }
}

@MainActor
enum OpenClawAppModelRegistry {
    static var appModel: NodeAppModel? {
        didSet {
            guard let appModel, self.pendingLiveVoiceStart else { return }
            self.pendingLiveVoiceStart = false
            appModel.requestLiveVoiceStart()
        }
    }

    /// App Intents can arrive before SwiftUI installs the single application model.
    private static var pendingLiveVoiceStart = false

    static func requestLiveVoiceStart() {
        guard let appModel else {
            self.pendingLiveVoiceStart = true
            return
        }
        appModel.requestLiveVoiceStart()
    }
}

@MainActor
final class OpenClawAppDelegate: NSObject, UIApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate {
    private let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "Push")
    private let backgroundWakeLogger = Logger(subsystem: "ai.openclawfoundation.app", category: "BackgroundWake")
    private static var wakeRefreshTaskIdentifier: String {
        "\(appBundleIdentifier).bgrefresh"
    }

    private static var appBundleIdentifier: String {
        guard let bundleId = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
              !bundleId.isEmpty
        else {
            return "ai.openclawfoundation.app"
        }

        return bundleId
    }

    private var retryGatewayBootstrapOnUnlock = !UIApplication.shared.isProtectedDataAvailable
    private var backgroundWakeAttempt: BackgroundWakeRefreshAttempt?
    private var shareAuthUpdateLink: UIUpdateLink?
    private var didScheduleShareAuthCleanup = false
    var needsDeferredUIKitAppearance = false
    private var pendingAPNsDeviceToken: Data?
    private var pendingCompletion: AgentFinishedNotification?
    private var pendingExecApprovalPrompts: [ApprovalNotificationPrompt] = []
    private var pendingExecApprovalRequestedPushes: [ApprovalNotificationPrompt] = []
    private var pendingExecApprovalResolvedPushes: [ApprovalNotificationPrompt] = []

    weak var appModel: NodeAppModel? {
        didSet {
            guard let model = resolvedAppModel() else { return }
            if let completion = self.pendingCompletion {
                self.pendingCompletion = nil
                model.handleAgentFinishedTap(completion)
            }
            if let token = pendingAPNsDeviceToken {
                self.pendingAPNsDeviceToken = nil
                Task { @MainActor in
                    model.updateAPNsDeviceToken(token)
                }
            }
            self.deliverPending(&self.pendingExecApprovalPrompts) { prompt in
                await model.presentExecApprovalNotificationPrompt(prompt)
            }
            self.deliverPending(&self.pendingExecApprovalRequestedPushes) { push in
                _ = await model.handleExecApprovalRequestedRemotePush(push)
            }
            self.deliverPending(&self.pendingExecApprovalResolvedPushes) { push in
                await model.handleExecApprovalResolvedRemotePush(push)
            }
        }
    }

    private func deliverPending<Value>(
        _ pending: inout [Value],
        perform: @escaping @MainActor (Value) async -> Void)
    {
        guard !pending.isEmpty else { return }
        let values = pending
        pending.removeAll()
        Task { @MainActor in
            for value in values {
                await perform(value)
            }
        }
    }

    private func resolvedAppModel() -> NodeAppModel? {
        self.appModel ?? OpenClawAppModelRegistry.appModel
    }

    #if DEBUG
    func _test_wakeRefreshTaskIdentifier() -> String {
        Self.wakeRefreshTaskIdentifier
    }
    #endif

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool
    {
        GatewayDiagnostics.log("app delegate: didFinishLaunching")
        if self.appModel == nil {
            self.appModel = OpenClawAppModelRegistry.appModel
        }
        self.registerBackgroundWakeRefreshTask()
        let notificationCenter = UNUserNotificationCenter.current()
        notificationCenter.delegate = self
        ApprovalNotificationBridge.registerCategories(center: notificationCenter)
        Task { @MainActor in
            await self.registerForRemoteNotificationsIfEnrollmentReady(application)
        }
        return true
    }

    func applicationProtectedDataDidBecomeAvailable(_: UIApplication) {
        guard self.retryGatewayBootstrapOnUnlock else { return }
        self.retryGatewayBootstrapOnUnlock = false
        GatewaySettingsStore.bootstrapPersistence()
    }

    private func registerForRemoteNotificationsIfEnrollmentReady(_ application: UIApplication) async {
        guard NotificationServingPreference.isEnabled() else { return }
        guard !PushBuildConfig.current.usesOpenClawHostedRelay
            || PushEnrollmentConsent.disclosureAccepted
        else { return }
        guard await Self.isNotificationAuthorizationAllowed() else { return }
        application.registerForRemoteNotifications()
    }

    private static func isNotificationAuthorizationAllowed() async -> Bool {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return SettingsNotificationStatus(settings.authorizationStatus).allowsNotifications
    }

    func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        if let appModel = resolvedAppModel() {
            Task { @MainActor in
                appModel.updateAPNsDeviceToken(deviceToken)
            }
            return
        }

        self.pendingAPNsDeviceToken = deviceToken
    }

    func application(_: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        self.logger.error("APNs registration failed: \(error.localizedDescription, privacy: .public)")
    }

    func application(
        _: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void)
    {
        Task { @MainActor in
            if let push = ApprovalNotificationBridge.parseResolvedPush(userInfo: userInfo) {
                if let appModel = self.resolvedAppModel() {
                    await appModel.handleExecApprovalResolvedRemotePush(push)
                } else {
                    self.pendingExecApprovalResolvedPushes.append(push)
                }
                completionHandler(.newData)
                return
            }
            guard let appModel = self.resolvedAppModel() else {
                if let push = ApprovalNotificationBridge.parseRequestedPush(userInfo: userInfo) {
                    self.pendingExecApprovalRequestedPushes.append(push)
                }
                self.logger.info("APNs wake skipped: appModel unavailable")
                self.scheduleBackgroundWakeRefresh(afterSeconds: 90, reason: "silent_push_no_model")
                completionHandler(.noData)
                return
            }
            let result = await appModel.handleSilentPushWake(userInfo)
            if !result.handled {
                self.scheduleBackgroundWakeRefresh(afterSeconds: 90, reason: "silent_push_not_applied")
            }
            completionHandler(result == .newData ? .newData : .noData)
        }
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        if phase == .background {
            self.shareAuthUpdateLink?.isEnabled = false
            self.shareAuthUpdateLink = nil
            self.scheduleBackgroundWakeRefresh(afterSeconds: 120, reason: "scene_background")
        } else if phase == .active {
            self.scheduleShareAuthCleanupAfterFrame()
        }
    }

    private func scheduleShareAuthCleanupAfterFrame() {
        guard !self.didScheduleShareAuthCleanup, self.shareAuthUpdateLink == nil,
              let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                  .first(where: { $0.activationState == .foregroundActive })
        else { return }
        let link = UIUpdateLink(windowScene: scene)
        self.shareAuthUpdateLink = link
        link.addAction(to: .afterCATransactionCommit) { [weak self] link, _ in
            link.isEnabled = false
            guard let self, self.shareAuthUpdateLink === link else { return }
            self.shareAuthUpdateLink = nil
            self.didScheduleShareAuthCleanup = true
            if self.needsDeferredUIKitAppearance {
                self.needsDeferredUIKitAppearance = false
                let windows = UIApplication.shared.connectedScenes
                    .compactMap { $0 as? UIWindowScene }
                    .flatMap(\.windows)
                OpenClawType.refreshUIKitAppearance(in: windows)
            }
            Task(priority: .utility) { await GatewayConnectionController.discardLegacyShareDeviceAuth() }
        }
        link.requiresContinuousUpdates = true
        link.isEnabled = true
    }

    private func registerBackgroundWakeRefreshTask() {
        // The launch handler inherits this delegate's main-actor isolation, so it must run on
        // the main queue; a nil queue would invoke it on the scheduler's background queue.
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: Self.wakeRefreshTaskIdentifier,
            using: .main)
        { [weak self] task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self?.handleBackgroundWakeRefresh(task: refreshTask)
        }
    }

    private func scheduleBackgroundWakeRefresh(afterSeconds delay: TimeInterval, reason: String) {
        let request = BGAppRefreshTaskRequest(identifier: Self.wakeRefreshTaskIdentifier)
        request.earliestBeginDate = Date().addingTimeInterval(max(60, delay))
        do {
            try BGTaskScheduler.shared.submit(request)
            let scheduledLogMessage =
                "Scheduled background wake refresh reason=\(reason) "
                    + "delaySeconds=\(max(60, delay))"
            self.backgroundWakeLogger.info(
                "\(scheduledLogMessage, privacy: .public)")
        } catch {
            let failedLogMessage =
                "Failed scheduling background wake refresh reason=\(reason) "
                    + "error=\(error.localizedDescription)"
            self.backgroundWakeLogger.error(
                "\(failedLogMessage, privacy: .public)")
        }
    }

    private func handleBackgroundWakeRefresh(task: BGAppRefreshTask) {
        let attempt = self.handleBackgroundWakeRefresh(
            reschedule: { self.scheduleBackgroundWakeRefresh(afterSeconds: 15 * 60, reason: "reschedule") },
            completion: { task.setTaskCompleted(success: $0) })
        task.expirationHandler = { attempt.expire() }
    }

    @discardableResult
    func handleBackgroundWakeRefresh(
        reschedule: () -> Void,
        completion: @escaping (Bool) -> Void) -> BackgroundWakeRefreshAttempt
    {
        if self.resolvedAppModel()?.shouldRescheduleBackgroundWakeRefresh != false {
            reschedule()
        }
        self.backgroundWakeAttempt?.expire()

        let wakeTask = Task { @MainActor [weak self] in
            guard let self, let appModel = self.resolvedAppModel() else { return false }
            return await appModel.handleBackgroundRefreshWake(trigger: "bg_app_refresh")
        }
        let attempt = BackgroundWakeRefreshAttempt(wakeTask: wakeTask, completion: completion)
        self.backgroundWakeAttempt = attempt
        Task {
            let applied = await wakeTask.value
            attempt.complete(success: applied)
            self.backgroundWakeLogger.info(
                "Background wake refresh finished applied=\(applied, privacy: .public)")
        }
        return attempt
    }

    private static func isWatchPromptNotification(_ userInfo: [AnyHashable: Any]) -> Bool {
        (userInfo[WatchPromptNotificationBridge.typeKey] as? String) == WatchPromptNotificationBridge.typeValue
    }

    static func parseWatchPromptAction(
        actionIdentifier: String,
        userInfo: [AnyHashable: Any]) -> WatchPromptAction?
    {
        guard self.isWatchPromptNotification(userInfo) else { return nil }
        let actionIDKey: String
        let actionLabelKey: String
        switch actionIdentifier {
        case WatchPromptNotificationBridge.actionPrimaryIdentifier:
            actionIDKey = WatchPromptNotificationBridge.actionPrimaryIDKey
            actionLabelKey = WatchPromptNotificationBridge.actionPrimaryLabelKey
        case WatchPromptNotificationBridge.actionSecondaryIdentifier:
            actionIDKey = WatchPromptNotificationBridge.actionSecondaryIDKey
            actionLabelKey = WatchPromptNotificationBridge.actionSecondaryLabelKey
        default:
            guard actionIdentifier.hasPrefix(WatchPromptNotificationBridge.actionIdentifierPrefix),
                  let index = Int(actionIdentifier
                      .dropFirst(WatchPromptNotificationBridge.actionIdentifierPrefix.count)),
                  index >= 0
            else { return nil }
            actionIDKey = WatchPromptNotificationBridge.actionIDKey(index: index)
            actionLabelKey = WatchPromptNotificationBridge.actionLabelKey(index: index)
        }
        guard let actionID = (userInfo[actionIDKey] as? String)?.trimmedNonEmpty else { return nil }
        guard let payload = userInfo[WatchPromptNotificationBridge.chatDeliveryContextKey] as? [String: Any],
              let context = try? OpenClawWatchChatDeliveryCodec.decodeContext(payload),
              let promptID = userInfo[WatchPromptNotificationBridge.promptIDKey] as? String,
              !promptID.isEmpty,
              let gatewayID = userInfo[WatchPromptNotificationBridge.gatewayStableIDKey] as? String,
              gatewayID.utf8.elementsEqual(context.gatewayStableID.utf8),
              let sessionKey = userInfo[WatchPromptNotificationBridge.sessionKeyKey] as? String,
              sessionKey.utf8.elementsEqual(context.sessionKey.utf8)
        else { return .upgradeRequired }
        return .delivery(OpenClawWatchChatDeliveryCommand(
            context: context,
            commandId: UUID().uuidString,
            submittedAtMs: WatchMessagingPayloadCodec.nowMs(),
            body: .quickReply(
                promptId: promptID,
                actionId: actionID,
                actionLabel: userInfo[actionLabelKey] as? String,
                note: "source=ios.notification")))
    }

    func routeWatchPromptAction(
        _ action: WatchPromptAction,
        notificationCenter: NotificationCentering = LiveNotificationCenter()) async
    {
        let appModel = self.resolvedAppModel()
        if case .upgradeRequired = action {
            appModel?.rejectLegacyWatchChat()
            await WatchPromptNotificationBridge.publishAdmissionFailure(
                upgradeRequired: true, notificationCenter: notificationCenter)
            return
        }
        do {
            guard let appModel, case let .delivery(command) = action else {
                throw WatchMessagingError.admissionUnavailable
            }
            // The OS callback completes only after the canonical model has committed custody.
            try await appModel.admitWatchChatDelivery(command, destination: .phone)
            Task { _ = await appModel.handleBackgroundRefreshWake(trigger: "watch_prompt_action") }
        } catch {
            appModel?.recordWatchChatAdmissionFailure()
            await WatchPromptNotificationBridge.publishAdmissionFailure(
                upgradeRequired: false, notificationCenter: notificationCenter)
        }
    }

    private func routeApprovalPrompt(_ prompt: ApprovalNotificationPrompt) {
        guard let appModel = resolvedAppModel() else {
            self.pendingExecApprovalPrompts.append(prompt)
            return
        }
        Task { @MainActor in
            await appModel.presentExecApprovalNotificationPrompt(prompt)
        }
    }

    func userNotificationCenter(
        _: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void)
    {
        let userInfo = notification.request.content.userInfo
        if let completion = AgentFinishedNotification(userInfo: userInfo) {
            let visible = self.resolvedAppModel()?.chatPresentation.viewModel?.viewedSessionID
            completionHandler(AgentFinishedNotification.enabled && visible != completion.sessionID
                ? [.banner, .list, .sound] : [])
            return
        }
        if Self.isWatchPromptNotification(userInfo)
            || ApprovalNotificationBridge.parseRequestedPush(userInfo: userInfo) != nil
        {
            completionHandler([.banner, .list, .sound])
            return
        }
        completionHandler([])
    }

    func userNotificationCenter(
        _: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void)
    {
        if response.actionIdentifier == UNNotificationDefaultActionIdentifier,
           let completion = AgentFinishedNotification(userInfo: response.notification.request.content.userInfo)
        {
            if let model = self.resolvedAppModel() {
                model.handleAgentFinishedTap(completion)
            } else {
                self.pendingCompletion = completion
            }
            completionHandler()
            return
        }
        if let action = Self.parseWatchPromptAction(
            actionIdentifier: response.actionIdentifier,
            userInfo: response.notification.request.content.userInfo)
        {
            Task { @MainActor [weak self] in
                guard let self else {
                    completionHandler()
                    return
                }
                await self.routeWatchPromptAction(action)
                completionHandler()
            }
            return
        }
        if let prompt = ApprovalNotificationBridge.parsePrompt(
            actionIdentifier: response.actionIdentifier,
            userInfo: response.notification.request.content.userInfo)
        {
            Task { @MainActor [weak self] in
                guard let self else {
                    completionHandler()
                    return
                }
                self.routeApprovalPrompt(prompt)
                completionHandler()
            }
            return
        }
        completionHandler()
    }
}

enum WatchPromptNotificationBridge {
    static let typeKey = "openclaw.type"
    static let typeValue = "watch.prompt"
    static let promptIDKey = "openclaw.watch.promptId"
    static let sessionKeyKey = "openclaw.watch.sessionKey"
    static let gatewayStableIDKey = "openclaw.watch.gatewayStableID"
    static let chatDeliveryContextKey = "openclaw.watch.chatDeliveryContext"
    static let actionPrimaryIDKey = "openclaw.watch.action.primary.id"
    static let actionPrimaryLabelKey = "openclaw.watch.action.primary.label"
    static let actionSecondaryIDKey = "openclaw.watch.action.secondary.id"
    static let actionSecondaryLabelKey = "openclaw.watch.action.secondary.label"
    static let actionPrimaryIdentifier = "openclaw.watch.action.primary"
    static let actionSecondaryIdentifier = "openclaw.watch.action.secondary"
    static let actionIdentifierPrefix = "openclaw.watch.action."
    static let actionIDKeyPrefix = "openclaw.watch.action.id."
    static let actionLabelKeyPrefix = "openclaw.watch.action.label."
    static let categoryPrefix = "openclaw.watch.prompt.category."

    @MainActor
    static func scheduleMirroredWatchPromptNotificationIfNeeded(
        invokeID: String,
        params: OpenClawWatchNotifyParams,
        gatewayStableID: String?,
        chatDeliveryContext: OpenClawWatchChatDeliveryContext? = nil,
        sendResult: WatchNotificationSendResult,
        notificationCenter: NotificationCentering) async
    {
        guard sendResult.queuedForDelivery || !sendResult.deliveredImmediately else { return }

        guard await self.isNotificationAuthorizationAllowed(notificationCenter: notificationCenter),
              !Task.isCancelled
        else { return }

        // The node invoke boundary normalizes display fields and caps actions before delivery.
        let displayedActions = params.actions ?? []

        var categoryIdentifier = ""
        if !displayedActions.isEmpty {
            let categoryID = "\(categoryPrefix)\(invokeID)"
            let category = UNNotificationCategory(
                identifier: categoryID,
                actions: categoryActions(displayedActions),
                intentIdentifiers: [],
                options: [])
            await upsertNotificationCategory(category, center: .current())
            categoryIdentifier = categoryID
        }

        var userInfo: [AnyHashable: Any] = [
            typeKey: typeValue,
        ]
        userInfo[self.promptIDKey] = params.promptId?.trimmedNonEmpty
        userInfo[self.sessionKeyKey] = params.sessionKey?.trimmedNonEmpty
        userInfo[self.gatewayStableIDKey] = gatewayStableID?.trimmedNonEmpty
        if let context = chatDeliveryContext,
           let encoded = try? OpenClawWatchChatDeliveryCodec.encode(context)
        {
            userInfo[self.chatDeliveryContextKey] = encoded
            userInfo[self.gatewayStableIDKey] = context.gatewayStableID
            userInfo[self.sessionKeyKey] = context.sessionKey
            userInfo[self.promptIDKey] = params.promptId ?? invokeID
        }
        for (index, action) in displayedActions.enumerated() {
            userInfo[self.actionIDKey(index: index)] = action.id
            userInfo[self.actionLabelKey(index: index)] = action.label
            if index == 0 {
                userInfo[self.actionPrimaryIDKey] = action.id
                userInfo[self.actionPrimaryLabelKey] = action.label
            } else if index == 1 {
                userInfo[self.actionSecondaryIDKey] = action.id
                userInfo[self.actionSecondaryLabelKey] = action.label
            }
        }

        let content = UNMutableNotificationContent()
        content.title = params.title.isEmpty ? "OpenClaw" : params.title
        content.body = params.body
        content.sound = .default
        content.userInfo = userInfo
        if !categoryIdentifier.isEmpty {
            content.categoryIdentifier = categoryIdentifier
        }
        content.interruptionLevel = (params.priority ?? .active).interruptionLevel

        let request = UNNotificationRequest(
            identifier: "watch.prompt.\(invokeID)",
            content: content,
            trigger: nil)
        try? await notificationCenter.add(request)
    }

    @MainActor
    static func publishAdmissionFailure(upgradeRequired: Bool, notificationCenter: NotificationCentering) async {
        GatewayDiagnostics.log(upgradeRequired
            ? "watch notification reply rejected: upgrade_required"
            : "watch notification reply rejected: admission_unavailable")
        guard await self.isNotificationAuthorizationAllowed(notificationCenter: notificationCenter) else {
            GatewayDiagnostics.log("watch reply failure notice not presented: notifications disabled")
            return
        }
        let content = UNMutableNotificationContent()
        content.title = String(localized: "Watch reply was not saved")
        content.body = upgradeRequired
            ? String(localized: "Update OpenClaw on iPhone and Apple Watch, then request a new prompt.")
            : String(localized: "Open OpenClaw on iPhone and try the action again.")
        content.userInfo = [self.typeKey: self.typeValue]
        do {
            try await notificationCenter.add(UNNotificationRequest(
                identifier: "watch.reply.admission-failed", content: content, trigger: nil))
        } catch {
            GatewayDiagnostics.log("watch reply failure notice could not be presented")
        }
    }

    static func actionIDKey(index: Int) -> String {
        "\(self.actionIDKeyPrefix)\(index)"
    }

    static func actionLabelKey(index: Int) -> String {
        "\(self.actionLabelKeyPrefix)\(index)"
    }

    private static func categoryActions(_ actions: [OpenClawWatchAction]) -> [UNNotificationAction] {
        actions.enumerated().map { index, action in
            let identifier: String = switch index {
            case 0:
                self.actionPrimaryIdentifier
            case 1:
                self.actionSecondaryIdentifier
            default:
                "\(self.actionIdentifierPrefix)\(index)"
            }
            return UNNotificationAction(
                identifier: identifier,
                title: action.label,
                options: self.notificationActionOptions(style: action.style))
        }
    }

    private static func notificationActionOptions(style: String?) -> UNNotificationActionOptions {
        style?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "destructive"
            ? [.destructive]
            : []
    }

    private static func isNotificationAuthorizationAllowed(
        notificationCenter: NotificationCentering) async -> Bool
    {
        guard NotificationServingPreference.isEnabled() else { return false }
        return await notificationCenter.authorizationStatus().allowsNotifications
    }

    private static func upsertNotificationCategory(
        _ category: UNNotificationCategory,
        center: UNUserNotificationCenter) async
    {
        await withCheckedContinuation { continuation in
            center.getNotificationCategories { categories in
                var updated = categories
                updated.update(with: category)
                center.setNotificationCategories(updated)
                continuation.resume()
            }
        }
    }
}

@main
struct OpenClawApp: App {
    @State private var appearanceModel: AppAppearanceModel
    @State private var appModel: NodeAppModel
    @State private var gatewayController: GatewayConnectionController
    @State private var liveActivityCoordinator: LiveActivityCoordinator
    @UIApplicationDelegateAdaptor(OpenClawAppDelegate.self) private var appDelegate
    @Environment(\.scenePhase) private var scenePhase
    private let deferUIKitAppearance: Bool

    init() {
        Self.installUncaughtExceptionLogger()
        GatewaySettingsStore.bootstrapPersistence()
        (UserDefaults(suiteName: OpenClawAppGroup.identifier) ?? .standard)
            .removeObject(forKey: "share.defaultInstruction")
        // Settings used to persist pasted setup codes (which carry Gateway credentials) here.
        UserDefaults.standard.removeObject(forKey: "gateway.setupCode")
        // Retired unattended deep-link key; no build reads it.
        UserDefaults.standard.removeObject(forKey: "deeplink.agent.key")
        let earlyLaunchRestore: EarlyChatLaunchRestore? = {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--openclaw-reset-onboarding") ||
                Self.screenshotModeEnabled
            {
                return nil
            }
            #endif
            return NodeAppModel.beginEarlyChatLaunchRestore()
        }()
        let appModel = NodeAppModel(
            voiceNoteRecorder: Self.voiceNoteRecorder,
            audioAdmissionInitiallyAllowed: false,
            restoringSavedGatewayRoute: true)
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--openclaw-reset-onboarding") {
            // Reruns must exercise onboarding instead of saved pairing state.
            GatewayOnboardingReset.resetBeforeStartup(
                appModel: appModel,
                instanceId: GatewaySettingsStore.currentInstanceID())
        }
        if Self.screenshotModeEnabled {
            UIView.setAnimationsEnabled(false)
            UserDefaults.standard.set(true, forKey: "gateway.onboardingComplete")
            UserDefaults.standard.set(true, forKey: "gateway.hasConnectedOnce")
            UserDefaults.standard.set(true, forKey: "onboarding.quickSetupDismissed")
            // A run that turned task progress off must not hide it from the next fixture.
            UserDefaults.standard.removeObject(forKey: OpenClawChatTaskProgress.showKey)
            UserDefaults.standard.removeObject(forKey: OpenClawPullRequestOpenTarget.defaultsKey)
            UserDefaults.standard.removeObject(forKey: OpenClawPullRequestPillFilter.defaultsKey)
            UserDefaults.standard.removeObject(forKey: OpenClawPullRequestPillFilter.legacySwitchKey)
            appModel.enterScreenshotFixtureMode()
            if let state = Self.talkFixtureState {
                appModel.talkMode.enterChatFixture(state)
                if ProcessInfo.processInfo.arguments.contains("--openclaw-talk-fixture-live") {
                    appModel.setTalkEnabled(true)
                } else if let seconds = Self.talkFixtureStartDelay {
                    // Talk turned on from outside the composer (Shortcuts, another client) over a draft.
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(seconds))
                        appModel.setTalkEnabled(true)
                    }
                }
            }
            if Self.screenshotNotificationGuidanceEnabled {
                appModel._debug_presentNotificationPermissionGuidancePromptForScreenshot()
            }
        }
        #endif
        let launchRestore = earlyLaunchRestore.flatMap { appModel.adoptEarlyChatLaunchRestore($0) }
            ?? appModel.beginChatLaunchRestore()
        OpenClawPullRequestPillFilter.migrateLegacySwitch()
        ControlUIAppearance.shared.restore()
        let deferUIKitAppearance = UIDevice.current.userInterfaceIdiom == .phone &&
            launchRestore != nil && !Self.screenshotModeEnabled
        self.deferUIKitAppearance = deferUIKitAppearance
        if !deferUIKitAppearance {
            OpenClawType.installUIKitAppearance()
        }
        // Tips stay hidden until the store is configured; closing one is remembered across launches.
        try? Tips.configure()
        OpenClawAppModelRegistry.appModel = appModel
        _appearanceModel = State(initialValue: AppAppearanceModel())
        _appModel = State(initialValue: appModel)
        _liveActivityCoordinator = State(initialValue: LiveActivityCoordinator())
        _gatewayController = State(
            initialValue: GatewayConnectionController(
                appModel: appModel,
                startDiscovery: !Self.screenshotModeEnabled,
                deferDiscoveryUntilLocalNetworkRequest: true))
        if let launchRestore {
            appModel.finishChatLaunchRestore(launchRestore, within: .milliseconds(250))
        }
    }

    var body: some Scene {
        WindowGroup {
            RootTabs()
                .openClawToasts(self.appModel.toasts)
                #if DEBUG
                .task { await Self.sendDebugSpokenTurnIfRequested(self.appModel) }
                #endif
                #if DEBUG && targetEnvironment(simulator)
                .overlay { SimulatorCapabilityProbeView() }
                #endif
                .menuStyle(PrimaryInkMenuStyle())
                .tint(OpenClawBrand.defaultTint)
                .font(OpenClawType.body)
                .environment(self.appearanceModel)
                .preferredColorScheme(self.colorScheme)
                .environment(self.appModel)
                .environment(self.appModel.voiceWake)
                .environment(self.gatewayController)
                .task {
                    if !Self.screenshotModeEnabled, !Self.drivesLiveActivityFixture {
                        self.liveActivityCoordinator.start(appModel: self.appModel)
                    }
                    self.appModel.setScenePhase(self.scenePhase)
                    self.appDelegate.appModel = self.appModel
                    self.appDelegate.needsDeferredUIKitAppearance = self.deferUIKitAppearance
                    self.appDelegate.scenePhaseChanged(self.scenePhase)
                    self.applyWindowTint()
                    self.gatewayController.setScenePhase(self.scenePhase)
                    #if DEBUG
                    if let fixture = Self.liveActivityFixture {
                        await LiveActivityFixture.play(fixture)
                    }
                    if let command = Self.voiceWakeFixtureCommand {
                        // UI tests: hear `command` every few seconds, as if spoken, with no microphone
                        // and no send. Only the toast reacts to it.
                        while !Task.isCancelled {
                            try? await Task.sleep(for: .seconds(4))
                            self.appModel.voiceWake.lastTriggeredCommand = nil
                            try? await Task.sleep(for: .milliseconds(100))
                            self.appModel.voiceWake.lastTriggeredCommand = command
                        }
                    }
                    #endif
                }
                .onReceive(
                    NotificationCenter.default.publisher(for: UIContentSizeCategory.didChangeNotification),
                    perform: { _ in
                        OpenClawType.refreshUIKitAppearance(in: Self.connectedWindows())
                    })
                .onOpenURL { url in
                    // A tap on the Live Activity opens the session it shows.
                    if let sessionKey = OpenClawActivityLink.sessionKey(from: url) {
                        self.appModel.openChat(sessionKey: sessionKey)
                        return
                    }
                    Task { await self.appModel.handleDeepLink(url: url) }
                }
                .onChange(of: self.scenePhase) { _, newValue in
                    self.appModel.setScenePhase(newValue)
                    self.gatewayController.setScenePhase(newValue)
                    self.appDelegate.scenePhaseChanged(newValue)
                    self.applyWindowTint()
                }
        }
    }

    /// A Control UI theme with only a light or only a dark palette sets that appearance; otherwise the iOS
    /// Appearance setting decides.
    private var colorScheme: ColorScheme? {
        switch OpenClawAppearanceStore.shared.appearance.palette.onlyMode {
        case .light: .light
        case .dark: .dark
        case nil: self.appearanceModel.preference.colorScheme
        }
    }

    private static var screenshotModeEnabled: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("--openclaw-screenshot-mode")
        #else
        false
        #endif
    }

    private static var voiceNoteRecorder: OpenClawVoiceNoteRecorder {
        #if DEBUG
        if self.screenshotModeEnabled, ProcessInfo.processInfo.arguments.contains("--openclaw-voice-note-fixture") {
            return OpenClawVoiceNoteRecorder(capture: VoiceNoteFixtureCapture())
        }
        #endif
        return OpenClawVoiceNoteRecorder()
    }

    #if DEBUG
    private static var talkFixtureState: TalkModeManager.ChatFixtureState? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-talk-fixture"), index + 1 < arguments.count
        else { return nil }
        return TalkModeManager.ChatFixtureState(rawValue: arguments[index + 1])
    }

    private static var talkFixtureStartDelay: Double? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-talk-fixture-start-after"), index + 1 < arguments.count
        else { return nil }
        return Double(arguments[index + 1])
    }
    #endif

    #if DEBUG
    @MainActor
    private static func sendDebugSpokenTurnIfRequested(_ appModel: NodeAppModel) async {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-talk-say"), index + 1 < arguments.count else { return }
        for _ in 0..<60 where !appModel.talkMode.isGatewayConnected {
            try? await Task.sleep(for: .milliseconds(500))
        }
        await appModel.talkMode._debug_sendSpokenTurn(arguments[index + 1])
    }
    #endif

    private static var screenshotNotificationGuidanceEnabled: Bool {
        #if DEBUG
        ProcessInfo.processInfo.arguments.contains("--openclaw-screenshot-notification-guidance")
        #else
        false
        #endif
    }

    private static var voiceWakeFixtureCommand: String? {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-voice-wake-fixture"),
              arguments.indices.contains(index + 1)
        else { return nil }
        return arguments[index + 1]
        #else
        nil
        #endif
    }

    private static var drivesLiveActivityFixture: Bool {
        #if DEBUG
        self.liveActivityFixture != nil
        #else
        false
        #endif
    }

    #if DEBUG
    /// Simulator proof: `--openclaw-live-activity-fixture <tour|state>` drives the real activity
    /// through its states with recorded inputs, without a Gateway.
    private static var liveActivityFixture: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--openclaw-live-activity-fixture"), index + 1 < arguments.count
        else { return nil }
        return arguments[index + 1]
    }
    #endif

    @MainActor
    private func applyWindowTint() {
        for window in Self.connectedWindows() {
            window.tintColor = OpenClawBrand.uiDefaultTint
        }
    }

    @MainActor
    private static func connectedWindows() -> [UIWindow] {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
    }
}

extension OpenClawApp {
    private static func installUncaughtExceptionLogger() {
        NSLog("OpenClaw: installing uncaught exception handler")
        NSSetUncaughtExceptionHandler { exception in
            // Useful when the app hits NSExceptions from SwiftUI/WebKit internals; these do not
            // produce a normal Swift error backtrace.
            let reason = exception.reason ?? "(no reason)"
            NSLog("UNCAUGHT EXCEPTION: %@ %@", exception.name.rawValue, reason)
            for line in exception.callStackSymbols {
                NSLog("  %@", line)
            }
        }
    }
}
