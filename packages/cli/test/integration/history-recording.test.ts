/**
 * Every run on the same tree is recorded, whatever the ones before it found,
 * and `vv state` follows the last one.
 */

import { afterAll, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { createFixture, markerSteps, readLedgerRecords, removeFixtures, SCENARIO_TIMEOUT_MS } from '../helpers/marker-fixture.js';

describe('recording several runs of one tree', () => {
  afterAll(removeFixtures);

  it('appends each run, and state shows the most recent result', async () => {
    const fx = createFixture(markerSteps([{ name: 'controlled', mode: 'toggle' }]));
    const outcomes: string[] = [];
    for (const passes of [true, false, true]) {
      fx.flag('controlled.fail', !passes);
      expect((await fx.vv(['validate', '--force'])).exitCode).toBe(passes ? 0 : 1);
      outcomes.push(passes ? 'passed' : 'failed');

      expect(readLedgerRecords(fx.dir).map(({ steps }) => steps[0].outcome)).toEqual(outcomes);
      expect(yaml.parse((await fx.vv(['state'])).stdout)).toMatchObject({ passed: passes });
    }
  }, SCENARIO_TIMEOUT_MS);
});
