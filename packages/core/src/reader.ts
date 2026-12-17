import {
  formatSet,
  formatSubject,
  WILDCARD,
  type Relationship,
  type SetRef,
  type SubjectRef,
} from './refs.js';

/**
 * Which relationships a forward read returns, besides the key itself:
 * - `subject`: subject sets, plus the given subject and its type's wildcard
 * - `type`: subject sets, plus every plain subject (and wildcard) of a type
 * - `objects`: plain subjects only, used to follow `->`
 */
export type Match =
  | { kind: 'subject'; type: string; id: string }
  | { kind: 'type'; type: string }
  | { kind: 'objects' };

/** Batched access to one immutable snapshot of relationships. One call is one round trip. */
export interface RelationshipReader {
  forward(keys: SetRef[], match: Match): Promise<Relationship[]>;
  reverse(subjects: SubjectRef[]): Promise<Relationship[]>;
}

export class MemoryReader implements RelationshipReader {
  private readonly byObject = new Map<string, Relationship[]>();
  private readonly bySubject = new Map<string, Relationship[]>();

  constructor(relationships: Iterable<Relationship>) {
    for (const rel of relationships) {
      push(this.byObject, formatSet({ ...rel.object, relation: rel.relation }), rel);
      push(this.bySubject, formatSubject(rel.subject), rel);
    }
  }

  async forward(keys: SetRef[], match: Match): Promise<Relationship[]> {
    return keys.flatMap((key) =>
      (this.byObject.get(formatSet(key)) ?? []).filter(({ subject }) => {
        if (match.kind === 'objects') return !subject.relation;
        if (subject.relation) return true;
        if (subject.type !== match.type) return false;
        return match.kind === 'type' || subject.id === match.id || subject.id === WILDCARD;
      }),
    );
  }

  async reverse(subjects: SubjectRef[]): Promise<Relationship[]> {
    return subjects.flatMap((s) => this.bySubject.get(formatSubject(s)) ?? []);
  }
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
