# @vibe-validate/extractors

Turns the output of development tools into short, structured error lists for LLMs and people.

## Features

- **Recognizes the tool** from its output
- **Structured errors**: file, line, column and message, the first ten of them
- **Guidance** for known kinds of errors
- **Plugins** for tools that are not built in

## Supported tools

- **Test frameworks**: Vitest, Jest, Mocha, Jasmine, AVA, Playwright, pytest, TAP (tape, node-tap), JUnit XML
- **Compilers and linters**: TypeScript (`tsc`), ESLint
- **Maven**: compiler, Surefire, Checkstyle
- **Everything else**: a generic extractor that keeps the lines that look like errors

## Installation

```bash
npm install @vibe-validate/extractors
```

## Usage

```typescript
import { autoDetectAndExtract } from '@vibe-validate/extractors';

const output = "src/index.ts(42,5): error TS2322: Type 'string' is not assignable to type 'number'.";
const result = autoDetectAndExtract(output, 1);

console.log(result.summary);
console.log(result.metadata?.detection?.extractor); // typescript
for (const error of result.errors) {
  console.log(`${error.file}:${error.line} ${error.message}`);
}
```

Pass the exit code of the command as the second argument if you have it: it tells a failed run from a passed one. If you have both streams, pass `{ stdout, stderr, combined }` instead of a string.

### One extractor directly

Each built-in extractor is exported as a plugin object, for example `typescriptPlugin`, `eslintPlugin`, `vitestPlugin` or `genericPlugin`:

```typescript
import { jestPlugin } from '@vibe-validate/extractors';

const output = 'PASS test/a.test.js';
const { confidence } = jestPlugin.detect(output); // 0 to 100
const result = jestPlugin.extract(output);
console.log(confidence, result.totalErrors);
```

### Helpers

```typescript
import { stripAnsiCodes, extractErrorLines } from '@vibe-validate/extractors';

console.log(stripAnsiCodes('\u001B[31mred\u001B[0m')); // red
console.log(extractErrorLines('ok\nError: something broke\nok'));
```

## Result

| Field | Meaning |
|-------|---------|
| `summary` | One line |
| `totalErrors` | How many errors were found |
| `errors` | The first ten: `message`, and where known `file`, `line`, `column`, `code`, `severity` |
| `guidance` | Optional advice |
| `errorSummary` | Optional formatted text |
| `metadata` | Which extractor was used (`detection`), and how sure it is |

The package publishes this shape as `error-extractor-result.schema.json`, and the matching Zod schema as `ErrorExtractorResultSchema`.

## Write your own

See the [authoring-extractors skill](../../docs/skills/authoring-extractors/SKILL.md). `@vibe-validate/extractors/testing` has assertion helpers for the tests of a plugin.

## License

MIT
