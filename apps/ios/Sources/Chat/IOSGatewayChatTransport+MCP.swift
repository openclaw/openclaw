import Foundation
import OpenClawChatUI
import OpenClawKit

extension IOSGatewayChatTransport {
    func loadMCPPluginIcons(serverNames: [String]) async -> [String: Data] {
        guard !serverNames.isEmpty, let loader = self.sourceResourceLoader,
              let route = await currentSessionMutationRoute(),
              await self.gateway.supportsServerMethod("plugins.list", ifCurrentRoute: route) == true,
              let data = try? await gateway.request(
                  OpenClawChatGatewayRequest(
                      method: "plugins.list",
                      timeoutMs: Double(NativeTimeouts.milliseconds("ios.plugins.list", default: 10000))),
                  ifCurrentRoute: route),
              let inventory = try? JSONDecoder().decode(NativeInstalledPluginsReport.self, from: data)
        else { return [:] }
        var icons: [String: Data] = [:]
        for server in serverNames {
            guard !Task.isCancelled else { return [:] }
            if let pluginID = inventory.mcpPluginID(for: server) {
                icons[server] = await loader.pluginIcon(pluginID: pluginID, route: route)
            }
        }
        return await self.gateway.currentRoute() == route ? icons : [:]
    }
}
