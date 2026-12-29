---
name: authoring-extractors
description: Use when validation fails but no errors are extracted, or when
  writing a custom error extractor for a tool vibe-validate does not recognize.
  Covers built-in extractors, local plugins, and vv create-extractor.
---

# authoring-extractors

## When to use

The step fails as it should, but the errors you get are missing or poor:

- `vv state` shows a failed step with `extraction.totalErrors: 0`, or `extractor: generic`.
- The raw output contains clear errors that are not in `extraction.errors`.
- Errors have no file or line, or the wrong ones.
- You use a tool that vibe-validate does not know.

If the error list is right, see `vibe-validate:vv-validate-dev-loop` instead.

## How extraction works

When a step fails, vv hands its output to an extractor, which turns it into a short list of errors:

```yaml
extraction:
  summary: 2 type error(s), 0 warning(s)
  totalErrors: 2
  errors:
    - file: src/index.ts
      line: 42
      column: 5
      code: TS2322
      message: "Type 'string' is not assignable to type 'number'"
```

**The extractor is chosen by the output alone.** Each extractor looks at the output and returns a confidence from 0 to 100. The most confident one that finds errors is used, else `generic`. The name and the command of the step play no part, and there is no setting that assigns an extractor to a step.

Built-in extractors: `typescript`, `eslint`, `vitest`, `jest`, `jasmine`, `mocha`, `ava`, `tap`, `playwright`, `junit`, `pytest`, `maven-compiler`, `maven-surefire`, `maven-checkstyle`, and `generic` as the fallback. `generic` drops colors and noise and keeps lines that look like errors. Details: https://github.com/jdutton/vibe-validate/blob/main/docs/error-extractors-guide.md

## Find out what is wrong

1. **See which extractor was used.** `vv state`, then `extraction.metadata.detection.extractor` of the failed step.

2. **Read the raw output.** The result YAML of the failed run lists `outputFiles` for the step (`stdout`, `stderr`, `combined`). Or run the command yourself.

3. **Decide:**

| Raw output | Do this |
|------------|---------|
| Contains no error text | Fix the command. No extractor can help |
| Uses a reporter without file and line | Change the flags of the tool, for example `--reporter=default` or `--format=stylish`. This is easier than an extractor |
| Comes from several tools in one step | Split the step. One extractor handles the whole output |
| Is from a built-in tool, but was read wrongly | The format may be new. Report it with a sample: https://github.com/jdutton/vibe-validate/issues |
| Is clear, and from a tool that is not built in | Write a plugin |

## Write a local plugin

A plugin is one JavaScript file in the folder `vibe-validate-local-plugins/`, next to `vibe-validate.config.yaml`. It is loaded without any configuration.

`vibe-validate-local-plugins/gradle.mjs`:

```javascript
const ERROR_LINE = /^(.+?):(\d+): error: (.+)$/;

export default {
  metadata: { name: 'gradle', version: '1.0.0', description: 'Gradle compile errors' },
  priority: 90,

  detect(output) {
    const matches = output.includes('> Task :') && output.includes('FAILURE: Build failed');
    return matches
      ? { confidence: 95, patterns: ['> Task :', 'FAILURE: Build failed'], reason: 'Gradle failure' }
      : { confidence: 0, patterns: [], reason: 'not Gradle' };
  },

  extract(output) {
    const errors = output.split('\n').flatMap((line) => {
      const match = ERROR_LINE.exec(line);
      return match ? [{ file: match[1], line: Number(match[2]), message: match[3] }] : [];
    });
    return { summary: `${errors.length} Gradle error(s)`, totalErrors: errors.length, errors };
  },

  samples: [],
};
```

All five parts are required: `metadata` (name, version, description), `priority`, `detect`, `extract` and `samples`, which may be empty.

**What vv loads**

- Files that end in `.js` or `.mjs`, directly in that folder. Not subfolders, not TypeScript, and not a `vibe-validate-plugin-*` folder elsewhere. Use `.mjs` unless your `package.json` says `"type": "module"`.
- For `vv validate` and `vv pre-commit`. `vv run` and `vv watch-pr` use the built-in extractors only.
- The file must be in git or be built before validation, also in CI.

A file that cannot be loaded gives a warning with the reason, and the run goes on without it.

**Plugins run with full access to your system.** They are not sandboxed, and the `extractors` settings `trust`, `disable` and `external` have no effect at present. Review a plugin as you review any other code you run. By convention an extractor only works on the text it is given: no files, network or processes.

### `detect`

| Confidence | Use for |
|------------|---------|
| 90 or more | Text that only this tool prints |
| 60 to 89 | Probably this tool |
| below 40 | Never selected |
| 0 | Everything else |

Require two distinctive strings rather than one common word: an extractor that claims every output with "error" in it takes over the steps of others. If two extractors are equally sure, the higher `priority` wins. `generic` has a confidence of 50, so stay above it.

### `extract`

Return:

- `summary`: one line.
- `totalErrors`: how many errors the tool reported.
- `errors`: the first ten or so, each with `message` and, if known, `file`, `line`, `column`, `code` and `severity`.
- `guidance` and `errorSummary`: optional text.

Tips:

- Work line by line with a pattern anchored at `^`. For errors that span lines, keep the current error in a variable and add lines until the next one starts.
- Expect Windows line ends and paths, and both output streams mixed.
- Return an empty list for empty input; do not throw.

### Try it

```bash
vv validate   # the failed step always runs again, so you see each change at once
vv state      # detection.extractor should be your plugin, totalErrors above 0
```

Keep the output of a real failure in a file and test the plugin against it. That is faster than running the tool. Also test that `detect` returns 0 for the output of another tool.

## Larger plugins: `vv create-extractor`

For a plugin in TypeScript with tests, let vv create the project:

```bash
vv create-extractor gradle \
  --description "Extracts Gradle build errors" \
  --author "Your Name <you@example.com>" \
  --detection-pattern "FAILURE: Build failed"
```

It asks for what you leave out. Without a terminal, as in an agent, give all three options. `--dry-run` lists the files first.

The result is a folder `vibe-validate-plugin-gradle/`. Then:

1. Put real output of the tool in `samples/sample-error.txt`.
2. Edit `detect()` and `extract()` in `index.ts`. The generated `detect()` answers 70 when it finds the pattern; raise it for text that is really distinctive, and lower it for a common word.
3. In that folder, install, build and test: `npm install`, `npm run build`, `npm test`.
4. vv does not find the folder by itself. Add one file, `vibe-validate-local-plugins/gradle.mjs`:

   ```javascript
   export { default } from '../vibe-validate-plugin-gradle/dist/index.js';
   ```

`dist` must exist wherever validation runs, so commit it or build it first in CI.

`@vibe-validate/extractors/testing` has assertion helpers for such tests, for example `expectDetection` and `expectExtractionResult`.

A plugin published to npm works the same way: install it and re-export it from a file in `vibe-validate-local-plugins/`.

## Problems

| You see | Cause |
|---------|-------|
| The plugin is never used, no warning | The file is in a subfolder, has another extension, or `detect` returns less than another extractor |
| `Some plugins failed to load` | The message names the missing part. "Unexpected token 'export'" means that a `.js` file is read as CommonJS: name it `.mjs` |
| The plugin is detected, but `generic` was used | `extract` returned no errors, or threw. Compare its pattern with the raw output, character by character |
| Only the first error is found | The pattern is applied once to the whole output instead of per line |

## See also

- `vibe-validate:vv-validate-dev-loop` for reading extracted errors in the daily loop.
- `vibe-validate:setting-up-projects` for steps and phases.
- Internals: https://github.com/jdutton/vibe-validate/blob/main/docs/extractor-plugin-architecture.md
