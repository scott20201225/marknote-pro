# Cloud Packaging

MarkNotePro ships a GitHub Actions build/release matrix for all desktop targets we currently package in CI:

- macOS Intel (`macos-15-intel`)
- macOS Apple Silicon (`macos-15`)
- Windows x64 (`windows-latest`)
- Windows arm64 (`windows-11-arm`)
- Linux x64 (`ubuntu-24.04`)
- Linux arm64 (`ubuntu-24.04-arm`)

Linux jobs publish every configured Electron Builder target for that architecture:

- `AppImage`
- `snap`
- `deb`
- `rpm`
- `tar.gz`

## Build artifacts without publishing a Release

Use the `PR Build` workflow:

1. Open `Actions`.
2. Select `PR Build`.
3. Click `Run workflow`.
4. Choose the branch and start the run.

The workflow uploads per-platform artifacts to the workflow run.

## Publish a GitHub Release

Use the `Release MarkNotePro` workflow in one of two ways:

1. Push a semver tag like `v1.4.5` (or `v0.20.0-beta.1`).
2. Or run `Release MarkNotePro` manually via `workflow_dispatch` and provide an existing semver tag.

The release workflow:

- validates the tag,
- builds every CI platform target,
- generates `SHA256SUMS.txt` and release notes,
- publishes or updates the GitHub Release cleanly without deleting live releases:
  - **Brand-new version (no published release yet)**: creates a draft release, uploads all artifacts, and promotes it to published once complete.
  - **Existing published release (in-place refresh)**: keeps the existing Release live (`draft=false`) throughout the entire CI matrix build, then runs `gh release upload --clobber` + `gh release edit` to replace assets and release notes in place and prunes any obsolete assets after upload.

## Re-releasing an Existing Tag Without Downtime

When refreshing an already-published tag (for example updating `v1.4.5` with hotfixes without bumping the version):

1. **Never delete the remote tag (`git push origin :refs/tags/<tag>`) or delete the existing GitHub Release** — deleting a tag detaches its Release into an untagged draft and immediately makes the release unavailable to users during CI.
2. Move and force-push the tag in place instead:
   ```bash
   git push origin main
   git tag -f v1.4.5
   git push --force origin v1.4.5
   ```
   If mirroring to Gitee, force-push `main` and `--tags` (`sync-to-gitee.yml` also runs `git push --force --tags`).
3. If an individual platform job times out or fails in CI, rerun only failed jobs instead of recreating the tag or deleting the release:
   ```bash
   gh run rerun <run-id> --failed
   ```

## Notes

- Zero-downtime in-place replacement assumes GitHub Immutable Releases is disabled on the repository.
- macOS builds are currently unsigned in CI.
- Linux artifact filenames include `${arch}` so x64 and arm64 outputs do not collide in one release.
