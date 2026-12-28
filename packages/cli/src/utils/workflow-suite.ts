/**
 * Finds the workflow commands that run `validate` while no `--suite` reaches
 * vv (spec 2.19). A project may write its workflow by hand or with its own
 * tool, so this reads what the file runs, not whether vv generated it.
 */

import { basename } from 'node:path';

import { isScalar, LineCounter, parseDocument, Scalar, visit } from 'yaml';

export interface ValidateLine {
  /** 1-based line in the workflow file */
  line: number;
  command: string;
  /** The command runs a package manager's `validate` script, not vv itself */
  isScript: boolean;
  /** How the command starts, with a suite that reaches vv */
  withSuite: (suite: string) => string;
}

const VV_NAMES = new Set(['vv', 'vibe-validate']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUN_WORDS = new Set(['run', 'run-script']);

/** What starts `validate`: vv itself or a package manager's script; undefined for another program's `validate`. */
function launcherOf(before: readonly string[]): string | undefined {
  for (let index = before.length - 1; index >= 0; index--) {
    const word = before[index];
    const name = basename(word).split('@')[0] ?? '';
    if (VV_NAMES.has(name)) return 'vv';
    if (PACKAGE_MANAGERS.has(word)) return word;
    const isFlagOrItsValue = word.startsWith('-') || before[index - 1]?.startsWith('-');
    if (!isFlagOrItsValue && !RUN_WORDS.has(word)) return undefined;
  }
  return undefined;
}

/** What starts `validate` in a simple command whose suite, if it names one, does not reach vv; undefined for every other command. */
function launcherWithoutSuite(words: readonly string[]): string | undefined {
  if (words[0] === 'echo') return undefined;
  const at = words.indexOf('validate');
  const launcher = at === -1 ? undefined : launcherOf(words.slice(0, at));
  if (launcher === undefined) return undefined;
  let args = words.slice(at + 1);
  // npm keeps what comes before `--`, and bun removes it; the others hand `--` on, and vv reads no option after it
  if (launcher === 'npm') args = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
  if (launcher === 'bun') args = args.filter((arg) => arg !== '--');
  const end = args.indexOf('--');
  const read = end === -1 ? args : args.slice(0, end);
  return read.some((arg) => arg === '--suite' || arg.startsWith('--suite=')) ? undefined : launcher;
}

/** Blank out quoted text and comments, keeping every other character in its place. */
function maskShell(line: string): string {
  return line
    .replaceAll(/"[^"]*"|'[^']*'/g, (quoted) => '"'.repeat(quoted.length))
    .replace(/(^|\s)#.*$/, '')
    .replaceAll(/[(){}`]/g, ' ');
}

function commandsWithoutSuite(shellLine: string): Array<Omit<ValidateLine, 'line'>> {
  const found: Array<Omit<ValidateLine, 'line'>> = [];
  let start = 0;
  for (const part of maskShell(shellLine).split(/(&&|\|\||[;|])/)) {
    const launcher = launcherWithoutSuite(part.split(/\s+/).filter(Boolean));
    if (launcher !== undefined) {
      const command = shellLine.slice(start, start + part.length).trim().replaceAll(/\s+/g, ' ');
      const launch = command.slice(0, command.search(/ validate(?![\w:-])/)).replace(/^[$(){`\s]+/, '') + (launcher === 'npm' ? ' validate --' : ' validate');
      found.push({ command, isScript: launcher !== 'vv', withSuite: (suite) => `${launch} --suite ${suite}` });
    }
    start += part.length;
  }
  return found;
}

/** The lines of a script, each with the ones it continues on after a backslash. */
function shellLines(script: string): Array<{ offset: number; text: string }> {
  const lines: Array<{ offset: number; text: string }> = [];
  let continued = false;
  for (const [offset, line] of script.split('\n').entries()) {
    const text = line.trimEnd();
    const continues = text.endsWith('\\');
    const content = continues ? text.slice(0, -1) : text;
    const last = lines.at(-1);
    if (continued && last) last.text += content;
    else lines.push({ offset, text: content });
    continued = continues;
  }
  return lines;
}

/** Every command in a workflow's `run:` scripts that runs `validate` without a suite. */
export function findValidateWithoutSuite(workflow: string): ValidateLine[] {
  const found: ValidateLine[] = [];
  const lineCounter = new LineCounter();
  visit(parseDocument(workflow, { lineCounter }), {
    Pair(_, { key, value }) {
      if (!isScalar(key) || key.value !== 'run' || !isScalar(value) || typeof value.value !== 'string') return;
      const { line: startsOn } = lineCounter.linePos(value.range?.[0] ?? 0);
      const isBlock = value.type === Scalar.BLOCK_LITERAL;
      for (const { offset, text } of shellLines(value.value)) {
        const line = isBlock ? startsOn + 1 + offset : startsOn;
        found.push(...commandsWithoutSuite(text).map((command) => ({ line, ...command })));
      }
    },
  });
  return found;
}
