import type {
  StateAdapterError,
  StatePath,
  StateResult,
  StateValue,
} from '@ankhorage/contracts/state';

import type { PathResolutionResult, StateRecord } from '../../types/state';

/*** Provides immutable path operations shared by the Legend adapter features. */
export const statePaths = {
  areRelated: areStatePathsRelated,
  createDataResult: createStateDataResult,
  createError,
  delete: deletePath,
  isPlainRecord: isPlainStateRecord,
  normalize: normalizePath,
  read: readPath,
  set: setPath,
  toKey: pathPartsToKey,
};

/*** Normalizes a StatePath into its non-empty, trimmed segments. */
function normalizePath(path: StatePath): PathResolutionResult {
  const parts = typeof path === 'string' ? path.split('.') : [...path];
  const normalized = parts.map((part: string) => part.trim()).filter(Boolean);
  return normalized.length === 0
    ? createError('invalid_path', 'State path must contain at least one segment.')
    : { ok: true, parts: normalized };
}

/*** Builds a segment-based identity so paths such as `['a.b']` and `['a', 'b']` never collide. */
function pathPartsToKey(parts: readonly string[]): string {
  return JSON.stringify(parts);
}

/*** Determines whether a mutation changes an ancestor, descendant, or exact subscription. */
function areStatePathsRelated(
  changedParts: readonly string[],
  subscribedParts: readonly string[],
): boolean {
  const sharedLength = Math.min(changedParts.length, subscribedParts.length);
  return (
    pathPartsToKey(changedParts.slice(0, sharedLength)) ===
    pathPartsToKey(subscribedParts.slice(0, sharedLength))
  );
}

/*** Reads a serializable state value at a path without traversing non-record values. */
function readPath(source: StateRecord, parts: readonly string[]): StateValue | undefined {
  let current: StateValue | undefined = source;
  for (const part of parts) {
    if (!isPlainStateRecord(current)) return undefined;
    current = Reflect.get(current, part);
  }
  return current;
}

/*** Returns a state copy with a value set at the selected path. */
function setPath(
  source: StateRecord,
  parts: readonly string[],
  value: StateValue,
): StateResult<StateRecord> {
  const [head, ...tail] = parts;
  if (!head) return createError('invalid_path', 'State path must contain at least one segment.');
  if (tail.length === 0) return createStateDataResult({ ...source, [head]: value });

  const existing = Reflect.get(source, head) as StateValue | undefined;
  const child = existing === undefined ? {} : existing;
  if (!isPlainStateRecord(child)) return createPathConflict('set', head);

  const childResult = setPath(child, tail, value);
  return childResult.ok
    ? createStateDataResult({ ...source, [head]: childResult.data })
    : childResult;
}

/*** Returns a state copy with the selected path removed. */
function deletePath(source: StateRecord, parts: readonly string[]): StateResult<StateRecord> {
  const [head, ...tail] = parts;
  if (!head) return createError('invalid_path', 'State path must contain at least one segment.');
  if (tail.length === 0) {
    return createStateDataResult(
      Object.fromEntries(Object.entries(source).filter(([key]) => key !== head)),
    );
  }

  const existing = Reflect.get(source, head) as StateValue | undefined;
  if (existing === undefined) return createStateDataResult(source);
  if (!isPlainStateRecord(existing)) return createPathConflict('remove', head);

  const childResult = deletePath(existing, tail);
  return childResult.ok
    ? createStateDataResult({ ...source, [head]: childResult.data })
    : childResult;
}

/*** Creates the deterministic path-conflict error shared by set and delete operations. */
function createPathConflict(
  operation: 'remove' | 'set',
  segment: string,
): { readonly ok: false; readonly error: StateAdapterError } {
  const action = operation === 'set' ? 'set' : 'remove';
  return createError(
    'path_conflict',
    `Cannot ${action} nested state below non-object path segment "${segment}".`,
  );
}

/*** Narrows unknown values to serializable record-shaped state. */
function isPlainStateRecord(value: unknown): value is StateRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/*** Creates one adapter error result. */
function createError(
  code: string,
  message: string,
): { readonly ok: false; readonly error: StateAdapterError } {
  return { ok: false, error: { code, message } };
}

/*** Creates one adapter data result. */
function createStateDataResult<TValue>(data: TValue): StateResult<TValue> {
  return { ok: true, data } as StateResult<TValue>;
}
