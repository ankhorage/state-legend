import { isSerializableValue } from '@ankhorage/contracts';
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
import type { LocalStorePort } from '@ankhorage/store';
import { observable } from '@legendapp/state';

import { applyStateUpdate } from './features/state-adapter/applyStateUpdate';

export interface LegendStateAdapterOptions {
  readonly initialState?: Record<string, StateValue>;
  readonly persistence?: LegendStatePersistenceOptions;
}

/*** Selects the ordinary state paths persisted through a caller-provided local store. */
export interface LegendStatePersistenceOptions {
  readonly key: string;
  readonly paths: readonly StatePath[];
  readonly store: LocalStorePort;
}

/*** Describes whether explicitly configured persistence is ready or failed. */
export interface LegendStatePersistenceStatus {
  readonly error?: StateAdapterError;
  readonly state: 'idle' | 'hydrating' | 'ready' | 'failed';
}

/*** Observes and explicitly initializes selected-path persistence. */
export interface LegendStatePersistence {
  getStatus(): LegendStatePersistenceStatus;
  hydrateAsync(): Promise<StateResult>;
  subscribe(listener: (status: LegendStatePersistenceStatus) => void): StateSubscription;
}

export type LegendStateAdapter = StateAdapter & {
  readonly persistence?: LegendStatePersistence;
};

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
  readonly replaceRootState: (nextState: StateRecord) => void;
  readonly stateMutated: (path: StatePath) => void;
  readonly subscribeToMutations: (listener: (path: StatePath) => void) => void;
  readonly writeRootState: (nextState: StateRecord) => void;
}

/*** Creates an in-memory Legend adapter with optional explicit selected-path persistence. */
export function createLegendStateAdapter(
  options: LegendStateAdapterOptions = {},
): LegendStateAdapter {
  const context = createLegendStateContext(options);
  const persistence = options.persistence
    ? createLegendStatePersistence(options.persistence, context)
    : undefined;
  const adapter: LegendStateAdapter = {
    capabilities: {
      subscriptions: true,
      computed: false,
      persistence: persistence !== undefined,
    },
    get: createGetOperation(context),
    set: createSetOperation(context),
    update: createUpdateOperation(context),
    subscribe: createSubscribeOperation(context),
    delete: createDeleteOperation(context),
  };
  return persistence ? { ...adapter, persistence } : adapter;
}

function createLegendStateContext(options: LegendStateAdapterOptions): LegendStateContext {
  const root$ = observable<{ state: unknown }>({ state: { ...(options.initialState ?? {}) } });
  const listeners = new Map<string, StateListenerEntry>();
  const notifications: StateNotification[] = [];
  const mutationListeners = new Set<(path: StatePath) => void>();
  const readRootState = (): StateRecord => {
    const currentState = root$.state.get();
    return isPlainStateRecord(currentState) ? currentState : {};
  };
  const writeRootState = (nextState: StateRecord) => {
    root$.state.set(nextState);
  };
  const replaceRootState = writeRootState;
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
  const stateMutated = (path: StatePath) => {
    emit(path);
    for (const listener of mutationListeners) {
      listener(path);
    }
  };
  const subscribeToMutations = (listener: (path: StatePath) => void) => {
    mutationListeners.add(listener);
  };
  return {
    emit,
    listeners,
    readRootState,
    replaceRootState,
    stateMutated,
    subscribeToMutations,
    writeRootState,
  };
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
    context.stateMutated(path);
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
    context.stateMutated(path);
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
    context.stateMutated(path);
    return { ok: true };
  };
}

/*** Creates the explicit hydration and ordered selected-path persistence boundary. */
function createLegendStatePersistence(
  options: LegendStatePersistenceOptions,
  context: LegendStateContext,
): LegendStatePersistence {
  const pathsResult = resolvePersistencePaths(options.paths);
  const statusListeners = new Set<(status: LegendStatePersistenceStatus) => void>();
  const pendingWrites = { value: Promise.resolve() };
  const persistence = { status: { state: 'idle' } as LegendStatePersistenceStatus };
  const publishStatus = (status: LegendStatePersistenceStatus) => {
    persistence.status = status;
    for (const listener of statusListeners) listener(status);
  };
  const persistAsync = () => {
    if (!pathsResult.ok || persistence.status.state !== 'ready') return;

    const serializedState = JSON.stringify(
      selectPersistedState(context.readRootState(), pathsResult.data),
    );
    pendingWrites.value = pendingWrites.value
      .then(async () => {
        const result = await Promise.resolve(options.store.write(options.key, serializedState));
        if (!result.ok) {
          publishStatus(createPersistenceFailure('persistence_write_failed'));
        }
      })
      .catch(() => {
        publishStatus(createPersistenceFailure('persistence_write_failed'));
      });
  };
  context.subscribeToMutations((path) => {
    if (!pathsResult.ok) return;
    const changedPath = normalizePath(path);
    if (
      changedPath.ok &&
      pathsResult.data.some((persistencePath) =>
        areStatePathsRelated(changedPath.parts, persistencePath),
      )
    ) {
      persistAsync();
    }
  });
  return {
    getStatus() {
      return persistence.status;
    },
    async hydrateAsync(): Promise<StateResult> {
      if (!pathsResult.ok) {
        publishStatus({ error: pathsResult.error, state: 'failed' });
        return { error: pathsResult.error, ok: false };
      }
      if (options.key.trim().length === 0) {
        const error = createError('invalid_persistence_key', 'Persistence key must not be empty.');
        publishStatus({ error: error.error, state: 'failed' });
        return error;
      }

      publishStatus({ state: 'hydrating' });
      try {
        const readResult = await Promise.resolve(options.store.read(options.key));
        if (!readResult.ok) {
          const error = createPersistenceFailure('persistence_read_failed');
          publishStatus(error);
          return { error: error.error as StateAdapterError, ok: false };
        }
        if (readResult.data === undefined) {
          publishStatus({ state: 'ready' });
          return { ok: true };
        }
        const parsed = parsePersistedState(readResult.data);
        if (!parsed.ok) {
          publishStatus({ error: parsed.error, state: 'failed' });
          return { error: parsed.error, ok: false };
        }
        const hydratedState = applyPersistedState(
          context.readRootState(),
          parsed.data,
          pathsResult.data,
        );
        if (!hydratedState.ok) {
          publishStatus({ error: hydratedState.error, state: 'failed' });
          return hydratedState;
        }
        context.replaceRootState(hydratedState.data);
        for (const persistencePath of pathsResult.data) context.emit(persistencePath);
        publishStatus({ state: 'ready' });
        return { ok: true };
      } catch {
        const error = createPersistenceFailure('persistence_read_failed');
        publishStatus(error);
        return { error: error.error as StateAdapterError, ok: false };
      }
    },
    subscribe(listener) {
      statusListeners.add(listener);
      return {
        unsubscribe() {
          statusListeners.delete(listener);
        },
      };
    },
  };
}

/*** Validates persistence paths so only an explicit, non-overlapping state selection is stored. */
function resolvePersistencePaths(
  paths: readonly StatePath[],
): StateResult<readonly (readonly string[])[]> {
  if (paths.length === 0) {
    return createError('invalid_persistence_path', 'Persistence requires at least one state path.');
  }
  const results = paths.map(normalizePath);
  const invalidPath = results.find((result) => !result.ok);
  if (invalidPath && !invalidPath.ok) return invalidPath;
  const resolvedPaths = results.flatMap((result) => (result.ok ? [result.parts] : []));
  const hasRelatedPaths = resolvedPaths.some((path, index) =>
    resolvedPaths.some(
      (otherPath, otherIndex) => index !== otherIndex && areStatePathsRelated(path, otherPath),
    ),
  );
  if (hasRelatedPaths) {
    return createError(
      'invalid_persistence_path',
      'Persistence paths must not overlap or repeat one another.',
    );
  }
  return createStateDataResult(resolvedPaths);
}

/*** Selects only configured state paths for serialization through the ordinary local-store port. */
function selectPersistedState(
  state: StateRecord,
  paths: readonly (readonly string[])[],
): StateRecord {
  return paths.reduce<StateRecord>((selectedState, path) => {
    const value = readPath(state, path);
    if (value === undefined) return selectedState;
    const result = setPath(selectedState, path, value);
    return result.ok ? result.data : selectedState;
  }, {});
}

/*** Parses and validates a serializable selected-state snapshot from the local-store port. */
function parsePersistedState(serializedState: string): StateResult<StateRecord> {
  try {
    const parsed: unknown = JSON.parse(serializedState);
    if (!isPlainStateRecord(parsed) || !isSerializableValue(parsed)) {
      return createError(
        'persistence_invalid_data',
        'Persisted state is not a serializable record.',
      );
    }
    return createStateDataResult(parsed);
  } catch {
    return createError('persistence_invalid_data', 'Persisted state is not valid JSON.');
  }
}

/*** Applies only configured persisted paths, including persisted removals, to the current state. */
function applyPersistedState(
  currentState: StateRecord,
  persistedState: StateRecord,
  paths: readonly (readonly string[])[],
): StateResult<StateRecord> {
  return paths.reduce<StateResult<StateRecord>>((stateResult, path) => {
    if (!stateResult.ok) return stateResult;
    const value = readPath(persistedState, path);
    return value === undefined
      ? deletePath(stateResult.data, path)
      : setPath(stateResult.data, path, value);
  }, createStateDataResult(currentState));
}

/*** Creates a failure that is observable without exposing persisted data or provider details. */
function createPersistenceFailure(code: string): LegendStatePersistenceStatus {
  return {
    error: { code, message: 'Selected state persistence failed.' },
    state: 'failed',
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
