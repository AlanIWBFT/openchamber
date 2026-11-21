# Self-update

## Ownership

This module owns OpenChamber's own update routes: the update check, release notes, installation and restart, and the models metadata and Zen model list routes registered beside them. Package-manager detection lives in `../package-manager.js`; the release notes source lives in `../changelog`.

## Invariants

Standalone Web uses the original fork distribution channel: local tarball, SSH upload or Docker rebuild. Neither the CLI nor the Web UI updates it from the public registry.

## Modules

- `packages/web/server/lib/self-update/openchamber-routes.ts`: OpenChamber update and models metadata route registration.

## Public exports (openchamber-routes.ts)
Browser completion checks use `appType=web&updateStatus=true` to stay on the
Desktop Host's native updater. A rejected native restart is retained in the
server process and returned to these polls as `DESKTOP_UPDATE_RESTART_FAILED`;
ordinary availability checks remain usable so a browser reload can offer a
retry. Starting another installation clears the previous restart error.
The shared UI's `lib/web-update.ts` parses install/check responses and waits
for the installed native target version, rather than treating absence of a
newer release as installation success. Poll requests have individual deadlines
within a ten-minute overall deadline. A server that refused connections and then answers on
its previous version ends the wait as a failed update, so the dialog says which
version still runs instead of waiting out the deadline; a timed-out check is no
proof of a restart and does not count.

- `registerOpenChamberRoutes(app, dependencies)`: registers OpenChamber endpoints:
  - When the desktop window is closed, the service checks the fork Stable manifest once and can return changelog notes. Installation requires the desktop host.
  - `GET /api/openchamber/update-check`: standalone Web reports `available: false`, `installBlocked: manual-install` and instructions for replacing the fork tarball. It does not query an upstream Web release. Desktop-hosted Web delegates to the native updater; other app types retain their own checks.
  - `GET /api/openchamber/release-notes`: reads release notes for the requested versions.
  - `POST /api/openchamber/update-install`: the desktop bridge owns installation and restart. Standalone Web returns `409 MANUAL_FORK_UPDATE` before stopping a process or running a package manager.
  - `GET /api/openchamber/models-metadata`
  - `GET /api/zen/models`

### Why desktop updater methods need no repeated callable checks

Server composition admits the desktop updater only after checking all 3 methods.
The route dependency uses that contract and retains the absent-updater response.
Request query, header and environment strings still use primitive-string checks.
Thrown values retain optional `name` access without requiring an `Error` instance,
so plain objects and primitive throws keep their status-code behavior.

### Why Supervisor updates restart through `supervisorctl`

Exiting after the install and counting on `autorestart` was rejected: with
`autorestart=false`, or with the exit code listed in `exitcodes`, the server
stays down, and Supervisor reports neither `autorestart` to its children nor
through its API. `supervisorctl restart` stops and starts the program whatever
its policy, and needs the same control access the pid check has just proved.
The install runs before the restart so supervisord never starts a half-replaced
package. Leaving the old process running after an in-place install was rejected
too: its lazy imports ask for chunks npm has already removed (#8862).
