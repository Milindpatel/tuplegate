import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { formatTrace, parsePolicy, runPolicy } from '../src/policy.js';

const example = (name: string) =>
  readFile(new URL(`../../../examples/${name}`, import.meta.url), 'utf8');

describe('policy files', () => {
  it.each(['documents.yaml', 'clinic.yaml'])('%s passes its own assertions', async (file) => {
    const results = await runPolicy(parsePolicy(await example(file)));
    expect(results.length).toBeGreaterThan(5);
    expect(results.filter((r) => !r.passed)).toEqual([]);
  });

  it('explains a failed assertion', async () => {
    const [result] = await runPolicy({
      schema: 'type user {} type doc { relation viewer: user permission view = viewer }',
      relationships: ['doc:a#viewer@user:ann'],
      assertions: [{ subject: 'user:ann', can: [], cannot: ['doc:a#view'] }],
    });
    expect(result.passed).toBe(false);
    expect(formatTrace(result.trace)).toBe('+ doc:a#view\n  + doc:a#viewer\n    + user:ann');
  });

  it('rejects unknown keys and relationships the schema does not allow', async () => {
    expect(() => parsePolicy('schema: ""\nassertion: []')).toThrow(/assertion/);
    await expect(
      runPolicy({ schema: 'type user {}', relationships: ['doc:a#b@user:c'], assertions: [] }),
    ).rejects.toThrow(/unknown type "doc"/);
  });
});
