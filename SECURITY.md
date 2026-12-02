# Security notes

## Reporting a vulnerability

Please do not post suspected vulnerabilities, credentials, or private session
data in public issues. Use GitHub's
[private vulnerability reporting](https://github.com/MaidenAl/opencode_tmux_plugin/security/advisories/new)
to share a description, affected version or commit, impact, and minimal
reproduction steps. Redact any logs before sending them.

Security fixes target the latest code on `main`; older snapshots are not
maintained separately. This is a community project with no guaranteed response
time. Ordinary bugs can be reported through the issue tracker.

## Data handling and test isolation

The plugin publishes only a fixed state, unread flag, spinner glyph, heartbeat timestamp,
and owner token to its own tmux socket. It does not read agent transcripts, access credentials,
call a model, or send telemetry. Pane IDs/statuses are validated; subprocesses
use `execFile` with a bounded timeout. `if-shell -F` evaluates a tmux format and
executes fixed tmux commands, not a system shell.
Selection hooks use `run-shell -C`, which also executes tmux commands only.

The local runtime tests intentionally use a localhost mock model and temporary
server credentials. They sanitize the child environment, isolate HOME/XDG and
tmux sockets, redact passwords from diagnostics, and allow only the test model.
Cleanup targets directories/sockets created by that test invocation, never an
inherited tmux server or the user's OpenCode database.

## Dependency audit — 2026-12-02

`npm audit` against the lockfile reports **0 critical, 0 high, 18 moderate**
findings, counting affected transitive packages. The underlying advisories are:

- `glob`: [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)
  — cancellation bypass can continue filesystem traversal.
- `glob`: [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c)
  — ignore-pattern brace expansion lacks a resource limit.
- `minimatch`: [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)
  — pathological glob patterns can amplify resource consumption.
- `minimatch`: [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)
  — escaping can match more or less than the literal input.

These enter through the pinned **development-only OpenCode SDK 2.2.6** dependency
tree. This plugin does not import either API or accept glob patterns. The runtime
test verifies that the distributable works without the development dependencies;
OpenCode supplies the TUI SDK and Solid runtime. npm cannot fix all remaining
moderate findings within the SDK's pinned dependency graph.

The project scopes development-only overrides under `@opencode/plugin` for
`cross-spawn` 7.1.2, `tar` 8.0.2, and `ws` 8.23.0. These patch the Windows batch
command-injection, archive extraction, and WebSocket resource-exhaustion
advisories found during this release. Node 24 supports their engine requirements.
Clean installation, type checking, and integration tests verify this development
tree. npm applies overrides only in the root project; these do not override the
user's OpenCode host dependencies. The runtime test separately checks the host
integration without developer `node_modules`.

The development SDK is used for type checking, not its package-management
utilities. In particular, tar 8 has a different archive API; those SDK archive
utilities are not supported or exercised in this overridden development tree.
Do not use this tree as an OpenCode application installation.

`npm audit --omit=dev` reports **0 vulnerabilities**.

**Disposition:** deferred, no identified vulnerable call path in the plugin.
Review by **2026-12-16**, or immediately on an OpenCode SDK update. Re-run the
audit and runtime tests before distributing a new version. This is not a claim
that OpenCode's own dependency tree is vulnerability-free.

Use `npm ci` with the checked-in `.npmrc`; dependency lifecycle scripts are
disabled. Do not run blanket audit fixes or enable all dependency scripts.
