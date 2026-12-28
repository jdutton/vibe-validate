/** `vv cleanup-temp` against the output that a real validation writes. */

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { mkdirSyncReal } from '@vibe-validate/utils';
import { plantDirectoryLink } from '@vibe-validate/utils/test-helpers';
import { afterAll, expect, it } from 'vitest';

import { getCliPath } from '../helpers/cli-execution-helpers.js';
import { createFixture, makeTempDir, phase, removeFixtures, SCENARIO_TIMEOUT_MS, step } from '../helpers/marker-fixture.js';

afterAll(removeFixtures);

it('keeps the output of the validation that is going on, and deletes it when that has ended', { timeout: SCENARIO_TIMEOUT_MS }, async () => {
  const temp = makeTempDir('vv-cleanup-');
  const env = { TMPDIR: temp, TEMP: temp, TMP: temp, VV_TEMP_DIR: temp };
  writeFileSync(join(temp, 'mine.txt'), 'mine');
  const cleanup = `node ${JSON.stringify(getCliPath('vibe-validate'))} cleanup-temp --all`;
  const fx = createFixture(() => ({
    validation: { phases: [phase('Checks', [step('first', 'node --version')]), phase('Later', [step('cleanup', cleanup)])] },
  }));
  const steps = join(temp, 'vibe-validate', 'steps');

  const validated = await fx.vv(['validate', '--debug'], { env });
  expect(validated.exitCode, validated.output).toBe(0);
  const [date = ''] = readdirSync(steps);
  const [run = ''] = readdirSync(join(steps, date));
  expect(readdirSync(join(steps, date, run))).toContain('first');

  const cleaned = await fx.vv(['cleanup-temp', '--all'], { env });
  expect(cleaned.exitCode, cleaned.output).toBe(0);
  expect(readdirSync(steps)).toEqual([]);
  expect(existsSync(join(temp, 'mine.txt'))).toBe(true);

  const victim = plantDirectoryLink(join(temp, 'vibe-validate', 'runs'), join(temp, 'victim'));
  mkdirSyncReal(join(victim, '2020-01-01'));
  const file = join(victim, '2020-01-01', 'abc123-10-00-00-stdout.log');
  writeFileSync(file, 'mine');
  const refused = await fx.vv(['cleanup-temp', '--all', '--yaml'], { env });
  expect(refused).toMatchObject({ exitCode: 1, stdout: '' });
  expect(refused.stderr).toContain('runs is a link; nothing was deleted');
  expect(existsSync(file)).toBe(true);
});
