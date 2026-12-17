export interface Position {
  line: number;
  column: number;
}

export interface SubjectType {
  type: string;
  relation?: string;
  wildcard?: boolean;
}

export type Expr =
  | { kind: 'ref'; name: string; pos: Position }
  | { kind: 'arrow'; tupleset: string; target: string; pos: Position }
  | { kind: 'union' | 'intersection' | 'exclusion'; left: Expr; right: Expr };

export interface RelationDef {
  kind: 'relation';
  name: string;
  subjects: SubjectType[];
  pos: Position;
}

export interface PermissionDef {
  kind: 'permission';
  name: string;
  expr: Expr;
  pos: Position;
}

export type MemberDef = RelationDef | PermissionDef;

export interface TypeDef {
  name: string;
  members: MemberDef[];
  pos: Position;
}

export interface Diagnostic extends Position {
  message: string;
}

export class SchemaError extends Error {
  override name = 'SchemaError';
  constructor(readonly diagnostics: Diagnostic[]) {
    super(diagnostics.map((d) => `${d.line}:${d.column} ${d.message}`).join('\n'));
  }
}

interface Token extends Position {
  kind: 'name' | 'symbol' | 'eof';
  text: string;
}

const TOKEN = /(\s+|\/\/[^\n]*)|([a-z][a-z0-9_]*)|(->|[{}():|#*=+&-])/y;
const OPERATORS: Record<string, 'union' | 'intersection' | 'exclusion'> = {
  '+': 'union',
  '&': 'intersection',
  '-': 'exclusion',
};

function fail(pos: Position, message: string): never {
  throw new SchemaError([{ line: pos.line, column: pos.column, message }]);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let lineStart = 0;
  let offset = 0;
  while (offset < source.length) {
    const pos = { line, column: offset - lineStart + 1 };
    TOKEN.lastIndex = offset;
    const m = TOKEN.exec(source);
    if (!m) fail(pos, `unexpected character ${JSON.stringify(source[offset])}`);
    if (m[2]) tokens.push({ kind: 'name', text: m[2], ...pos });
    else if (m[3]) tokens.push({ kind: 'symbol', text: m[3], ...pos });
    for (let i = offset; i < TOKEN.lastIndex; i++) {
      if (source[i] === '\n') {
        line++;
        lineStart = i + 1;
      }
    }
    offset = TOKEN.lastIndex;
  }
  tokens.push({ kind: 'eof', text: 'end of input', line, column: offset - lineStart + 1 });
  return tokens;
}

/** Recursive-descent parser for the schema language. Throws {@link SchemaError}. */
export function parseSchema(source: string): TypeDef[] {
  const tokens = tokenize(source);
  let index = 0;

  const peek = () => tokens[index];
  const next = () => tokens[index++];
  const at = (text: string) => peek().text === text && peek().kind !== 'eof';
  const accept = (text: string) => at(text) && !!next();
  const expect = (text: string) =>
    at(text) ? next() : fail(peek(), `expected "${text}" but found "${peek().text}"`);
  const name = (what: string) => {
    if (peek().kind !== 'name') fail(peek(), `expected ${what} but found "${peek().text}"`);
    if (peek().text.length > 63) fail(peek(), `${what} is longer than 63 characters`);
    return next();
  };

  const subjectType = (): SubjectType => {
    const type = name('a subject type').text;
    if (accept('#')) return { type, relation: name('a relation name').text };
    if (accept(':')) {
      expect('*');
      return { type, wildcard: true };
    }
    return { type };
  };

  const primary = (depth: number): Expr => {
    if (depth > 32) fail(peek(), 'expression is nested too deeply');
    if (accept('(')) {
      const inner = expression(depth + 1);
      expect(')');
      return inner;
    }
    const first = name('a relation or permission');
    const pos = { line: first.line, column: first.column };
    return accept('->')
      ? { kind: 'arrow', tupleset: first.text, target: name('a relation or permission').text, pos }
      : { kind: 'ref', name: first.text, pos };
  };

  // Operators have no relative precedence: `a + b - c` is rejected instead of guessed at,
  // because a misread exclusion in an access policy is a security bug.
  const expression = (depth = 0): Expr => {
    let left = primary(depth);
    let operator: string | undefined;
    while (Object.hasOwn(OPERATORS, peek().text)) {
      const token = next();
      if (operator && operator !== token.text) {
        fail(token, `cannot mix "${operator}" and "${token.text}" without parentheses`);
      }
      operator = token.text;
      left = { kind: OPERATORS[operator], left, right: primary(depth) };
    }
    return left;
  };

  const member = (): MemberDef => {
    const keyword = next();
    const pos = { line: keyword.line, column: keyword.column };
    if (keyword.text === 'relation') {
      const id = name('a relation name').text;
      expect(':');
      const subjects = [subjectType()];
      while (accept('|')) subjects.push(subjectType());
      return { kind: 'relation', name: id, subjects, pos };
    }
    if (keyword.text === 'permission') {
      const id = name('a permission name').text;
      expect('=');
      return { kind: 'permission', name: id, expr: expression(), pos };
    }
    return fail(keyword, `expected "relation", "permission" or "}" but found "${keyword.text}"`);
  };

  const types: TypeDef[] = [];
  while (peek().kind !== 'eof') {
    const { line, column } = expect('type');
    const type: TypeDef = { name: name('a type name').text, members: [], pos: { line, column } };
    expect('{');
    while (!accept('}')) type.members.push(member());
    types.push(type);
  }
  return types;
}
