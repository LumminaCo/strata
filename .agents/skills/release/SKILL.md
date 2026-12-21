---
name: release
description: >-
  Prepare and publish a Strata release. Use when the user invokes /release or
  asks to bump the version, cut a release branch, push, and create a release tag.
---

# Release Workflow

Automates validating the version, creating a `release/{tag-environment}` branch if a bump is needed, pushing, and tagging to trigger the GitHub Actions release workflow.

## Inputs

- **Version** (optional): bump level (`patch`, `minor`, `major`) or explicit semver (e.g., `0.9.0`). Defaults to a patch bump (`X.Y.(Z+1)`).
- **Environment** (optional): defaults to `production` when omitted.

## Environments

Only the environments listed below are defined. If the user requests an environment not listed here, stop and clarify before proceeding.

| Environment | Aliases | Suffix | Tag format | Branch format | Release behavior |
| --- | --- | --- | --- | --- | --- |
| `production` (default) | `prod`, omitted / none | *(none)* | `v<version>` (e.g., `v0.8.6`) | `release/v<version>` (e.g., `release/v0.8.6`) | Signed bundles published via `.github/workflows/release.yml` and `latest.json` updated. |

> For any future non-production environments added to this table, append `-<suffix>` to both the tag (`v<version>-<suffix>`) and branch (`release/v<version>-<suffix>`). In `.github/workflows/release.yml`, tags containing `-` build unsigned test bundles and skip publishing to `STRATA_RELEASE_REPOSITORY`.

## Steps

### 1. Sync `main` and tags

Ensure the working tree is clean, then sync `main` and fetch all tags:

```bash
git status --short
git checkout main
git pull --ff-only origin main
git fetch --tags
```

If there are uncommitted changes, stop and ask the user before proceeding.

### 2. Validate whether the version is already bumped

Inspect the current workspace version and the latest release tag:

- Workspace Cargo version: `Cargo.toml` (`[workspace.package].version`)
- Tauri config version: `apps/desktop/src-tauri/tauri.conf.json` (`version`)
- Latest tag: `git tag --sort=-v:refname | head -n 1`
- Commits since latest tag: `git log <latest-tag>..HEAD --oneline`

Check:
1. Verify `Cargo.toml` and `apps/desktop/src-tauri/tauri.conf.json` have the same version. If they differ, treat the version as not cleanly bumped and align both to the target version.
2. Check if the target tag for the resolved environment (from the **Environments** table, e.g., `v<current-version>` for `production`) already exists:
   - **Already bumped** (current version is greater than the latest tag, both files match, `Cargo.lock` matches, and the target tag does not exist): skip Step 3 and go directly to Step 4.
   - **Not bumped yet** (current version matches an existing tag, or user requested a new target version): proceed to Step 3.

### 3. Create `release/{tag-environment}` branch and bump version

Only run this step if the version is not bumped yet:

1. Compute the target version (default: increment patch of current version) and derive `<tag>` and `<branch>` from the **Environments** table (for `production`: `v<version>` and `release/v<version>`).
2. Create the release branch from `main`:
   ```bash
   git checkout -b "<branch>"
   ```
3. Update the version in:
   - `Cargo.toml` (`[workspace.package].version`)
   - `apps/desktop/src-tauri/tauri.conf.json` (`version`)
4. Sync `Cargo.lock` without upgrading external dependencies:
   ```bash
   cargo metadata --format-version 1 > /dev/null
   ```
   Inspect `git diff --stat` and `git diff Cargo.lock` to verify only workspace crate versions changed.
5. Stage and commit the bump:
   ```bash
   git add Cargo.toml Cargo.lock apps/desktop/src-tauri/tauri.conf.json
   git commit -m "chore: bump version to <version>"
   ```

### 4. Push and create the tag

1. Push the current branch (`<branch>` if created, or `main` if already bumped):
   ```bash
   git push -u origin HEAD
   ```
2. Create and push the release tag pointing to `HEAD`:
   ```bash
   git tag "<tag>"
   git push origin "<tag>"
   ```
3. Do **not** run `gh release create` manually. Pushing a `v*` tag automatically triggers `.github/workflows/release.yml` (`Bundles`), which builds, signs (for non-prerelease tags), and creates the GitHub release.

### 5. Verify

Confirm the `Bundles` workflow started for the new tag:

```bash
gh run list --workflow release.yml --limit 1 --json url,status,headBranch
```

Report:
- Branch pushed (and whether a version bump was performed or skipped)
- Commit SHA
- Tag created
- GitHub Actions release workflow URL
