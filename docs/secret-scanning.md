# Secret scanning

`vibe-validate pre-commit` can scan what you are about to commit for API keys, tokens and passwords, and refuse the commit when it finds one. A secret that reached a shared repository has to be replaced, however fast it is noticed, so the commit is the moment to stop it.

## Set it up

1. Turn it on. The configuration templates already do.

   <!-- config:partial -->
   ```yaml
   hooks:
     preCommit:
       secretScanning:
         enabled: true
   ```

2. Install a scanner:

   - [gitleaks](https://github.com/gitleaks/gitleaks#installing) (recommended): fast, reads the staged content directly. `brew install gitleaks` on macOS; `scoop install gitleaks` or `choco install gitleaks` on Windows.
   - [secretlint](https://github.com/secretlint/secretlint): comes with npm, so the whole team gets it with the project's dependencies. It needs a `.secretlintrc.json`:

     ```bash
     npm install -D secretlint @secretlint/secretlint-rule-preset-recommend
     npx secretlint --init
     ```

3. Check it. `npx vibe-validate doctor --verbose` names the scanner. `pre-commit` prints `No secrets detected` with the scanner's name after each scan.

   Do not test with the well-known example keys from a provider's documentation, such as an AWS key that ends in `EXAMPLE`. Scanners ignore them.

## Which scanner runs

Leave `scanCommand` out, or set it to `autodetect`, and vibe-validate chooses by the files in the folder of your configuration:

| Files | Scanner |
|---|---|
| `.gitleaks.toml` or `.gitleaksignore` | gitleaks |
| `.secretlintrc.json` | secretlint |
| both kinds | both |
| none | gitleaks when it is installed, else secretlint |

When a gitleaks file is present but gitleaks is not installed, its scan is skipped with a warning and the commit is not stopped. Install gitleaks on every machine, or add `.secretlintrc.json` as well.

### What is scanned

Only staged files. The output names the file and the line, but not the secret itself: vibe-validate runs gitleaks with `--redact` and secretlint with `--maskSecrets`. A file that the commit deletes is not scanned, so `git rm --cached .env` works.

secretlint reads files from disk, and only below the folder of the configuration. With more than 100 staged files, or file names that it would not take literally, it scans that whole folder. When it cannot reach a staged file, and gitleaks does not scan it either, the commit is refused and the message says what to do. This happens with a configuration in a subfolder and with sparse checkouts.

With a configuration in a subfolder, gitleaks scans the whole commit. It uses the `.gitleaks.toml` beside the configuration, or else the one at the top level.

## Your own command

<!-- config:partial -->
```yaml
hooks:
  preCommit:
    secretScanning:
      enabled: true
      scanCommand: "gitleaks protect --staged --verbose --redact"
```

The command runs in the folder of the configuration, and any exit code other than `0` refuses the commit.

- vibe-validate then does not check that the command covers all staged files. If the configuration is in a subfolder, add `--source ..` (the way up to the top level), because gitleaks looks only at the folder it is given.
- Shell syntax such as `&&`, pipes and wildcards is refused. Put such a command in a script in `package.json` and call that.
- Scan staged files only. `gitleaks detect` reads the whole history, and is slow in a hook.

## False positives

**gitleaks**: add `gitleaks:allow` in a comment on the line, or add the fingerprint from the output to `.gitleaksignore`, one per line:

```
# test data, not a real key
tests/samples/config.ts:generic-api-key:12
```

To leave out folders, use `.gitleaks.toml`. Keep the built-in rules with `useDefault`:

```toml
[extend]
useDefault = true

[allowlist]
paths = ['''tests/samples/.*''']
```

**secretlint**: list files in `.secretlintignore`, which has the format of `.gitignore`.

## When a commit is refused

The message is "Secret scanning did not pass: a scanner found potential secrets or could not run". Read the scanner's output below it.

- **It names a file and a line.** Remove the secret and stage the file again. If it was ever committed or pushed, replace it at the provider: deleting it does not remove it from the history.
- **It is an error of the scanner.** Repair or reinstall the scanner. Nothing is known about the files.
- **It could not scan every staged file.** Follow the message; usually gitleaks has to be installed.

To turn scanning off, set `hooks.preCommit.secretScanning.enabled: false`.

## Related documentation

- [Pre-commit validation](getting-started.md#pre-commit-validation)
- [Configuration reference](skills/setting-up-projects/configuration-reference.md)
