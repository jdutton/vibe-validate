/**
 * The three `runScope` migration recipes (spec 2.19), verbatim
 *
 * The `runScope` startup error and the migration guide print them, and tests
 * load each through the real loader. Edit them only together with the spec.
 */

/** Recipe 1, replaces `runScope: ci`. */
export const RUNSCOPE_RECIPE_CI = `# Recipe 1, replaces runScope: ci. CI-only steps get suites: [full]; all others stay untagged.
# Selects default = lint, unit tests; full = those plus private feed audit.
# ci.suite feeds generate-workflow and doctor only; a hand-written CI job runs: vv validate --suite full
validation:
  suites: { default: {}, full: { includes: [default], optIn: true } }
  phases:
    - name: Checks
      parallel: true
      steps:
        - { name: lint, command: npm run lint }
        - { name: unit tests, command: npm test }
        - { name: private feed audit, command: npm run audit:private, suites: [full] }
hooks: { preCommit: { suite: default } }
ci: { suite: full }
`;

/** Recipe 2, replaces `runScope: local`. */
export const RUNSCOPE_RECIPE_LOCAL = `# Recipe 2, replaces runScope: local. Steps that ran everywhere get suites: [shared]; local-only steps
# stay untagged; optional CI-only steps get suites: [full].
# Selects default = lint, unit tests, local e2e; full = lint, unit tests, private feed audit.
validation:
  suites: { shared: {}, default: { includes: [shared] }, full: { includes: [shared], optIn: true } }
  phases:
    - name: Checks
      parallel: true
      steps:
        - { name: lint, command: npm run lint, suites: [shared] }
        - { name: unit tests, command: npm test, suites: [shared] }
        - { name: local e2e, command: npm run e2e:local }
        - { name: private feed audit, command: npm run audit:private, suites: [full] }
hooks: { preCommit: { suite: default } }
ci: { suite: full }
`;

/** Recipe 3, two tiers: a commit set and everything else in `default`. */
export const RUNSCOPE_RECIPE_TWO_TIERS = `# Recipe 3, two tiers: the commit set is tagged commit; the rest runs in default, locally and in CI.
# Selects commit = build, typecheck, lint, duplication, unit tests; default = all eight.
validation:
  suites: { commit: {}, default: { includes: [commit] } }
  phases:
    - name: Build
      steps:
        - { name: build, command: pnpm build, suites: [commit] }
    - name: Checks
      parallel: true
      steps:
        - { name: typecheck, command: pnpm typecheck, suites: [commit], needs: [build] }
        - { name: lint, command: pnpm lint, suites: [commit] }
        - { name: duplication, command: pnpm duplication-check, suites: [commit] }
        - { name: unit tests, command: pnpm test:unit, suites: [commit], needs: [build] }
        - { name: knip, command: pnpm knip }
        - { name: repo structure, command: pnpm validate-structure }
        - { name: integration, command: pnpm test:integration, needs: [build] }
hooks: { preCommit: { suite: commit } }
ci: { suite: default }
`;

/** All three recipes, in spec order. */
export const RUNSCOPE_RECIPES: readonly string[] = [
  RUNSCOPE_RECIPE_CI,
  RUNSCOPE_RECIPE_LOCAL,
  RUNSCOPE_RECIPE_TWO_TIERS,
];

/** Where the migration guide lives (written with the 0.21 docs). */
export const MIGRATION_DOCS_URL = 'https://github.com/jdutton/vibe-validate/blob/main/docs/migration-0.21.md';
