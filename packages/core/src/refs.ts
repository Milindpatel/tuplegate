/** An object such as `document:readme`. */
export interface ObjectRef {
  type: string;
  id: string;
}

/** The set of subjects holding `relation` on an object, e.g. `group:eng#member`. */
export interface SetRef extends ObjectRef {
  relation: string;
}

/** A concrete subject (`user:ann`), a wildcard (`user:*`) or a subject set (`group:eng#member`). */
export interface SubjectRef extends ObjectRef {
  relation?: string;
}

export interface Relationship {
  object: ObjectRef;
  relation: string;
  subject: SubjectRef;
}

export const WILDCARD = '*';
export const NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
export const ID_PATTERN = /^[A-Za-z0-9_.@|=+/-]{1,128}$/;

const NAME = '[a-z][a-z0-9_]{0,62}';
const ID = '[A-Za-z0-9_.@|=+/-]{1,128}';
const SET = new RegExp(`^(${NAME}):(${ID})#(${NAME})$`);
const SUBJECT = new RegExp(`^(${NAME}):(${ID}|\\*)(?:#(${NAME}))?$`);
const RELATIONSHIP = new RegExp(`^(${NAME}:${ID}#${NAME})@(.+)$`);

export class RefSyntaxError extends Error {
  override name = 'RefSyntaxError';
}

export function parseSet(text: string): SetRef {
  const m = SET.exec(text);
  if (!m) throw new RefSyntaxError(`"${text}" is not of the form type:id#relation`);
  return { type: m[1], id: m[2], relation: m[3] };
}

export function parseSubject(text: string): SubjectRef {
  const m = SUBJECT.exec(text);
  if (!m || (m[2] === WILDCARD && m[3])) {
    throw new RefSyntaxError(`"${text}" is not a subject (type:id, type:* or type:id#relation)`);
  }
  return m[3] ? { type: m[1], id: m[2], relation: m[3] } : { type: m[1], id: m[2] };
}

/** Parses `document:readme#viewer@group:eng#member`. */
export function parseRelationship(text: string): Relationship {
  const m = RELATIONSHIP.exec(text.trim());
  if (!m) throw new RefSyntaxError(`"${text}" is not of the form type:id#relation@subject`);
  const { type, id, relation } = parseSet(m[1]);
  return { object: { type, id }, relation, subject: parseSubject(m[2]) };
}

export const formatSet = (s: SetRef): string => `${s.type}:${s.id}#${s.relation}`;

export const formatSubject = (s: SubjectRef): string =>
  s.relation ? `${s.type}:${s.id}#${s.relation}` : `${s.type}:${s.id}`;

export const formatRelationship = (r: Relationship): string =>
  `${r.object.type}:${r.object.id}#${r.relation}@${formatSubject(r.subject)}`;
