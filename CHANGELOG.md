# Changelog

## [Unreleased]

### Changed

- `models` guides the model to switch models only when asked.

## [0.4.0] - 2026-12-12

### Changed

- **Breaking:** `tree`'s whole-Session scope is named `tree`, and `models` takes a single `model`.
- `commands` executes commands in order with other calls in the same message and provides each command with its tool call.
- Tool descriptions state when deferred changes take effect.
- `npm run test:min-pi` tests against Pi 0.86.0 alongside the latest Pi in `npm test`.

### Fixed

- Paginate whole records and continue after the last record shown.
- Match custom messages' text blocks in tree search while excluding system messages.
- Record failed tree navigations in the session, drop navigate follow-ups when the leaf does not move, let native navigation handle user/custom message leaves, and drop queued transitions on abort.
- Skip reading sessions outside the target cwd during scoped search.
