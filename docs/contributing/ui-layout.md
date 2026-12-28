# ScrcpyGate UI layout rules

These rules cover the Vue pages under `frontend/src/`. They apply the hierarchy and interaction principles in Apple's [Layout](https://developer.apple.com/design/human-interface-guidelines/layout), [Labels](https://developer.apple.com/design/human-interface-guidelines/labels), [Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars), and [Segmented controls](https://developer.apple.com/design/human-interface-guidelines/segmented-controls) guidance while retaining ScrcpyGate's palette, themes, icons, and Vue 3, TypeScript, and Tailwind CSS stack. They are not a pixel-for-pixel iOS imitation.

## Hierarchy

1. The global bar contains navigation, account, and theme controls. The page heading identifies the current task; page-level refresh or creation actions may sit beside it.
2. A control that replaces the main page content sits immediately below the heading and uses the shared segmented treatment. A control that affects one table, chart, or dialog stays inside that surface, close to the content it changes.
3. Group content by task. A heading, filters, results, and pagination for one task share one container. Use spacing, type weight, and surface color before adding inner divider lines.
4. Put commands near their target. Save and reset actions follow the form. Destructive actions keep clear text, color, and confirmation behavior.
5. Keep labels short and adjacent to their fields or information buttons. Errors, risks, results, and live status remain visible without hover. Useful values such as IP addresses, timestamps, and log text remain selectable.

## Page map

| Page | Primary task | Page-level choice | Local choice |
| --- | --- | --- | --- |
| Login | Authenticate | None | Language, theme, and verification stay with the form |
| Mirror | Prioritize the video viewport | Console in the top bar; select a device for a single stream | Keep Linked view beside the ALAS instances heading and sorting handles on the sidebar items |
| Dashboard | Scan devices and attention items | None | Device filters stay in the device panel |
| Devices | Browse devices and details | None | Search and filters stay with the list |
| Users | Browse and manage users | None | Filters stay inside the list; account policy is a separate disclosure |
| Quality | Configure streaming and connections | Quality / transport / auto-stop / runtime settings | Transport links to global WebRTC settings. Runtime controls cover encoding, transport and ADB discovery |
| Mirror administration | Configure by role | Admin/user | Button-level choices stay with their settings |
| ALAS | Manage ownership and configuration | Users/configurations | Status is shared; list filters stay in the list |
| Security | Manage access and login | Access records / IP bans / geo restrictions / login protection / login sessions | Session limits accompany the active session list |
| Logs | Search and maintain logs | Audit / runtime logs / storage and maintenance | Logging and rotation belong in maintenance |
| Site settings | Manage the public login page | None | Deployment diagnostics are read-only |
| Notifications | Configure notifications | None | Delivery tests and history stay with channel settings |

## Sizing and accessibility

- Admin controls are compact at 36px, with 16px content spacing. Primary touch controls are at least 44px high, with 12px content spacing on narrow screens. `admin-workspace.css`, `interface-controls.css`, and existing tokens own the values.
- The admin rail shows one clear label per destination. Dashboard and log summaries use a compact information band; device and ALAS summaries use smaller independent cards that wrap into two columns on narrow screens.
- In single-device view, show the current device and control ownership at the top. Keep session and control actions below the picture, moving secondary actions into More when space is limited. Selected and error states remain distinct.
- In [Console and linked view](../deployment/multiview.md), preserve each picture's aspect ratio. Keep the sidebar and split dividers keyboard accessible. Stack the stream and profile editor on narrow screens. Keep synchronized input separate from the layout switch.
- Use ScrcpyGate's own radius scale on all pages: 8px for fields, command buttons, and icon buttons; 12px outside and 9px inside segmented choices; 16px for peer cards and centered dialogs. The workbench status bar uses a capsule container; its bottom toolbar has a 20px outer radius and compact rectangular buttons with 8px corners. These values are project decisions, not Apple HIG specifications. Status badges, avatars, switch tracks, and genuinely circular indicators retain their semantic shapes. Keep each compound field's border on its outer wrapper only.
- Every field has a visible label or a clear accessible name; a placeholder is not a label. Both locales must wrap naturally.
- Reflow by available width on phones and tablets. Segmented controls may scroll without a visible scrollbar when space is scarce, while all choices remain keyboard focusable. Preserve video space in the mirror workbench and necessary controls in fullscreen.
- Use existing semantic colors in both themes, with text or icons alongside color. Keep keyboard focus visible. The workbench explicitly uses standard motion; other controls retain their existing system preference behavior.

When editing a page, check heading, page-level choice, task container, local actions, save area, and dialogs against this map, then inspect desktop, tablet, phone, long text, both themes, keyboard, and touch. Layout work must not change API, permission, WebSocket, or business-state semantics.

## Workbench changes in 2.1.10

- At widths up to 767px and on short touch landscapes, grid commands use four Lucide icons: snapshot all, stop all, refresh, and display settings. Their touch targets remain at least 44px. Zoom, frame rate, and orientation move into a centered dialog using the same controls and saved values; desktop keeps these settings inline.
- The workspace owns vertical grid scrolling. Commands, ALAS configurations, device cards, and the add action remain in one continuous flow without an inner vertical scroller. Device names, resource values, status, and errors remain textual; command names are accessible through localized labels and tooltips.
- Refresh reloads the accessible device catalog and ALAS status, then reconnects only previously started, still accessible previews. Duplicate refreshes coalesce; stopping, changing views, and leaving cancel pending reconnections. Late start responses are discarded and their viewer tokens released.
- Each ALAS entry has a configuration name and actual state on its first line, followed by the current task or "No task". Entries scroll horizontally. Failed, unknown, and stale states cannot retain an old task.
- Before viewing starts, the empty state uses its content height. Live video retains its actual aspect ratio. The centered status capsule can scroll horizontally without visible scrollbars, and secondary dock actions retain More and collapse behavior.
- Display sizing and preset/tuning choices share an interruptible 200ms sliding selection. Initial opening positions the selection directly; reduced motion removes displacement animation. The account dialog no longer duplicates device permissions; server authorization is unchanged.

Validation uses isolated synthetic APIs and frames with the real page/grid controllers, including headed and headless browsers and frame sampling. Browser touch emulation is separate from real-phone and production acceptance.

## Workbench changes in 2.1.11

- Cards narrower than 180px hide their footer and resource controls. Their picture opens the matching device in single view through click, Enter, or Space, without requesting control. Growing the card restores its actions; hidden resource panels stop polling.
- Standard workbench motion replaces the previous system-driven suppression. There is no reduced-motion setting. Workbench and admin initialization delete the obsolete `scrcpygate-workbench-motion` and `scrcpygate-sidebar-motion` keys; the admin account menu no longer writes them.
- Settings, account, and recording dialogs use reversible opacity and small displacement transitions. Menus become inert as they close, so exit animation cannot leave hidden keyboard targets. Desktop ALAS floating windows fade from their current opacity and close the log stream after closing.
- Selection and switch transitions share 200ms timing. Window and menu timings are project choices, informed by HIG continuity and feedback guidance. The explicit standard-motion behavior is a product choice, not HIG's recommendation to respect Reduce Motion.

## Admin layout fixes in 2.1.12

- Dashboard metric cards remain independent cards at desktop and narrow widths. The grid has no enclosing border or shared divider lines, so responsive reflow does not create a false table outline.
- Device details keep ADB address and latest heartbeat in the facts area below the detail actions. The title and action groups wrap independently, preventing long metadata from colliding with controls.
- The transport mode list uses an adaptive minimum column width, so protocol cards stay readable instead of being forced into a narrow column by the shared quality layout.
- The admin language selector uses one outer capsule surface. The native select is transparent and borderless with a custom chevron, preserving keyboard and screen-reader behavior without a second square frame.
- At medium device-detail widths, the device title and action group occupy separate rows.

## Workbench video regression

Run `npm --prefix frontend run check`, `npm --prefix frontend test`, and
`npm --prefix frontend run build` from the checkout. The offline browser lifecycle
check is `python -m tools.check_watch_lifecycle --binary <Go binary>` and requires
Chrome, ffmpeg, and the packages in `requirements-dev.txt`.
