import SwiftUI

extension EnvironmentValues {
    @Entry var openClawChatFaviconHosts: Set<String>?
}

extension ChatMarkdownInlineChips {
    @MainActor static func text(
        _ render: @escaping @MainActor ((URL) -> CGImage?) -> Text,
        withFavicons: Bool) -> ChatInlineFaviconText
    {
        ChatInlineFaviconText(render: render, withFavicons: withFavicons)
    }
}

struct ChatInlineFaviconText: View {
    let render: @MainActor ((URL) -> CGImage?) -> Text
    let withFavicons: Bool

    var body: some View {
        #if os(iOS)
        if self.withFavicons {
            ChatInlineFaviconRun(render: self.render)
        } else {
            self.render { _ in nil }
        }
        #else
        self.render { _ in nil }
        #endif
    }
}

#if os(iOS)
private struct ChatInlineFaviconRun: View {
    let render: @MainActor ((URL) -> CGImage?) -> Text
    @Environment(\.openClawChatGateway) private var gateway
    @Environment(\.openClawChatFaviconHosts) private var allowedHosts
    @State private var loaded: (scope: Scope, images: [String: CGImage])?

    private struct Scope: Equatable {
        let owner: ObjectIdentifier
        let context: OpenClawChatSourceContext
    }

    private struct Request: Equatable {
        let scope: Scope?
        let hosts: Set<String>
    }

    var body: some View {
        var hosts: Set<String> = []
        var scope: Scope?
        let text = self.render { url in
            guard let gateway, let context = gateway.faviconContext(),
                  let host = url.host?.lowercased(), url.user == nil, url.password == nil,
                  self.allowedHosts?.contains(host) != false,
                  host.contains("."), !host.contains(":"), !host.hasSuffix(".local"),
                  !host.allSatisfy({ $0.isNumber || $0 == "." }),
                  OpenClawChatSessionLink.parse(url, context: context) == nil
            else { return nil }
            hosts.insert(host)
            scope = Scope(owner: gateway.owner, context: context)
            return self.loaded?.scope == scope ? self.loaded?.images[host] : nil
        }
        let request = Request(scope: scope, hosts: hosts)
        return text.task(id: request) {
            guard let scope = request.scope, let gateway else {
                self.loaded = nil
                return
            }
            var images = self.loaded?.scope == scope ? self.loaded?.images ?? [:] : [:]
            images = images.filter { request.hosts.contains($0.key) }
            await withTaskGroup(of: (String, CGImage?).self) { group in
                var pending = request.hosts.filter { images[$0] == nil }.makeIterator()
                for _ in 0..<4 {
                    guard let host = pending.next() else { break }
                    group.addTask { [load = gateway.loadFavicon] in await (host, load(host)) }
                }
                for await (host, image) in group {
                    guard !Task.isCancelled else { return }
                    if let next = pending.next() {
                        group.addTask { [load = gateway.loadFavicon] in await (next, load(next)) }
                    }
                    guard let image else { continue }
                    images[host] = image
                    self.loaded = (scope, images)
                }
            }
        }
    }
}
#endif
