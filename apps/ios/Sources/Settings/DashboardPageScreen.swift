import OpenClawKit
import SwiftUI

/// A Dashboard sheet owns its navigation. Sidebar pages use RootTabs' existing stack.
struct DashboardPageScreen: View {
    @State private var navigationPath: [SettingsRoute] = []
    let path: String
    let title: String
    var queryItems: [URLQueryItem] = []
    var onClose: (() -> Void)?

    var body: some View {
        NavigationStack(path: self.$navigationPath) {
            DashboardPageContent(
                navigationPath: self.$navigationPath,
                path: self.path,
                title: self.title,
                queryItems: self.queryItems)
                .toolbar {
                    if let onClose {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button(action: onClose) {
                                Text("Done")
                                    .font(OpenClawType.subheadSemiBold)
                            }
                            .accessibilityIdentifier("DashboardPage.Close")
                        }
                    }
                }
        }
    }
}

struct DashboardPageContent: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @Environment(GatewayConnectionController.self) private var gatewayController
    @State private var embedCompatibility = DashboardEmbedCompatibility()
    @Binding var navigationPath: [SettingsRoute]
    let path: String
    let title: String
    var queryItems: [URLQueryItem] = []
    var headerSidebarAction: OpenClawSidebarHeaderAction?
    var onOpenConnection: (() -> Void)?
    var onApprovalNotificationsRoute: ((String?) -> Void)?

    var body: some View {
        self.root
            .navigationTitle(self.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let headerSidebarAction {
                    OpenClawSidebarToolbarItem(action: headerSidebarAction, placement: .topBarLeading)
                }
            }
            .navigationDestination(for: SettingsRoute.self) { route in
                SettingsProTab(
                    directRoute: route,
                    registersNavigationDestinations: false,
                    onApprovalNotificationsRoute: self.onApprovalNotificationsRoute)
            }
    }

    @ViewBuilder private var root: some View {
        let config = self.appModel.activeGatewayConnectConfig
        let accessProblem = SettingsHubScreen.dashboardAccessProblem(
            isOperatorConnected: self.appModel.isOperatorGatewayConnected,
            hasOperatorAdminScope: self.appModel.hasOperatorAdminScope,
            isDemoMode: self.appModel.isAppleReviewDemoModeEnabled,
            isScreenshotMode: self.appModel.isScreenshotFixtureModeEnabled)
        if accessProblem == nil,
           let url = AuthenticatedControlUI.pageURL(config: config, path: self.path, queryItems: self.queryItems)
        {
            EmbeddedDashboardContent(
                appModel: self.appModel,
                appearanceModel: self.appearanceModel,
                gatewayController: self.gatewayController,
                url: url,
                config: config,
                openPanel: { panel in
                    if let route = SettingsHubScreen.route(for: panel) {
                        self.navigationPath.append(route)
                    }
                },
                embedCompatibility: self.embedCompatibility,
                openGateway: { self.navigationPath.append(.gateway) })
        } else {
            ContentUnavailableView {
                Label {
                    Text("Dashboard unavailable").font(OpenClawType.headline)
                } icon: {
                    Image(systemName: "rectangle.slash")
                }
            } description: {
                Text(verbatim: accessProblem ?? String(localized: "This Gateway connection has no Dashboard address."))
                    .font(OpenClawType.body)
            } actions: {
                Button {
                    if let onOpenConnection {
                        onOpenConnection()
                    } else {
                        self.navigationPath.append(.gateway)
                    }
                } label: {
                    Text("Connection settings").font(OpenClawType.subheadSemiBold)
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .tint(.primary)
                .accessibilityIdentifier("DashboardPage.OpenSettings")
            }
        }
    }
}
