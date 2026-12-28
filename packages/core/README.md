# @vibe-validate/core

Core validation orchestration engine for vibe-validate.

## Features

- **Parallel Execution**: Run multiple validation steps simultaneously
- **Phases and Dependencies**: Phases run in order; `needs` keeps a step from running when a step it depends on did not pass
- **Process Management**: Clean up child processes on interruption
- **LLM-Optimized Output**: Format errors for AI consumption

## Installation

```bash
npm install @vibe-validate/core
```

## Usage

```typescript
import { runValidation } from '@vibe-validate/core';

const result = await runValidation({
  phases: [
    {
      name: 'Pre-Qualification',
      parallel: true,
      steps: [
        { name: 'TypeCheck', command: 'tsc --noEmit' },
        { name: 'Lint', command: 'eslint src/' },
      ],
    },
  ],
  failFast: true,
  needs: new Map(), // step name to the names of the steps it needs
});

console.log(result.passed ? 'passed' : `failed at ${result.failedStep}`);
```

## API

See [TypeScript types](./src/index.ts) for complete API documentation.

## JSON Schema

This package publishes `validate-result.schema.json` for IDE autocomplete and validation of validation result files:

```yaml
# Version-pinned (recommended)
$schema: https://unpkg.com/@vibe-validate/core@<version>/validate-result.schema.json

# Latest version
$schema: https://unpkg.com/@vibe-validate/core/validate-result.schema.json
```

**Use for:**
- The YAML output of `vibe-validate validate --yaml`
- Custom validation result processing

**Features:**
- ✅ IDE autocomplete for all ValidationResult properties
- ✅ Inline validation errors
- ✅ Type checking for YAML validation results

See [Schema Documentation](../../docs/skills/setting-up-projects/schemas.md) for complete details.

## License

MIT © Jeff Dutton
