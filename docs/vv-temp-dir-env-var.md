# Output files and `VV_TEMP_DIR`

vibe-validate saves the complete output of commands to files and prints their paths, so that the short result can leave the rest out. `vibe-validate run` always does this. `validate` does it for steps that failed, and with `--debug` for all steps.

## Where the files are

By default everything is in a folder of your own inside the system's temp folder:

| System | Folder |
|---|---|
| macOS, Linux | `$TMPDIR/vibe-validate-<user id>`, for example `/tmp/vibe-validate-1000` |
| Windows | `%TEMP%\vibe-validate-<user name>` |

On macOS `$TMPDIR` is usually a long path below `/private/var/folders`, not `/tmp`. Take the path from `outputFiles` in the result instead of building it yourself.

```
vibe-validate-1000/
  runs/2026-02-05/abc123-14-31-10-combined.jsonl     # vibe-validate run
  steps/2026-02-05/...                               # steps of validate and pre-commit; with --debug also validation.log
  watch-pr-cache/, watch-pr-logs/                    # vibe-validate watch-pr
  locks/                                             # see Locking
```

Dates and times in the names are in UTC.

Only you can read the folder, because output can contain secrets. vibe-validate checks that before each use. When the folder belongs to somebody else, is a link, or is open to others, it is not used: vibe-validate prints a warning and continues without output files and without the [lock](locking-configuration.md). Remove the folder, or set `TMPDIR` (`TEMP` on Windows) to a directory that only you can write.

## Another place for the output

With `VV_TEMP_DIR` set, output goes to `$VV_TEMP_DIR/vibe-validate/` instead:

```bash
export VV_TEMP_DIR="$HOME/.cache/vv"
```

```yaml
# GitHub Actions
env:
  VV_TEMP_DIR: ${{ runner.temp }}
```

This is useful to upload the output of a CI job as an artifact, or to give a coding assistant one fixed folder to read.

- Choose a folder that only you can read. vibe-validate uses it as it is and does not check who else has access.
- Use an absolute path. An empty value counts as not set.
- Inside the repository, add it to `.gitignore`. Otherwise the output files change the content being validated, and no pass is recorded.
- Locks and the cache of `watch-pr` stay in the default folder.

## Letting a coding assistant read the files

Assistants ask before they read outside the project. In Claude Code, allow the folder in `settings.json`; an absolute path starts with two slashes:

```json
{
  "permissions": {
    "allow": ["Read(//Users/you/.cache/vv/vibe-validate/**)"]
  }
}
```

## Cleaning up

```bash
vibe-validate cleanup-temp                  # output older than 7 days
vibe-validate cleanup-temp --older-than 1
vibe-validate cleanup-temp --all
vibe-validate cleanup-temp --dry-run
```

This covers the folders `runs` and `steps`, below `VV_TEMP_DIR` when it is set, and nothing else there. It deletes only files and folders named as vibe-validate names them. If `vibe-validate`, `runs` or `steps` is a link, it reports an error and deletes nothing; `VV_TEMP_DIR` itself may be a link. The output of a validation that is still going on is kept. The `validation-<time>.log` files that versions up to 0.20 left in the default folder are deleted too, also when `VV_TEMP_DIR` is set. The other folders are yours to delete; the system usually empties its temp folder by itself.

## Related documentation

- [`vibe-validate run`](commands/run.md)
- [Error extractors](error-extractors-guide.md)
