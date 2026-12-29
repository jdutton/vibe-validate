# JSON Schemas

vibe-validate publishes a JSON Schema for its config file and for each kind of result.

| Schema | Package | Describes |
|--------|---------|-----------|
| `config.schema.json` | `@vibe-validate/config` | `vibe-validate.config.yaml` |
| `validate-result.schema.json` | `@vibe-validate/core` | The result of `validate` |
| `run-result.schema.json` | `@vibe-validate/cli` | The result of `run` |
| `watch-pr-result.schema.json` | `@vibe-validate/cli` | The result of `watch-pr` |
| `error-extractor-result.schema.json` | `@vibe-validate/extractors` | The `extraction` part of a failed step |

## In your config file

```yaml
$schema: https://unpkg.com/@vibe-validate/config@<version>/config.schema.json
```

Use the version you have installed (`npx vibe-validate --version`), and change it when you upgrade. `vibe-validate init` writes the line for you. Without `@<version>` you get the schema of the latest release, which may have keys that your version rejects.

The same pattern works for the other schemas: `https://unpkg.com/<package>@<version>/<schema>`.

## Editors

- **VS Code**: install the [YAML extension](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml).
- **JetBrains IDEs**: supported without a plugin.

The schema covers the shape of the file. Rules that involve several keys, such as unknown suite names or a `needs` that points to a later step, are only checked by vv: run `npx vibe-validate config --validate`.

## In code

The packages export the matching types and checks:

```typescript
import { validateConfig, type VibeValidateConfig } from '@vibe-validate/config';
import type { ValidationResult } from '@vibe-validate/core';
import type { ErrorExtractorResult } from '@vibe-validate/extractors';
```

## See Also

- [Configuration Reference](configuration-reference.md)
