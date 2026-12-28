# Debugging CI failures

## See what failed

From your machine, `watch-pr` waits for the checks of a pull request and extracts the errors from the logs:

```bash
vibe-validate watch-pr        # the pull request of the current branch
vibe-validate watch-pr 123
```

See [the `watch-pr` command](commands/watch-pr.md).

In the job itself, put the result in the job summary. The results of a run are kept in the clone of that job, so this has to be a step of the same job:

```yaml
- run: npx vibe-validate validate --suite full
- name: Show the validation result
  if: failure()
  run: npx vibe-validate state --suite full >> "$GITHUB_STEP_SUMMARY"
```

Leave `--suite` out in both lines when you have not declared suites.

## Keep the complete output

vibe-validate saves the complete output of each step that failed. `--debug` saves that of every step. Send the files to a known folder and upload it:

```yaml
- run: npx vibe-validate validate --debug
  env:
    VV_TEMP_DIR: ${{ runner.temp }}/validation
- uses: actions/upload-artifact@v4
  if: failure()
  with:
    name: validation-output
    path: ${{ runner.temp }}/validation
```

The output can contain secrets that a step prints; an artifact can be read by everybody who can read the repository.

`combined.jsonl` holds stdout and stderr in order, one JSON object per line:

```bash
jq -r '.line' tests-combined.jsonl
```

## It passes on your machine

**Another suite.** CI may run more steps than you do. The last line of each run names the suite. Run the same one: `vibe-validate validate --suite full`. Steps that need `CI` in their environment get it when you set it on the step, with `env: { CI: "1" }`; then they behave alike in both places.

**A shallow clone.** `actions/checkout` fetches only the newest commit. Checks that compare with the main branch need the history:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
```

**A file that git ignores.** It exists on your machine and not in CI. A recorded pass does not depend on ignored files either, so `vibe-validate validate --force` in a fresh clone shows the problem.

**Another runtime or system.** Compare the Node.js version. On Windows, look for `/` in paths, for shell syntax in commands, and for line endings. Linux tells upper and lower case apart in file names; macOS and Windows usually do not.

**Environment, time zone or order.** Tests that depend on them, or on each other, often fail only in CI.

[act](https://github.com/nektos/act) runs a GitHub Actions workflow on your machine in a Linux container, which finds mistakes in the workflow itself without a push.

## The job ends without a result

When a job runs out of memory or time, its process is killed and there may be no result. The log ends in the middle of a step.

- Exit code `143` means that the runner stopped vibe-validate, `137` that the process was killed, usually for memory.
- Set a `timeout` on a step that can hang. vibe-validate then stops the step and reports it as timed out, before the job itself runs out of time.
- Run fewer steps at the same time: remove `parallel: true` from the phase.

## Related documentation

- [Configuration reference](skills/setting-up-projects/configuration-reference.md)
- [Output files and `VV_TEMP_DIR`](vv-temp-dir-env-var.md)
- [Troubleshooting](troubleshooting.md)
