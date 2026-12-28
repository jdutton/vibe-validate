# vibe-validate Configuration Templates

Starting points for `vibe-validate.config.yaml`.

| Template | For | Steps |
|----------|-----|-------|
| [minimal.yaml](./minimal.yaml) | Any language, or your own setup | tests |
| [typescript-library.yaml](./typescript-library.yaml) | npm packages, shared libraries | type check and lint in parallel, tests, build |
| [typescript-nodejs.yaml](./typescript-nodejs.yaml) | Services, APIs, CLI tools | type check and lint in parallel, unit and integration tests in parallel, build |
| [typescript-react.yaml](./typescript-react.yaml) | React and Next.js apps | type check and lint in parallel, unit and component tests in parallel, build |

## Using These Templates

```bash
npx vibe-validate init --template typescript-nodejs
```

This writes the file with the main branch and remote of your repository, and with the schema of your version. Without `--template` you get `minimal`.

Then:

1. Compare the commands with the scripts in your `package.json`. The template does not know them.
2. Check the file: `npx vibe-validate config --validate`
3. Run it: `npx vibe-validate validate`

All templates turn on secret scanning in the pre-commit hook. The comments in the file say which scanner to install.

Without a `package.json` at the top of the repository, `pre-commit` skips the dependency lock check. To check the lock file of another language, set `ci.dependencyLockCheck.command`, for example to `uv lock --check`. If your `package.json` names dependencies and you have no lock file on purpose, set `ci.dependencyLockCheck.runOn: disabled`.

## Customize it

**One tool per step.** A step is what vv skips, repeats and reports. `npm run lint && npm test` in one step hides which part failed and always repeats both.

**Quick phases first.** Phases run in order, and by default the first failure ends the run.

**`parallel: true`** for steps that do not depend on each other and do not write the same files.

**Suites**, when the whole set is too slow for each commit. Tag the quick steps, and let the hook run only those:

<!-- config:example -->
```yaml
validation:
  suites:
    commit: {}
    default: { includes: [commit] }
  phases:
    - name: Checks
      parallel: true
      steps:
        - name: TypeScript
          command: npx tsc --noEmit
          suites: [commit]
        - name: ESLint
          command: npx eslint .
          suites: [commit]
    - name: Testing
      steps:
        - name: Integration Tests
          command: npm run test:integration

hooks:
  preCommit:
    suite: commit
```

All keys: [Configuration Reference](../../../docs/skills/setting-up-projects/configuration-reference.md). First steps with vibe-validate: [Getting Started](../../../docs/getting-started.md).

## Contributing a template

1. Name it `{framework}-{type}.yaml`.
2. Start with a comment that says what it is for, and include the `$schema` line.
3. Explain what a reader has to decide or install, and list the npm scripts it expects.
4. Add it to the table above and to the tests.
