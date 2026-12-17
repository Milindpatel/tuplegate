import {
  parseSchema,
  SchemaError,
  type Diagnostic,
  type Expr,
  type MemberDef,
  type Position,
  type SubjectType,
  type TypeDef,
} from './parser.js';
import { WILDCARD, type Relationship } from './refs.js';

/** How holding one set can imply holding `permission` on an object: the schema read backwards. */
export interface ReverseEdge {
  objectType: string;
  permission: string;
  /** Set for arrows: the relation linking the object to the one whose set was reached. */
  tupleset?: string;
  /** False when an intersection or exclusion sits above the reference, so a check must confirm. */
  definite: boolean;
}

export interface SchemaMember {
  def: MemberDef;
  /** Evaluation layer: everything a member subtracts lives in a strictly lower stratum. */
  stratum: number;
}

const memberKey = (type: string, name: string) => `${type}#${name}`;

/** A validated schema with the indexes the engine needs. Immutable. */
export class Schema {
  private readonly contributorCache = new Map<string, ReadonlySet<string>>();

  private constructor(
    readonly source: string,
    readonly types: TypeDef[],
    private readonly members: Map<string, SchemaMember>,
    private readonly reverse: Map<string, ReverseEdge[]>,
  ) {}

  static compile(source: string): Schema {
    const types = parseSchema(source);
    const members = new Map<string, SchemaMember>();
    const diagnostics: Diagnostic[] = [];
    const report = (pos: Position, message: string) =>
      diagnostics.push({ line: pos.line, column: pos.column, message });

    const typeNames = new Set<string>();
    for (const type of types) {
      if (typeNames.has(type.name)) report(type.pos, `type "${type.name}" is defined twice`);
      typeNames.add(type.name);
      for (const def of type.members) {
        const key = memberKey(type.name, def.name);
        if (members.has(key)) report(def.pos, `"${def.name}" is defined twice on "${type.name}"`);
        else members.set(key, { def, stratum: 0 });
      }
    }

    const has = (type: string, name: string) => members.has(memberKey(type, name));
    for (const type of types) {
      for (const def of type.members) {
        if (def.kind === 'relation') {
          for (const s of def.subjects) {
            if (!typeNames.has(s.type)) report(def.pos, `unknown type "${s.type}"`);
            else if (s.relation && !has(s.type, s.relation)) {
              report(def.pos, `type "${s.type}" has no relation "${s.relation}"`);
            }
          }
          continue;
        }
        forEachLeaf(def.expr, (leaf) => {
          if (leaf.kind === 'ref') {
            if (!has(type.name, leaf.name)) {
              report(leaf.pos, `type "${type.name}" has no relation or permission "${leaf.name}"`);
            }
            return;
          }
          const tupleset = members.get(memberKey(type.name, leaf.tupleset))?.def;
          if (tupleset?.kind !== 'relation') {
            report(leaf.pos, `"${leaf.tupleset}" must be a relation on "${type.name}"`);
          } else if (tupleset.subjects.some((s) => s.relation || s.wildcard)) {
            report(leaf.pos, `"${leaf.tupleset}" must only allow plain objects to be used with ->`);
          } else if (!tupleset.subjects.some((s) => has(s.type, leaf.target))) {
            report(leaf.pos, `no type reachable through "${leaf.tupleset}" has "${leaf.target}"`);
          }
        });
      }
    }
    if (diagnostics.length) throw new SchemaError(diagnostics);

    stratify(types, members);
    return new Schema(source, types, members, buildReverseEdges(types, members));
  }

  member(type: string, name: string): SchemaMember | undefined {
    return this.members.get(memberKey(type, name));
  }

  hasType(type: string): boolean {
    return this.types.some((t) => t.name === type);
  }

  /**
   * Keys (`type#member`) of every set that can contribute to the given one. Reverse lookups use
   * it to avoid walking into parts of the graph that can never lead to what was asked for.
   */
  contributors(type: string, name: string): ReadonlySet<string> {
    const root = memberKey(type, name);
    const cached = this.contributorCache.get(root);
    if (cached) return cached;
    const found = new Set([root]);
    for (const key of found) {
      const def = this.members.get(key)!.def;
      const visit = (t: string, n: string) => {
        if (this.members.has(memberKey(t, n))) found.add(memberKey(t, n));
      };
      const objectType = key.slice(0, key.indexOf('#'));
      if (def.kind === 'relation') {
        for (const s of def.subjects) if (s.relation) visit(s.type, s.relation);
        continue;
      }
      forEachLeaf(def.expr, (leaf) => {
        if (leaf.kind === 'ref') return visit(objectType, leaf.name);
        const tupleset = this.members.get(memberKey(objectType, leaf.tupleset))!.def;
        if (tupleset.kind !== 'relation') return;
        for (const s of tupleset.subjects) visit(s.type, leaf.target);
      });
    }
    this.contributorCache.set(root, found);
    return found;
  }

  reverseEdges(type: string, name: string): ReverseEdge[] {
    return this.reverse.get(memberKey(type, name)) ?? [];
  }

  /** Returns why the schema does not allow a relationship, or undefined if it does. */
  rejectionReason(rel: Pick<Relationship, 'object' | 'relation' | 'subject'>): string | undefined {
    const { object, relation, subject } = rel;
    if (!this.hasType(object.type)) return `unknown type "${object.type}"`;
    const def = this.member(object.type, relation)?.def;
    if (!def) return `type "${object.type}" has no relation "${relation}"`;
    if (def.kind === 'permission') {
      return `"${relation}" is a permission on "${object.type}" and cannot be written directly`;
    }
    const wanted: SubjectType = {
      type: subject.type,
      relation: subject.relation,
      wildcard: subject.id === WILDCARD,
    };
    const allowed = def.subjects.some(
      (s) =>
        s.type === wanted.type &&
        s.relation === wanted.relation &&
        Boolean(s.wildcard) === wanted.wildcard,
    );
    if (allowed) return undefined;
    return `"${object.type}#${relation}" does not allow ${formatSubjectType(wanted)} (allowed: ${def.subjects.map(formatSubjectType).join(', ')})`;
  }
}

export function formatSubjectType(s: SubjectType): string {
  return s.relation ? `${s.type}#${s.relation}` : s.wildcard ? `${s.type}:*` : s.type;
}

type Leaf = Extract<Expr, { kind: 'ref' | 'arrow' }>;

export function forEachLeaf(
  expr: Expr,
  visit: (leaf: Leaf, subtracted: boolean) => void,
  subtracted = false,
): void {
  if (expr.kind === 'ref' || expr.kind === 'arrow') return visit(expr, subtracted);
  forEachLeaf(expr.left, visit, subtracted);
  forEachLeaf(expr.right, visit, subtracted || expr.kind === 'exclusion');
}

/**
 * Assigns strata so that recursion never passes through an exclusion. Without this,
 * `permission a = b - a` has no well-defined answer. The same rule makes negation in Datalog safe.
 */
function stratify(types: TypeDef[], members: Map<string, SchemaMember>): void {
  const edges: { from: SchemaMember; to: SchemaMember; subtracted: boolean; type: string }[] = [];
  for (const type of types) {
    for (const def of type.members) {
      const from = members.get(memberKey(type.name, def.name))!;
      const add = (toType: string, toName: string, subtracted: boolean) => {
        const to = members.get(memberKey(toType, toName));
        if (to) edges.push({ from, to, subtracted, type: type.name });
      };
      if (def.kind === 'relation') {
        for (const s of def.subjects) if (s.relation) add(s.type, s.relation, false);
      } else {
        forEachLeaf(def.expr, (leaf, subtracted) => {
          if (leaf.kind === 'ref') return add(type.name, leaf.name, subtracted);
          const tupleset = members.get(memberKey(type.name, leaf.tupleset))!.def;
          if (tupleset.kind !== 'relation') return;
          for (const s of tupleset.subjects) add(s.type, leaf.target, subtracted);
        });
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const { from, to, subtracted, type } of edges) {
      const required = to.stratum + (subtracted ? 1 : 0);
      if (from.stratum >= required) continue;
      from.stratum = required;
      changed = true;
      // A stratum can only exceed the member count if a cycle keeps pushing it up.
      if (required > members.size) {
        const message = `"${type}#${from.def.name}" depends on itself through an exclusion`;
        throw new SchemaError([{ ...from.def.pos, message }]);
      }
    }
  }
}

function buildReverseEdges(types: TypeDef[], members: Map<string, SchemaMember>) {
  const reverse = new Map<string, ReverseEdge[]>();
  const add = (type: string, name: string, edge: ReverseEdge) => {
    const key = memberKey(type, name);
    const list = reverse.get(key);
    if (list) list.push(edge);
    else reverse.set(key, [edge]);
  };

  for (const type of types) {
    for (const def of type.members) {
      if (def.kind !== 'permission') continue;
      // Every member of `a & b` or `a - b` is a member of `a`, so following `a` alone finds all.
      const walk = (expr: Expr, definite: boolean): void => {
        if (expr.kind === 'ref') {
          add(type.name, expr.name, { objectType: type.name, permission: def.name, definite });
        } else if (expr.kind === 'arrow') {
          const tupleset = members.get(memberKey(type.name, expr.tupleset))!.def;
          if (tupleset.kind !== 'relation') return;
          for (const s of tupleset.subjects) {
            add(s.type, expr.target, {
              objectType: type.name,
              permission: def.name,
              tupleset: expr.tupleset,
              definite,
            });
          }
        } else if (expr.kind === 'union') {
          walk(expr.left, definite);
          walk(expr.right, definite);
        } else {
          walk(expr.left, false);
        }
      };
      walk(def.expr, true);
    }
  }
  return reverse;
}
