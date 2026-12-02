# Changelog

## 0.2.0 — 2026-12-02

### Added
- Finished agents in unseen tmux windows show `●`. Selecting the window by mouse
  or keyboard changes it to `✓`, preserving the visible agent-completion marker.
- A new unseen completion restores the dot. Completions already being viewed
  show `✓` immediately; detached sessions do not acknowledge them.
- GitHub release installation instructions, with no local source checkout needed.

### Changed
- Updated the local mock runtime test for hosts that resume a parent after a
  background child finishes, and added verification of GitHub-installed packages.

### Security
- Scoped development-SDK overrides for patched `cross-spawn`, `tar`, and `ws`
  versions remove high/critical audit findings without changing the host runtime.
