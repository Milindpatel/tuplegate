import {
  explain,
  MemoryReader,
  parseRelationship,
  parseSet,
  parseSubject,
  Schema,
  type TraceNode,
} from '@tuplegate/core';
import { parse } from 'yaml';
import { z } from 'zod';

const policyFile = z.strictObject({
  schema: z.string(),
  relationships: z.array(z.string()).default([]),
  assertions: z
    .array(
      z.strictObject({
        subject: z.string(),
        can: z.array(z.string()).default([]),
        cannot: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

export type PolicyFile = z.infer<typeof policyFile>;

export interface AssertionResult {
  description: string;
  passed: boolean;
  trace: TraceNode;
}

export function parsePolicy(text: string): PolicyFile {
  const result = policyFile.safeParse(parse(text));
  if (!result.success) throw new Error(z.prettifyError(result.error));
  return result.data;
}

/** Runs a policy file's assertions with the production engine, entirely in memory. */
export async function runPolicy(policy: PolicyFile): Promise<AssertionResult[]> {
  const schema = Schema.compile(policy.schema);
  const relationships = policy.relationships.map(parseRelationship);
  relationships.forEach((relationship, i) => {
    const reason = schema.rejectionReason(relationship);
    if (reason) throw new Error(`${policy.relationships[i]}: ${reason}`);
  });
  const reader = new MemoryReader(relationships);

  const results: AssertionResult[] = [];
  for (const { subject, can, cannot } of policy.assertions) {
    for (const [targets, expected] of [
      [can, true],
      [cannot, false],
    ] as const) {
      for (const target of targets) {
        const { allowed, trace } = await explain(
          schema,
          reader,
          parseSet(target),
          parseSubject(subject),
        );
        results.push({
          description: `${subject} ${expected ? 'can' : 'cannot'} ${target}`,
          passed: allowed === expected,
          trace,
        });
      }
    }
  }
  return results;
}

export function formatTrace(node: TraceNode, depth = 0): string {
  const note = node.note ? ` (${node.note})` : '';
  const line = `${'  '.repeat(depth)}${node.allowed ? '+' : '-'} ${node.label}${note}`;
  return [line, ...node.children.map((c) => formatTrace(c, depth + 1))].join('\n');
}
