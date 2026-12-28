# Heterogeneous Projects Guide

**Target audience**: Teams working with multi-language monorepos or projects with multiple build systems

---

## What is a Heterogeneous Project?

A **heterogeneous project** is a codebase that combines multiple programming languages, build systems, or technology stacks within a single repository. Common examples include:

- **Multi-language monorepos**: Java backend + TypeScript frontend + Python ML services
- **Multiple build systems**: Maven + npm + Gradle in one repo
- **Polyglot microservices**: Different services using different tech stacks
- **Legacy + modern**: Incrementally migrating from one stack to another

### Common Challenges

Traditional validation tools struggle with heterogeneous projects:

- **Inconsistent working directories**: Each subsystem expects to run from its own directory
- **Complex CI/CD**: Managing different build systems in workflows
- **Fragile validation**: Brittle `cd` commands that break easily

---

## Why vibe-validate for Heterogeneous Projects?

vibe-validate was designed with heterogeneous projects as a first-class use case:

### 1. **Git-Root-Relative Working Directories**

The `cwd` field lets you specify where each validation step runs, relative to your git repository root:

```yaml
validation:
  phases:
    - name: lint
      parallel: true
      steps:
        - name: lint-backend
          cwd: services/backend  # Runs from <git-root>/services/backend
          command: mvn checkstyle:check

        - name: lint-frontend
          cwd: services/frontend  # Runs from <git-root>/services/frontend
          command: npm run lint
```

**Benefits**:
- ✅ Consistent behavior regardless of where you invoke the command
- ✅ Works the same locally and in CI
- ✅ No brittle `cd` commands

### 2. **Parallel Execution Across Subsystems**

Run validation steps from different subsystems concurrently:

```yaml
phases:
  - name: test
    parallel: true  # All steps run simultaneously
    steps:
      - name: test-java-service
        cwd: services/user-api
        command: mvn test

      - name: test-node-service
        cwd: services/notification-api
        command: npm test

      - name: test-python-service
        cwd: services/ml-engine
        command: pytest
```

**Performance**: 3 independent test suites finish in the time of the slowest one, not the sum.

### 3. **One Set of Results**

Every step that passed is recorded, whatever its language, and does not run again on the same content. The content is the whole repository, not the directory of the step: after a change in the backend, the frontend steps run again too. To avoid that work, let the build tool skip what it has done (Gradle, Maven, Turborepo and others do), or run fewer steps while you work, with [suites](./skills/setting-up-projects/configuration-reference.md).

---

## Configuration Best Practices

### Use `cwd` Instead of `cd`

**Avoid**:
```yaml
steps:
  - name: test-backend
    command: cd services/backend && mvn test
```

**Better**:
```yaml
steps:
  - name: test-backend
    cwd: services/backend
    command: mvn test
```

**Why this matters**:
- `cd` and `&&` depend on the shell (Windows or Unix)
- vibe-validate checks that the directory is inside the repository

### Group by Logical Phase, Not Technology

Organize validation by *purpose* (lint, test, build), not by *technology* (Java steps, Node steps):

**Anti-pattern** (sequential, slow):
```yaml
phases:
  - name: java-validation
    steps:
      - { name: lint backend, cwd: backend, command: mvn checkstyle:check }
      - { name: test backend, cwd: backend, command: mvn test }

  - name: node-validation
    steps:
      - { name: lint frontend, cwd: frontend, command: npm run lint }
      - { name: test frontend, cwd: frontend, command: npm test }
```

**Better** (parallel, fast):
```yaml
phases:
  - name: lint
    parallel: true
    steps:
      - { name: lint backend, cwd: backend, command: mvn checkstyle:check }
      - { name: lint frontend, cwd: frontend, command: npm run lint }

  - name: test
    parallel: true
    steps:
      - { name: test backend, cwd: backend, command: mvn test }
      - { name: test frontend, cwd: frontend, command: npm test }
```

**Performance**: Linting completes when both finish (not sequentially).

### Be Explicit About Dependencies

If one subsystem depends on another being built first, use sequential phases:

```yaml
phases:
  - name: build
    steps:
      - name: build-shared-lib
        cwd: packages/shared
        command: npm run build

  - name: test  # Runs AFTER build phase completes
    parallel: true
    steps:
      - name: test-frontend
        cwd: packages/frontend
        command: npm test  # Uses built shared lib

      - name: test-backend
        cwd: packages/backend
        command: npm test  # Uses built shared lib
```

### Leverage Parallel Execution

Mark phases as `parallel: true` when steps are independent:

```yaml
phases:
  - name: static-analysis
    parallel: true  # All can run simultaneously
    steps:
      - { name: lint backend, cwd: backend, command: mvn checkstyle:check }
      - { name: lint frontend, cwd: frontend, command: npm run lint }
      - { name: lint mobile, cwd: mobile, command: swiftlint }
      - { name: lint docs, cwd: docs, command: markdownlint . }
```

**Rule of thumb**: If steps don't depend on each other's output, parallelize them.

---

## Using the `cwd` Field

### Path Resolution

All `cwd` paths are relative to your **git repository root**:

```yaml
# Git root: /Users/alice/projects/myapp
validation:
  phases:
    - name: test
      steps:
        - name: test-api
          cwd: services/api  # Resolves to: /Users/alice/projects/myapp/services/api
          command: npm test
```

**Important**: Paths are resolved the same way regardless of where you invoke `vv validate`:

```bash
# Both resolve cwd identically:
cd /Users/alice/projects/myapp && vv validate
cd /Users/alice/projects/myapp/services/api && vv validate
```

The directory must be inside the repository; otherwise the step does not run.

### Empty or Missing `cwd`

If `cwd` is not specified, the command runs in the directory of `vibe-validate.config.yaml`, usually the git root:

```yaml
steps:
  - name: lint-dev-tools
    # No cwd specified
    command: eslint packages/dev-tools/src/*.ts
```

### Path Normalization

vibe-validate normalizes paths automatically:

```yaml
# These are equivalent:
cwd: packages/api
cwd: ./packages/api
cwd: packages//api
cwd: packages/api/
```

---

## Cross-Platform Considerations

### Use Forward Slashes

Always use forward slashes (`/`) in `cwd` paths, even on Windows:

```yaml
# ✅ Cross-platform compatible
cwd: services/backend/api

# ❌ Windows-only (breaks on Unix)
cwd: services\backend\api
```

**Why**: vibe-validate normalizes paths internally, and forward slashes work everywhere.

### Avoid Platform-Specific Commands

Use cross-platform commands or provide alternatives:

```yaml
# ❌ Unix-only
command: rm -rf dist && npm run build

# ✅ Cross-platform (using npm scripts)
command: npm run clean && npm run build
```

**Best practice**: Put platform-specific logic in `package.json` scripts:

```json
{
  "scripts": {
    "clean": "rimraf dist",
    "build": "tsc"
  }
}
```

### Environment Variables

Set environment variables consistently:

```yaml
steps:
  - name: test-with-env
    cwd: services/api
    command: npm test
    env:
      NODE_ENV: test
      DATABASE_URL: sqlite::memory:
```

---

## CI

`vv generate-workflow` writes `.github/workflows/validate.yml`, with one job that runs `vibe-validate validate`. The job runs your phases and `cwd` settings as on your machine. It sets up Node.js only. For other languages, add their setup to the configuration and generate the workflow again:

<!-- config:partial -->
```yaml
ci:
  setupSteps:
    - uses: actions/setup-java@v4
      with:
        distribution: temurin
        java-version: '21'
```

`vv generate-workflow --dry-run` shows the result without writing it. If the workflow needs more than this, write it yourself and set `ci.disableWorkflowCheck: true`, so that `vv doctor` does not compare them.

---

## Complete Example: Multi-Language Monorepo

Here's a real-world configuration for a project with Java, TypeScript, and Python:

```yaml
# vibe-validate.config.yaml
validation:
  phases:
    # Phase 1: Linting (parallel across all languages)
    - name: lint
      parallel: true
      steps:
        - name: lint-java-backend
          cwd: services/user-api
          command: mvn checkstyle:check

        - name: lint-node-frontend
          cwd: apps/web
          command: npm run lint

        - name: lint-python-ml
          cwd: services/ml-engine
          command: pylint src/

    # Phase 2: Type checking (parallel)
    - name: typecheck
      parallel: true
      steps:
        - name: typecheck-typescript
          cwd: apps/web
          command: tsc --noEmit

        - name: typecheck-python
          cwd: services/ml-engine
          command: mypy src/

    # Phase 3: Build (sequential - dependencies matter)
    - name: build
      steps:
        - name: build-shared-types
          cwd: packages/shared-types
          command: npm run build

        - name: build-frontend
          cwd: apps/web
          command: npm run build

        - name: build-backend
          cwd: services/user-api
          command: mvn package -DskipTests

    # Phase 4: Testing (parallel - independent test suites)
    - name: test
      parallel: true
      steps:
        - name: test-frontend
          cwd: apps/web
          command: npm test

        - name: test-backend
          cwd: services/user-api
          command: mvn test

        - name: test-ml-engine
          cwd: services/ml-engine
          command: pytest --cov=src
```

### Directory Structure

```
my-monorepo/
├── services/
│   ├── user-api/          (Java + Maven)
│   │   ├── pom.xml
│   │   └── src/
│   └── ml-engine/         (Python + Poetry)
│       ├── pyproject.toml
│       └── src/
├── apps/
│   └── web/               (TypeScript + npm)
│       ├── package.json
│       └── src/
├── packages/
│   └── shared-types/      (TypeScript)
│       ├── package.json
│       └── src/
└── vibe-validate.config.yaml
```

### Usage

```bash
# Run full validation (from any directory)
vv validate

# Run ad-hoc command in specific subsystem
vv run --cwd services/user-api "mvn verify"

# Generate CI workflow (.github/workflows/validate.yml)
vv generate-workflow
```

---

## Common Patterns

### Pattern 1: Monorepo with Shared Dependencies

```yaml
phases:
  - name: install
    steps:
      - name: install-root
        command: npm install

  - name: build
    steps:
      - name: build-shared
        cwd: packages/shared
        command: npm run build

  - name: test
    parallel: true
    steps:
      - { name: test app-a, cwd: packages/app-a, command: npm test }
      - { name: test app-b, cwd: packages/app-b, command: npm test }
```

### Pattern 2: Backend + Frontend + Mobile

```yaml
phases:
  - name: lint
    parallel: true
    steps:
      - { name: lint backend, cwd: backend, command: mvn checkstyle:check }
      - { name: lint frontend, cwd: frontend, command: npm run lint }
      - { name: lint mobile-ios, cwd: mobile-ios, command: swiftlint }

  - name: test
    parallel: true
    steps:
      - { name: test backend, cwd: backend, command: mvn test }
      - { name: test frontend, cwd: frontend, command: npm test }
      - { name: test mobile-ios, cwd: mobile-ios, command: swift test }
```

### Pattern 3: Microservices

```yaml
phases:
  - name: test
    parallel: true
    steps:
      - { name: test auth, cwd: services/auth, command: go test ./... }
      - { name: test users, cwd: services/users, command: cargo test }
      - { name: test payments, cwd: services/payments, command: npm test }
      - { name: test notifications, cwd: services/notifications, command: pytest }
```

### Pattern 4: Incremental Migration

```yaml
phases:
  - name: test
    parallel: true
    steps:
      # Legacy Java monolith
      - name: test-legacy
        cwd: legacy
        command: ant test

      # New microservices (being extracted)
      - { name: test new-auth, cwd: services/new-auth, command: npm test }
      - { name: test new-api, cwd: services/new-api, command: npm test }
```

---

## Troubleshooting

### Issue: "must be within git repository"

**Error**:
```
Invalid cwd: "../../other-repo/service" - must be within git repository
```

**Cause**: `cwd` path contains `..` that resolves outside the git root.

**Fix**: Use paths relative to git root only:
```yaml
# ❌ Bad
cwd: ../../other-repo/service

# ✅ Good
cwd: services/my-service
```

### Issue: "Not in a git repository"

**Error**:
```
Error: Not in a git repository
```

**Cause**: vibe-validate requires a git repository to function.

**Fix**: Initialize git if not already done:
```bash
git init
```

### Issue: Command not found

**Error**:
```
Error: command not found: mvn
```

**Cause**: Build tool not in PATH, or wrong tool for subsystem.

**Fix**: Ensure the command exists in the specified directory:
```bash
# Test command manually
cd services/backend
mvn --version
```

### Issue: Steps run again without a change

See [Steps run again although nothing changed](./troubleshooting.md#steps-run-again-although-nothing-changed).

### Issue: GitHub Actions workflow out of sync

**Symptom**: `vibe-validate doctor` reports "Workflow is out of sync".

**Diagnosis steps**:

1. **Try regenerating the workflow**:
   ```bash
   vv generate-workflow
   ```

2. **Compare the generated workflow with your current one**:
   ```bash
   git diff .github/workflows/validate.yml
   ```

3. **Determine if auto-generation works for your project**:

**Case A: Generated workflow works** (simple Node.js/TypeScript project):
```bash
# Accept the generated workflow
git add .github/workflows/validate.yml
git commit -m "chore: Regenerate workflow"
```

**Case B: Your workflow needs more than vibe-validate generates**

For other languages, first try `ci.setupSteps`, see [CI](#ci). If that is not enough, for example because you need several jobs or another CI provider, keep your own workflow and turn the comparison off:

<!-- config:partial -->
```yaml
ci:
  disableWorkflowCheck: true
```

---

## Advanced Topics

### Using `vv run` for Ad-Hoc Commands

The `vv run` command supports `--cwd` flag for one-off executions:

```bash
# Run command in specific subsystem with caching
vv run --cwd services/backend "mvn verify"

# Benefits:
# - Cached if content unchanged
# - LLM-optimized error output
# - Consistent working directory
```

### Environment Variables per Subsystem

```yaml
steps:
  - name: test-backend
    cwd: services/backend
    command: mvn test
    env:
      SPRING_PROFILES_ACTIVE: test
      DATABASE_URL: jdbc:h2:mem:test

  - name: test-frontend
    cwd: apps/web
    command: npm test
    env:
      NODE_ENV: test
      API_URL: http://localhost:3000
```

### Conditional Steps with Shell Logic

```yaml
steps:
  - name: test-if-changed
    cwd: services/api
    command: |
      if git diff --quiet HEAD^ HEAD -- .; then
        echo "No changes detected, skipping tests"
      else
        npm test
      fi
```

**Warning**: a step that skips its tests like this still counts as passed, and the pass is recorded. The recorded pass cannot see that `HEAD^` decided it.

### Docker-Based Validation

```yaml
steps:
  - name: test-in-container
    cwd: services/java-api
    command: docker run --rm -v $(pwd):/app maven:3.9 mvn test
```

**Warning**: Docker adds overhead - consider native tools when possible.

---

## Further Reading

- [Configuration Reference](./skills/setting-up-projects/configuration-reference.md) - Complete `cwd` field documentation
- [CLI Reference](./skills/vibe-validate/cli-reference.md) - `--cwd` flag usage
- [Workflow Generation](./skills/vibe-validate/cli-reference.md#generate-workflow) - GitHub Actions integration
- [Caching](./caching-internals.md) - What a recorded pass depends on

---

## Template Configuration

Start with the `minimal` template and customize for your multi-language setup:

```bash
vv init --template minimal
```

See the [config templates guide](https://github.com/jdutton/vibe-validate/blob/main/packages/cli/config-templates/README.md) for available templates.

---

**Questions or feedback?** [Open an issue](https://github.com/jdutton/vibe-validate/issues) or contribute improvements!
