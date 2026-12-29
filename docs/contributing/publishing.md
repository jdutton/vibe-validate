# Publishing Guide

> ⚠️ **IMPORTANT**: vibe-validate now uses **automated publishing** via GitHub Actions. Manual publishing procedures below are for fallback/recovery only.
>
> **For normal releases, see [Automated Publishing Guide](./automated-publishing.md)**

## Overview

vibe-validate is a monorepo with 8 interdependent packages. They MUST be published together in dependency order.

**Normal Release Process**: Push a version tag (e.g., `v0.17.6`) and GitHub Actions automatically publishes to npm and creates releases. See [automated-publishing.md](./automated-publishing.md) for details.

**This Document**: Manual fallback procedures if automation fails.

## Manual Publishing (Fallback Only)

**Use this only if automated publishing fails.**

```bash
# Ensure versions are correct
pnpm bump-version <version>

# Build all packages
pnpm -r build

# Run pre-publish checks
pnpm pre-publish

# Publish all packages (after npm login)
pnpm publish:all <version>
```

The `publish:all` script auto-determines npm tag from version:
- `X.Y.Z` → `latest`
- any pre-release, such as `X.Y.Z-rc.N` → `next`

## Dependency Order

The order is `PUBLISHED_PACKAGES` in `packages/dev-tools/src/package-lists.ts`; a test checks it against the packages' own dependencies.

## Manual Recovery

If the publish stops partway, run it again: it skips what is already on npm and publishes the rest.

```bash
pnpm publish:all <version>
```
