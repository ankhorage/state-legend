import {
  type StateAdapter,
  type StateAdapterError,
  type StateListener,
  type StatePath,
  type StateResult,
  type StateSubscription,
  type StateUpdate,
  type StateValue,
} from '@ankhorage/contracts/state';
import { observable } from '@legendapp/state';

import { applyStateUpdate } from './features/state-adapter/applyStateUpdate';

export interface LegendStateAdapterOptions {
  readonly initialState?: Record<string, StateValue>;
}

interface PathResolution {
  readonly ok: true;
  readonly parts: readonly string[];
}

interface PathResolutionError {
  readonly ok: false;
  readonly error: StateAdapterError;
}

type PathResolutionResult = PathResolution | PathResolutionError;

type StateRecord = Record<string, StateValue>;

type StateListenerSet = Set<(value: StateValue | undefined) => void>;

interface StateListenerEntry {
  readonly listeners: StateListenerSet;
  readonly parts: readonly string[];
}

interface StateNotification {
  readonly changedParts: readonly string[];
  readonly state: StateRecord;
}

interface LegendStateContext {
  readonly emit: (path: StatePath) => void;
  readonly listeners: Map<string, StateListenerEntry>;
  readonly readRootState: () => StateRecord;
  readonly writeRootState: (nextState: StateRecord) => void;
}

export function createLegendStateAdapter(options: LegendStateAdapterOptions = {}): StateAdapter {
  const context = createLegendStateContext(options);
  return {
    capabilities: {
      subscriptions: true,
      computed: false,
      persistence: false,
    },
    get: createGetOperation(context),
    set: createSetOperation(context),
    update: createUpdateOperation(context),
    subscribe: createSubscribeOperation(context),
    delete: createDeleteOperation(context),
  };
}

function createLegendStateContext(options: LegendStateAdapterOptions): LegendStateContext {
  const root$ = observable<{ state: unknown }>({ state: { ...(options.initialState ?? {}) } });
  const listeners = new Map<string, StateListenerEntry>();
  const notifications: StateNotification[] = [];
  const readRootState = (): StateRecord => {
    const currentState = root$.state.get();
    return isPlainStateRecord(currentState) ? currentState : {};
  };
  const writeRootState = (nextState: StateRecord) => {
    root$.state.set(nextState);
  };
  // Re-entrant mutations from listeners are queued so delivery stays ordered.
  let isNotifying = false;
  const emit = (path: StatePath) => {
    const pathResult = normalizePath(path);
    if (!pathResult.ok) return;

    notifications.push({ changedParts: pathResult.parts, state: readRootState() });
    if (isNotifying) return;

    isNotifying = true;
    try {
      while (notifications.length > 0) {
        const notification = notifications.shift();
        if (notification === undefined) continue;
        deliverNotification(listeners, notification);
      }
    } finally {
      isNotifying = false;
    }
  };
  return { emit, listeners, readRootState, writeRootState };
}

function createGetOperation(context: LegendStateContext): StateAdapter['get'] {
  return function get<TValue extends StateValue = StateValue>(
    path: StatePath,
  ): StateResult<TValue | undefined> {
    const pathResult = normalizePath(path);
    if (!pathResult.ok) return pathResult;
    const value = readPath(context.readRootState(), pathResult.parts);
    return createStateDataResult<TValue | undefined>(value as TValue | undefined);
  };
}

function createSetOperation(context: LegendStateContext): StateAdapter['set'] {
  return function set<TValue extends StateValue = StateValue>(
    path: StatePath,
    value: TValue,
  ): StateResult {
    const pathResult = normalizePath(path);
    if (!pathResult.ok) return pathResult;
    const nextStateResult = setPath(context.readRootState(), pathResult.parts, value);
    if (!nextStateResult.ok) return nextStateResult;
    context.writeRootState(nextStateResult.data);
    context.emit(path);
    return { ok: true };
  };
}

function createUpdateOperation(context: LegendStateContext): NonNullable<StateAdapter['update']> {
  return function update<TValue extends StateValue = StateValue>(
    path: StatePath,
    stateUpdate: StateUpdate,
  ): StateResult<TValue> {
    const pathResult = normalizePath(path);
    if (!pathResult.ok) return pathResult;
    const rootState = context.readRootState();
    const updateResult = applyStateUpdate(readPath(rootState, pathResult.parts), stateUpdate);
    if (!updateResult.ok) return updateResult;
    const nextStateResult = setPath(rootState, pathResult.parts, updateResult.data);
    if (!nextStateResult.ok) return nextStateResult;
    context.writeRootState(nextStateResult.data);
    context.emit(path);
    return createStateDataResult(updateResult.data as TValue);
  };
}

function createSubscribeOperation(context: LegendStateContext): StateAdapter['subscribe'] {
  return function subscribe<TValue extends StateValue = StateValue>(
    path: StatePath,
    listener: StateListener<TValue>,
  ): StateResult<StateSubscription> {
    const pathResult = normalizePath(path);
    if (!pathResult.ok) return pathResult;
    const key = pathPartsToKey(pathResult.parts);
    const entry = context.listeners.get(key) ?? {
      listeners: new Set<(value: StateValue | undefined) => void>(),
      parts: pathResult.parts,
    };
    const wrappedListener = (value: StateValue | undefined) => {
      listener({ path, value: value as TValue | undefined });
    };
    entry.listeners.add(wrappedListener);
    context.listeners.set(key, entry);
    const subscription: StateSubscription = {
      unsubscribe() {
        entry.listeners.delete(wrappedListener);
        if (entry.listeners.size === 0) {
          context.listeners.delete(key);
        }
      },
    };
    return { ok: true, data: subscription };
  };
}

function createDeleteOperation(context: LegendStateContext): NonNullable<StateAdapter['delete']> {
  return function deleteState(path: StatePath): StateResult {
    const pathResult = normalizePath(path);
    if (!pathResult.ok) return pathResult;
    const nextStateResult = deletePath(context.readRootState(), pathResult.parts);
    if (!nextStateResult.ok) return nextStateResult;
    context.writeRootState(nextStateResult.data);
    context.emit(path);
    return { ok: true };
  };
}

function normalizePath(path: StatePath): PathResolutionResult {
  const parts = typeof path === 'string' ? path.split('.') : [...path];
  const normalized = parts.map((part: string) => part.trim()).filter(Boolean);

  if (normalized.length === 0) {
    return createError('invalid_path', 'State path must contain at least one segment.');
  }

  return {
    ok: true,
    parts: normalized,
  };
}

/*** Builds a segment-based identity so paths such as `["a.b"]` and `["a", "b"]` never collide. */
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

/*** Notifies every related subscription with the value read from the notification's state. */
function deliverNotification(
  listeners: ReadonlyMap<string, StateListenerEntry>,
  notification: StateNotification,
): void {
  for (const entry of [...listeners.values()]) {
    if (!areStatePathsRelated(notification.changedParts, entry.parts)) continue;

    const value = readPath(notification.state, entry.parts);
    for (const listener of [...entry.listeners]) {
      listener(value);
    }
  }
}

function readPath(source: StateRecord, parts: readonly string[]): StateValue | undefined {
  let current: StateValue | undefined = source;

  for (const part of parts) {
    if (!isPlainStateRecord(current)) {
      return undefined;
    }

    current = Reflect.get(current, part);
  }

  return current;
}

function setPath(
  source: StateRecord,
  parts: readonly string[],
  value: StateValue,
): StateResult<StateRecord> {
  const [head, ...tail] = parts;
  if (!head) {
    return createError('invalid_path', 'State path must contain at least one segment.');
  }

  if (tail.length === 0) {
    return {
      ok: true,
      data: {
        ...source,
        [head]: value,
      },
    };
  }

  const existing = Reflect.get(source, head) as StateValue | undefined;
  const child = existing === undefined ? {} : existing;
  if (!isPlainStateRecord(child)) {
    return createError(
      'path_conflict',
      `Cannot set nested state below non-object path segment "${head}".`,
    );
  }

  const childResult = setPath(child, tail, value);
  if (!childResult.ok) return childResult;

  return {
    ok: true,
    data: {
      ...source,
      [head]: childResult.data,
    },
  };
}

function deletePath(source: StateRecord, parts: readonly string[]): StateResult<StateRecord> {
  const [head, ...tail] = parts;
  if (!head) {
    return createError('invalid_path', 'State path must contain at least one segment.');
  }

  if (tail.length === 0) {
    return {
      ok: true,
      data: Object.fromEntries(Object.entries(source).filter(([key]) => key !== head)),
    };
  }

  const existing = Reflect.get(source, head) as StateValue | undefined;
  if (existing === undefined) {
    return { ok: true, data: source };
  }

  if (!isPlainStateRecord(existing)) {
    return createError(
      'path_conflict',
      `Cannot remove nested state below non-object path segment "${head}".`,
    );
  }

  const childResult = deletePath(existing, tail);
  if (!childResult.ok) return childResult;

  return {
    ok: true,
    data: {
      ...source,
      [head]: childResult.data,
    },
  };
}

function isPlainStateRecord(value: unknown): value is StateRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function createError(
  code: string,
  message: string,
): { readonly ok: false; readonly error: StateAdapterError } {
  return {
    ok: false,
    error: { code, message },
  };
}

function createStateDataResult<TValue>(data: TValue): StateResult<TValue> {
  const result = {
    ok: true,
    data,
  };

  return result as StateResult<TValue>;
}
