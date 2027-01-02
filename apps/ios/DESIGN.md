# iOS design system

OpenClaw requires iOS/iPadOS 26.2 or newer and follows the native iOS 26 design language. Use SwiftUI system structure first, Liquid Glass for interactive chrome, and quiet opaque surfaces for content.

## Principles

- Prefer `NavigationStack`, `List`, `Form`, toolbars, sheets, and system controls. They adopt the current platform appearance automatically.
- Root navigation uses one sidebar on every idiom: persistent in wide landscape and a push-reveal layer behind the content on phones, portrait, and narrow layouts.
- Reserve Liquid Glass for navigation and interactive controls. Do not apply glass to every card, row, or status surface.
- Keep content hierarchy clear with typography, spacing, and grouping before adding backgrounds.
- Use semantic colors. Red means destructive or stopped; orange means attention; green means healthy. Ordinary sheet controls, picker values, and selection marks use primary ink.
- Preserve Dynamic Type, VoiceOver labels, Reduce Motion, increased contrast, and 44-point touch targets.
- Use continuous corners and concentric geometry. Nested controls should visually follow their container shape.

Apple references: [Adopting Liquid Glass](https://developer.apple.com/documentation/technologyoverviews/adopting-liquid-glass), [Applying Liquid Glass to custom views](https://developer.apple.com/documentation/swiftui/applying-liquid-glass-to-custom-views), and [Build a SwiftUI app with the new design](https://developer.apple.com/videos/play/wwdc2025/323/).

## Tokens

`OpenClawProMetric` in `Sources/Design/OpenClawProComponents.swift` is the source of truth for shared geometry:

- `pagePadding`: standard page gutter
- `cardRadius`: content group radius
- `controlRadius`: inset control radius
- `drawerRadius`: all-corner radius for compact content while the sidebar is revealed
- `compactControlSize`: compact circular control size
- `bottomScrollInset`: clearance above persistent navigation

Feature-local layout enums may define row heights and grid dimensions, but should reference the shared radius instead of introducing a new card shape.

## Components

- `OpenClawProBackground`: grouped page background
- `ProCard`: quiet content grouping; never Liquid Glass
- `ProIconBadge`: compact semantic indicator
- `OpenClawNoticeBanner`: shared connection and runtime notices
- `OpenClawAdaptiveHeaderRow`: responsive destination heading
- `OpenClawGlassControlGroup`: performance and morphing boundary for nearby glass controls
- `OpenClawSidebarPalette`: sidebar colors, which follow the app appearance and the Control UI theme
- `OpenClawSidebarControlButton`, `OpenClawSidebarToolbarItem`: shared leading toolbar affordance
- `openClawGlassButton(prominent:tint:)`: system Liquid Glass button
- `OpenClawPrimaryActionButtonStyle`, `OpenClawSecondaryActionButtonStyle`, `OpenClawCloseButtonStyle`: capsule buttons built on `openClawButtonSurface` with system Liquid Glass
- `openClawProminentButton()`: system prominent button filled with `OpenClawBrand.prominentFill` (ink)

## Accent roles

The accent follows the person: the accent they chose in the Control UI, then the Gateway's, then the theme's. Claw without a chosen accent keeps the app's own look, with `#CD3535` in both appearances. Never write a brand color into a view; read these tokens so it changes with the theme:

- `OpenClawBrand.accent`: tint, glyphs and unread dots.
- `OpenClawBrand.accentFill`: filled backgrounds, with `accentFillForeground` for text on them. In chat, `OpenClawChatTheme.composerAction` is the Talk and Send disc and `composerActionInk` is its icon. Both inks turn light or dark to stay readable, so do not hardcode white.
- `OpenClawIOSBrand.stopGlyph`: the composer's Stop square, on a 14% wash of itself. Stop is not destructive, so it follows the accent.
- `OpenClawBrand.switchOn` in the app or `OpenClawChatTheme.switchOn` in chat: a switch in its on state. Leave the native off state to the system.

Error, warning, success and destructive colors keep their meaning in every theme: use `danger`, `warn` and `ok`, never the accent. The mascot and app icon keep their own colors. Use semantic text colors for new labels; an accent does not guarantee 4.5:1 as text. In sheets, use primary ink for Close, ordinary actions, menu values, and checkmarks. Custom button surfaces use no gradients, sheens, or shadows; they read as a muddy halo on dark backgrounds.

## Liquid Glass rules

Use `openClawGlassButton` for primary actions and navigation-adjacent controls. Use the prominent style for one primary action per region. Wrap nearby controls in `OpenClawGlassControlGroup`. The sidebar button is a circle of interactive glass on every screen that shows it, matching the Chat actions and the other bar buttons.

Do not place Liquid Glass behind reading content, forms, metrics, or every card in a scroll view. Excess glass weakens hierarchy, increases rendering cost, and competes with the sidebar and navigation chrome.

Guard APIs newer than the iOS 26.2 deployment target with availability checks. Any fallback must preserve the same label, action, tint meaning, accessibility, and approximate hit target.

## Review checklist

- Uses a native container or control where one exists.
- Uses shared spacing and corner tokens.
- Has one obvious primary action.
- Keeps semantic color independent from decoration.
- Works in light and dark mode, Dynamic Type, and compact phone layouts.
- Verifies appearance on supported iOS versions in the simulator.
- Adds matched before/after evidence for a visual change.
