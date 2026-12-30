import SwiftUI

@MainActor
@Observable
public final class OpenClawChatCover {
    public var isCovered = true

    public init() {}
}

extension EnvironmentValues {
    @Entry public var openClawChatCover: OpenClawChatCover?
}

@MainActor
@propertyWrapper
public struct OpenClawChatObscured: DynamicProperty {
    @Environment(\.openClawChatIsObscured) private var isObscured
    @Environment(\.openClawChatCover) private var cover

    public init() {}

    public var wrappedValue: Bool {
        self.isObscured || self.cover?.isCovered == true
    }
}
