# Update UI

## Ownership

This module owns update notifications, compatibility recovery, and the release-note presentation shared by Settings > About and the update dialog. The desktop host owns installation of OpenChamber updates. Standalone Web updates are manual. Runtime transport and desktop readiness belong to the adjacent runtime and OpenCode libraries.

## Invariants

- Compatibility checks leave the application mounted while pending or disabled. Only confirmed incompatibility replaces it; failed reads leave connection recovery in charge and preserve any known incompatibility.
- A runtime switch during native preflight invalidates the old check before it can request the new endpoint. A `null` result means the desktop shell already confirms compatibility for its managed OpenCode.
- When Check again finds a supported OpenCode, it restarts OpenCode only on the server whose version it read. A server switch while the check runs cancels the restart.
- The VS Code root asks the gate to recheck when its extension host reports a connection change. An external server that comes back at an unsupported distribution must show the fork requirement even when the configured address stays the same.
- Recovery removes the initial HTML loading overlay because the application cannot finish initializing against an unsupported backend.
- Recovery requires a backend identifying itself as the OpenChamber fork. The gate never offers the upstream CLI installer or sends CLI update notifications.
- Recovery offers a way to another server where the runtime has one: the desktop shell's host switcher, and the Capacitor app's Use another server. The phone connects to its last server again at launch, so without that button a server with an unsupported OpenCode holds the phone on this page.
- Release-note responses use `YYYY-MM-DD` dates, newest-first releases, and non-empty groups in changelog order with Markdown bullets. Unavailable notes return `null`; an empty list means the changelog has no notes for the requested range.
- The Markdown parser accepts the group headings emitted by `packages/web/server/lib/changelog/update-notes.js`. Other formats, including arbitrary GitHub updater notes, remain unparsed.
- `presentation.ts` validates the optional drawing and highlight icons during release preparation and again on receipt. The first three bold bullets in group order appear above the collapsible groups. Render only validated geometry with theme colors. Missing or invalid artwork leaves the prose available.
- Release-note links open in the external browser on desktop as well as web.

## Decisions

### Why prefetch compatibility and not wait for the gate

The compatibility check starts alongside authentication so the gate can use its result immediately on mount. A read that fails before sign-in is retried when the gate consumes it.

### Why update through the connected transport and not a direct host URL

Outdated-server recovery uses the server's update route over the existing transport so relay and tunnel hosts remain reachable. Servers that cannot update themselves receive manual command guidance.
