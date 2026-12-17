#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { formatTrace, parsePolicy, runPolicy, type PolicyFile } from './policy.js';

const USAGE = `Usage:
  tuplegate test <policy.yaml...>                 run policy assertions offline
  tuplegate push <policy.yaml> --store <id>       create a store and load schema + relationships
                 [--url http://localhost:8080]    (API key is read from TUPLEGATE_API_KEY)`;

async function test(files: string[]): Promise<boolean> {
  let failed = 0;
  let total = 0;
  for (const file of files) {
    console.log(file);
    for (const result of await runPolicy(parsePolicy(await readFile(file, 'utf8')))) {
      total++;
      console.log(`  ${result.passed ? 'ok  ' : 'FAIL'} ${result.description}`);
      if (result.passed) continue;
      failed++;
      console.log(formatTrace(result.trace, 4));
    }
  }
  console.log(`\n${total - failed} passed, ${failed} failed`);
  return failed === 0;
}

async function push(policy: PolicyFile, url: string, store: string, key: string): Promise<void> {
  const call = async (method: string, path: string, body: unknown, accept: number[] = []) => {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok && !accept.includes(response.status)) {
      throw new Error(`${method} ${path} returned ${response.status}: ${await response.text()}`);
    }
  };
  await call('POST', '/v1/stores', { id: store }, [409]);
  await call('PUT', `/v1/stores/${store}/schema`, { source: policy.schema });
  for (let i = 0; i < policy.relationships.length; i += 1000) {
    const updates = policy.relationships
      .slice(i, i + 1000)
      .map((relationship) => ({ op: 'touch', relationship }));
    await call('POST', `/v1/stores/${store}/relationships/write`, { updates });
  }
  console.log(`Loaded ${policy.relationships.length} relationships into "${store}"`);
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string', default: 'http://localhost:8080' },
      store: { type: 'string' },
    },
  });
  const [command, ...files] = positionals;
  if (command === 'test' && files.length) return (await test(files)) ? 0 : 1;
  if (command === 'push' && files.length === 1 && values.store) {
    const key = process.env.TUPLEGATE_API_KEY;
    if (!key) throw new Error('set TUPLEGATE_API_KEY to an admin key');
    await push(parsePolicy(await readFile(files[0], 'utf8')), values.url, values.store, key);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
