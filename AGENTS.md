# Repository Rules — FFXIV Ticket Watcher

## Release & Deployment Workflow (`development` → `main`)

Whenever promoting changes from `development` to `main` as a new extension release, follow this exact checklist:

1. **Bump version in `extension/manifest.json`**:
   - Use Semantic Versioning (`MAJOR.MINOR.PATCH`):
     - `PATCH` (`x.y.Z`): bug fixes, selector tweaks, timeout adjustments.
     - `MINOR` (`x.Y.0`): new features or UX improvements.
     - `MAJOR` (`X.0.0`): breaking changes or major overhauls.
2. **Update `CHANGELOG.md`**:
   - Add a `## [X.Y.Z] - YYYY-MM-DD` section at the top (under `## [Unreleased]`) with user-facing `Added` / `Changed` / `Fixed` bullets.
   - Update the bottom comparison links (`[Unreleased]` and `[X.Y.Z]`).
3. **Sync `updates.json` and build the release archive**:
   - Run `node scripts/package-release.mjs` (pass `--urgency recommended` or `--urgency critical` for urgent SCFTA fixes, and `--summary "..."` for a concise popup banner line).
   - Confirm `updates.json` matches the new version and `dist/ffxiv-ticket-watcher-vX.Y.Z.zip` builds cleanly (`dist/` is gitignored).
4. **Verify tests & cleanliness**:
   - Run `node --test` and confirm all tests pass.
   - Verify no personal secrets (`ntfy.sh` topics, Discord webhook URLs) or untracked local `artifacts/` are staged.
5. **Commit, merge to `main`, and push tags**:
   - Commit on `development` and push `origin development`.
   - Switch to `main`, merge `development` into `main`, and push `origin main` (makes `raw.githubusercontent.com/AkshayMysore87/ffxiv-ticket-watcher/main/updates.json` live).
   - Tag `main` with `git tag -a vX.Y.Z -m "Release vX.Y.Z"` and push `git push origin vX.Y.Z`.
   - Pushing the `v*` tag automatically triggers `.github/workflows/release.yml`, which runs `node --test`, builds the `.zip`, and publishes the GitHub Release with release notes extracted from `CHANGELOG.md`.
   - Switch back to `development` after pushing `main`.
6. **Remind the user to test locally**:
   - Reload the unpacked extension (`↻`) in `chrome://extensions` to verify the new version pill and **Settings → Check for Updates**.
