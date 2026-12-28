/**
 * Quote a branch or file name for a command that is printed for a person or an
 * agent to paste into a shell: such names can hold spaces, `$(...)` and `;`.
 *
 * For POSIX shells. PowerShell also takes single quotes literally, but not a name that
 * itself holds one: do not paste that there. In the old Windows command prompt quotes
 * like these are ordinary characters, so a quoted name fails.
 *
 * Not for running a command: use `safeExecSync` with an argument array.
 */
export function quoteName(name: string): string {
  if (/^[A-Za-z0-9._/-]+$/.test(name)) return name;
  const escaped = name.replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}
