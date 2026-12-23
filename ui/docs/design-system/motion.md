# Motion

OpenClaw uses a three-step duration scale with purpose-matched easing functions. Every animation should serve a functional goal — transitions that exist only for aesthetics add cognitive load without benefit.

---

## Duration Scale

Defined in `ui/src/styles/base.css`:

| Token               | Value   | Use                                                       |
| ------------------- | ------- | --------------------------------------------------------- |
| `--duration-fast`   | `100ms` | Micro-interactions: hover color, focus ring, icon swap    |
| `--duration-normal` | `180ms` | Standard transitions: menu open, tab switch, input expand |
| `--duration-slow`   | `300ms` | Page-level: sheet slide-in, modal fade, skeleton reveal   |

Non-token durations in use (document when adding new ones):

| Context                | Value                          | File              |
| ---------------------- | ------------------------------ | ----------------- |
| Shimmer tokens         | see below                      | `base.css`        |
| Composer border/shadow | `var(--duration-fast)` = 100ms | `chat/layout.css` |

---

## Easing Functions

Defined in `ui/src/styles/base.css`:

| Token           | Curve                           | Use                                                     |
| --------------- | ------------------------------- | ------------------------------------------------------- |
| `--ease-out`    | `cubic-bezier(0.16, 1, 0.3, 1)` | Most enter/expand transitions — fast start, smooth land |
| `--ease-in-out` | `cubic-bezier(0.4, 0, 0.2, 1)`  | Elements that travel across screen (slides, drawers)    |

**Default rule of thumb:** Use `--ease-out` unless the element explicitly moves from point A to point B (use `--ease-in-out`).

---

## `prefers-reduced-motion` Pattern

Every animation or transition **must** be suppressed when the user has requested reduced motion. Use the global reset already present in `base.css` for light DOM. Shadow roots need a local guard because the global reset cannot reach them. Otherwise, add per-component overrides only to preserve a non-animated state change (e.g. instant opacity change is acceptable, instant position snap is acceptable).

```css
/* Already in base.css — covers animations and transitions in light DOM */
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

Opt-in decorative motion that should vanish entirely belongs inside `@media (prefers-reduced-motion: no-preference)`.

---

## Active Work

Work can run for minutes, so its marks must cost almost nothing while nobody touches the page.

- **Ring:** a full circle, or the outline around a shared session's avatars, that breathes with `run-breathe`. `components.css` owns the keyframe and the list of marks that use it. The fade moves in steps of 200ms and rests between them. All rings share one phase, so ten rings share the redraws of one. Do not set a duration per surface. A queued ring is still and `--muted`.
- **Label:** `.text-shimmer` shows the text in `--text`, without motion. Apply it conditionally from the state that means work is active.
- **Claw:** one snap every 2.4s, in three poses held for whole 200ms steps while the ring fades, so both share their redraws.
- **Dots and activity pills:** animated in steps too. Dots start whole steps apart, so they change together.

Write an endless animation with `steps()` for every part that moves, with steps of 200ms or longer that start on a multiple of 200ms. `ui/src/lib/run-animation-sync.ts` then moves it from one shared timer, only when its look changes. Left to CSS, even a stepped animation wakes the browser on every display refresh, 120 times a second on many laptops.

Loading spinners (`btn-spinner-spin`) are for short waits only. Animate `opacity` or `transform`, never `background-position` or `stroke-dashoffset`: those restyle and repaint on every frame.

## Shimmer

`.skeleton`, for content that has not loaded, is the only shimmer. `base.css` owns its `shimmer` keyframe and tokens: `--skeleton-duration` 2s, `--skeleton-easing` ease-in-out, `--skeleton-highlight-strength` 12%, `--skeleton-sweep-width` 50%. Surfaces may set `--skeleton-base` to fit their background. With `prefers-reduced-motion` or `forced-colors` it is a static block with the highlight parked offscreen.

---

## Animation Inventory

| Name                   | File              | Duration                        | Purpose                                                                                          |
| ---------------------- | ----------------- | ------------------------------- | ------------------------------------------------------------------------------------------------ |
| `shimmer`              | `base.css`        | `--skeleton-duration`, infinite | `.skeleton::after` transform; compositor-only, locked by `ui/src/styles/shimmer.browser.test.ts` |
| `run-breathe`          | `components.css`  | 4.8s, infinite                  | Active-work rings; stepped opacity, locked by `ui/src/styles/spinner-art.browser.test.ts`        |
| Composer border/shadow | `chat/layout.css` | 100ms (`--duration-fast`)       | Focus ring on input area                                                                         |
| Workboard card glass   | `workboard.css`   | —                               | Static (no animation)                                                                            |
| Dreams diary reveal    | `dreams.css`      | 1.4s, cubic-bezier              | Entry reveal keyframe with blur-to-clear effect                                                  |

---

## Anti-Patterns

- ❌ Adding new keyframe animations without a `prefers-reduced-motion` suppression
- ❌ Using `animation-iteration-count: infinite` outside of active loading or listening indicators
- ❌ Duration > 500ms for UI chrome elements (feels sluggish)
- ❌ `linear` easing for enter/exit — always use a curve from the token set
- ❌ CSS transitions on `transform` and `opacity` simultaneously with `filter` — causes GPU layer explosion on mobile
