# Automated Publishing and GitHub Releases

This document describes the automated publishing workflow for vibe-validate packages to npm and GitHub releases.

## Overview

The automated publishing system uses GitHub Actions to:
- Publish all 8 packages to npm when a version tag is pushed
- Create GitHub releases with CHANGELOG content (stable versions only)
- Finish a partial publish when the job is re-run
- Support both RC (pre-release) and stable release workflows

### Key Features

- **No npm token**: CI signs in with npm trusted publishing, so nothing expires
- **Resumable**: stops at the first failure; a re-run publishes only what is missing
- **Semver-Aware**: RC versions use `@next`, stable updates both `@latest` and `@next` (if newer)
- **CHANGELOG-Driven**: Extracts release notes automatically from CHANGELOG.md
- **Transparent**: Clear logging, error reporting, and GitHub summaries

## How It Works

### Workflow Trigger

The workflow triggers automatically when a version tag matching `v*.*.*` is pushed to the repository:

```bash
git tag v0.17.6-rc.1
git push origin v0.17.6-rc.1
```

### Publishing Behavior

#### RC Versions (e.g., `v0.17.6-rc.1`)
- ✅ Publish to npm with `@next` tag
- ❌ NO GitHub release creation
- **Use Case**: Testing releases before stable version

**Example:**
```bash
npm install vibe-validate@next
# Or specific version
npm install vibe-validate@0.17.6-rc.1
```

#### Stable Versions (e.g., `v0.17.6`)
- ✅ Publish to npm with `@latest` tag
- ✅ Move `@next` too where the stable version is newer (needs the dist-tag permission below; otherwise the log prints the commands)
- ✅ Create GitHub release with CHANGELOG content
- **Use Case**: Production-ready releases

**Example:**
```bash
npm install vibe-validate
# Or explicit
npm install vibe-validate@latest
```

### Publishing Phases

**Phase 1: Publish with Primary Tag**
1. Validate version consistency across all packages
2. Build all packages
3. Run pre-publish checks
4. Publish 8 packages in dependency order:
   - utils → config → extractors → git → core → history → cli → vibe-validate
   - Refuses to start if npm cannot be read, or if a newer release already holds the tag

**Phase 2: Update @next Tag** (stable only, if needed)
1. Query current `@next` version from npm
2. Compare using semver: `stable > current_next`
3. If newer: move `@next`
4. If not newer: skip (prevents downgrade)
5. If npm refuses: warn and print the commands; the release itself is already out

**Phase 3: Create GitHub Release** (stable only)
1. Extract version section from CHANGELOG.md
2. Create release with extracted content
3. Link to tag

## Setup Instructions

### Step 1: Register the publish job with npm

CI has no npm token. npm trades the job's GitHub identity for a short-lived credential, one package
at a time ([trusted publishing](https://docs.npmjs.com/trusted-publishers/)). A maintainer registers
the job once per package, with npm 11.15.0 or later, `npm login` and a second factor:

```bash
npm trust github <package> --file publish.yml --repo jdutton/vibe-validate --allow-publish --yes

# Show what npm has
npm trust list <package>
```

Tick "skip for 5 minutes" on npm's second-factor page and the other packages go through without asking.

- **Do it just before a release.** A registration that has not published within 2 days expires; delete it and add it again.
- **npm does not check the names when you save them.** Renaming `publish.yml` breaks publishing.
- **A new package** must be published once by hand before it can be registered.

### Step 2: Let the job move `@next` (optional)

On npmjs.com, open each package's settings and select **Allow npm dist-tag** for its trusted
publisher. Without it a stable release still publishes, and the log prints the
`npm dist-tag add` commands to run by hand.

### Step 3: Verify Setup

Test with an RC version before using for stable releases:

```bash
# Bump to RC version
pnpm bump-version 0.17.6-rc.1

# Update CHANGELOG.md
## [0.17.6-rc.1] - 2025-12-15
### Testing
- Test automated publishing workflow

# Commit and tag
git add -A
git commit -m "test: RC automated publishing"
git tag v0.17.6-rc.1
git push origin main v0.17.6-rc.1

# Monitor workflow
# Visit: https://github.com/jdutton/vibe-validate/actions

# Verify publish
npm view vibe-validate@next version
# Should show: 0.17.6-rc.1
```

## Release Process

### For RC (Pre-Release) Versions

**Use Case**: Testing before stable release

**CHANGELOG Note**: RC versions do NOT need CHANGELOG entries. Keep changes under `## [Unreleased]` section until ready for stable release. The workflow skips CHANGELOG extraction for RCs.

**Branch Note**: RC versions can be published from feature branches for testing. No need to merge to main first.

```bash
# 1. Bump version to RC
pnpm bump-version 0.17.6-rc.1

# 2. NO CHANGELOG update needed
# Changes should already be under ## [Unreleased] section
# (CHANGELOG extraction is skipped for RC versions)

# 3. Commit
git add -A
git commit -m "chore: Prepare v0.17.6-rc.1"

# 4. Tag and push
git tag v0.17.6-rc.1
# Can push from feature branch for testing:
git push origin <current-branch> v0.17.6-rc.1
# Or from main:
git push origin main v0.17.6-rc.1

# 5. Monitor workflow
# Visit: https://github.com/jdutton/vibe-validate/actions

# 6. Verify
npm view vibe-validate@next version
npm view @vibe-validate/cli@next version
```

### For Stable Versions

**Use Case**: Production release

```bash
# 1. Bump version to stable
pnpm bump-version 0.17.6

# 2. Update CHANGELOG.md
# Move "Unreleased" section to:
## [0.17.6] - YYYY-MM-DD
### Bug Fixes
- Fix description

### Features
- Feature description

# 3. Commit
git add -A
git commit -m "chore: Release v0.17.6"

# 4. Tag and push
git tag v0.17.6
git push origin main v0.17.6

# 5. Monitor workflow
# Visit: https://github.com/jdutton/vibe-validate/actions

# 6. Verify
npm view vibe-validate@latest version
npm view vibe-validate@next version  # Should also be 0.17.6 if newer
# Visit: https://github.com/jdutton/vibe-validate/releases
```

## Troubleshooting

### Scenario 1: Version Mismatch Detected

**Error**: `validate-version.js` detects mismatched versions across packages

**Cause**: Packages not synchronized (forgot to run `pnpm bump-version`)

**Recovery**:
```bash
# Fix versions
pnpm bump-version 0.17.6

# Commit fix
git add -A && git commit -m "chore: Fix version to 0.17.6"

# Delete old tag
git tag -d v0.17.6
git push origin :refs/tags/v0.17.6

# Recreate tag
git tag v0.17.6
git push origin main v0.17.6
```

### Scenario 2: CHANGELOG Section Missing

**Error**: `extract-changelog.js` can't find version in CHANGELOG.md

**Cause**: Forgot to update CHANGELOG.md before tagging

**Recovery**:
```bash
# Update CHANGELOG.md
vim CHANGELOG.md
# Add: ## [0.17.6] - 2025-12-15

# Commit
git add CHANGELOG.md && git commit -m "docs: Add v0.17.6 to CHANGELOG"

# Delete old tag
git tag -d v0.17.6
git push origin :refs/tags/v0.17.6

# Recreate tag
git tag v0.17.6
git push origin main v0.17.6
```

### Scenario 3: Publish Fails Mid-Way

**Error**: Package 5 of 8 fails to publish

The job stops there and lists what is on npm and what is not. Fix the cause, then re-run the job: it
publishes only what is missing. If npm says a version already exists, wait a few minutes for its
registry to catch up and re-run.

### Scenario 4: npm Refuses the Sign-in

**Error**: `ENEEDAUTH` in the "Publish packages" step

npm's reason is on the `oidc` lines of that step's log. Usual causes: the package has no trusted
publisher, its registration expired unused, or the repository or workflow file name does not match.
Check with `npm trust list <package>`, register it again (Step 1), then re-run the job.

## Manual Fallback

If automation fails completely, use manual publishing:

```bash
# Ensure versions are correct
pnpm bump-version 0.17.6

# Build packages
pnpm -r build

# Run pre-publish checks
pnpm pre-publish

# Publish manually, after npm login
pnpm publish:all 0.17.6

# Create GitHub release manually
gh release create v0.17.6 --title "Release v0.17.6" --notes "$(tsx packages/dev-tools/src/extract-changelog.ts 0.17.6 && cat .changelog-release.md)"
```

See [docs/publishing.md](./publishing.md) for detailed manual procedures.

## Security Considerations

### No stored npm credential

The repository holds no npm token. Only `publish.yml` in this repository can publish, with a
credential npm issues for that one job.

### npm Provenance

The workflow publishes with `--provenance`, which:
- Links published packages to GitHub Actions workflow
- Provides supply chain transparency
- Creates verifiable build attestation
- Helps users verify package authenticity

Verify provenance:
```bash
npm view vibe-validate --json | jq .dist.attestations
```

### Workflow Permissions

The workflow uses minimal permissions:
- `contents: write` - Required for creating GitHub releases
- `id-token: write` - Required for trusted publishing and provenance
- No other permissions granted

## Monitoring

### GitHub Actions

Monitor workflow runs:
- https://github.com/jdutton/vibe-validate/actions/workflows/publish.yml

### npm Registry

Verify published packages:
```bash
# Check latest
npm view vibe-validate@latest version

# Check next (RC)
npm view vibe-validate@next version

# Check specific version
npm view vibe-validate@0.17.6

# Check all versions
npm view vibe-validate versions
```

### GitHub Releases

View releases:
- https://github.com/jdutton/vibe-validate/releases

## FAQs

### Q: Can I publish RC after stable?

**A:** Yes! The semver comparison ensures `@next` won't downgrade. If you publish `0.17.6` (stable) then `0.18.0-rc.1` (RC), the RC will become the new `@next` because `0.18.0-rc.1` > `0.17.6`.

### Q: What happens if I push the wrong tag?

**A:** Delete the tag immediately:
```bash
git tag -d v0.17.6
git push origin :refs/tags/v0.17.6
```

The workflow will fail early (before publishing) if versions don't match, CHANGELOG is missing, or validation fails.

### Q: Can I re-run a failed workflow?

**A:** Yes. It skips every package already on npm at that version and publishes the rest. It uses the workflow file stored at the tag, so a fix to the workflow needs a tag on a commit that has it.

### Q: How do I test the workflow without publishing?

**A:** The publishing tools support dry-run mode:
```bash
pnpm publish:all 0.17.6 --dry-run
```

This asks npm what it already has and lists what would be published.

## Related Documentation

- [Publishing Manual Fallback](./publishing.md) - Manual publishing procedures
- [Release Workflow](./release-workflow.md) - Overall release process
- [CHANGELOG Format](../../CHANGELOG.md) - Keep a Changelog format

## Support

If you encounter issues:

1. Check workflow logs: https://github.com/jdutton/vibe-validate/actions
2. Read what npm trusts: `npm trust list <package>`
3. Review this documentation
4. File an issue: https://github.com/jdutton/vibe-validate/issues
