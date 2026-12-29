# Security Policy

## Supported Versions

Security fixes go into the latest release. Please update to it before you report a problem.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, please report security vulnerabilities via email to:

**jeff.r.dutton@gmail.com**

You should receive a response within 48 hours. If for some reason you do not, please follow up via email to ensure we received your original message.

### What to Include

Please include the following information in your report:

- Type of vulnerability (e.g., command injection, path traversal, etc.)
- Full paths of source file(s) related to the vulnerability
- Location of the affected source code (tag/branch/commit or direct URL)
- Any special configuration required to reproduce the issue
- Step-by-step instructions to reproduce the issue
- Proof-of-concept or exploit code (if possible)
- Impact of the issue, including how an attacker might exploit it

This information will help us triage your report more quickly.

## Security Response Timeline

1. **Initial Response**: Within 48 hours of report submission
2. **Triage**: Within 5 business days - we'll confirm the vulnerability and begin work on a fix
3. **Fix Development**: Depends on complexity, but we aim for < 2 weeks for critical issues
4. **Release**: Security patches are released as soon as possible after verification
5. **Disclosure**: Public disclosure after patch is released and users have had time to update

## Security Considerations

### Command Execution

vibe-validate executes user-defined commands from configuration files using `shell: true` by design.

**Threat Model:**

vibe-validate's command execution follows the same trust model as npm/pnpm scripts:

- **Command Source**: Commands are defined in `vibe-validate.config.yaml` (user-controlled file in the repository)
- **Trust Level**: Same as `scripts` in package.json - users control what commands execute
- **Attack Surface**: Commands are NOT constructed from:
  - CLI arguments
  - Environment variables from untrusted sources
  - External user input
  - Network responses

**Why `shell: true` is Used:**

vibe-validate requires `shell: true` to provide the features users expect:

1. **Shell Operators**: Support for `&&`, `||`, `|`, `>`, `<` in commands
   - Example: `"npm test && npm run build"`
2. **Environment Variables**: Users can set variables inline
   - Example: `"NODE_ENV=test vitest"`
3. **Cross-Platform**: Automatically uses `cmd.exe` on Windows, `sh` on Unix
4. **Command Chaining**: Multiple commands in a single validation step

**Not Vulnerable To:**

- ❌ CLI injection (commands not from command-line arguments)
- ❌ External input injection (no user input in command construction)
- ❌ Environment variable injection (no untrusted $VAR expansion)
- ❌ Third-party API injection (no network-based command construction)

**User Responsibilities:**

Users should:

- Only use configuration files from trusted sources
- Review all validation step commands before running validation
- Be cautious with third-party templates that execute arbitrary commands
- Treat `vibe-validate.config.yaml` like `package.json` (code review required)

### Git Operations

vibe-validate interacts with git repositories. Security features:

- All git branch names are sanitized to prevent command injection
- Git commands use array-based `spawn()` to avoid shell injection (see git package tests)
- No arbitrary git commands are executed - only specific safe operations
- **File Operations**: Tree hash calculation uses Node.js `fs` module (not shell commands)
  - `fs.copyFileSync()` instead of `cp` command (prevents injection in file paths)
  - `fs.unlinkSync()` instead of `rm` command (prevents injection in file paths)
  - No string interpolation in shell commands for file operations

### File System Access

Results of validations are stored in the git repository, under `refs/vibe-validate/ledger`, and results of `vv run` under `refs/notes/vibe-validate/run/`:

- They contain the output of failed commands, shortened. If your commands print secrets, those can be stored.
- They stay on your machine. `git push` does not send them unless you push these refs yourself or use `--mirror`.
- Each run also stores a copy of the files that git does not ignore, including untracked ones, as git objects. Keep secrets in ignored files.

Output of commands is also written to a folder in the temp directory that only your user can read. If you set `VV_TEMP_DIR`, you are responsible for who can read that folder. See [Temporary files](../docs/vv-temp-dir-env-var.md).

### Environment Variables

vibe-validate respects standard environment variables but does not:

- Execute code from environment variables
- Store secrets in environment variables
- Log environment variables; of the variables that a pass depends on (`cacheEnv`), it records the names and one hash

## Security Best Practices for Users

1. **Trust Your Configuration**: Only use configuration files from trusted sources
2. **Review Templates**: Examine template configurations before using them
3. **Keep Updated**: Use the latest version of vibe-validate for security fixes
4. **Audit Commands**: Review all validation commands in your config
5. **Limit Scope**: Run validation in isolated environments (CI/CD, containers) when possible

## Known Security Limitations

- **User-Provided Commands**: vibe-validate executes commands defined in user configuration files. Users are responsible for ensuring these commands are safe.
- **Error Output**: Error output is stored in the git repository and in temporary files. Ensure error messages don't contain sensitive information.
- **Git Repository Access**: vibe-validate requires read/write access to the git repository for tree hash calculations.

## Security Development Practices

We follow these practices during development:

- **Dependency Auditing**: Regular `pnpm audit` checks for vulnerable dependencies
- **Static Analysis**: ESLint with security-focused rules
- **Code Review**: All changes require review before merging
- **Automated Testing**: Comprehensive test suite including security-focused tests
- **Minimal Dependencies**: We minimize third-party dependencies to reduce attack surface

## Questions?

If you have questions about this security policy, please email jeff.r.dutton@gmail.com.
