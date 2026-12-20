import type {
  StateAdapter,
  StateListener,
  StatePath,
  StateResult,
  StateSubscription,
  StateUpdate,
  StateValue,
} from '@ankhorage/contracts/state';
import { observable } from '@legendapp/state';

import { applyStateUpdate } from './features/state-adapter/applyStateUpdate';
import { statePaths } from './features/state-adapter/statePaths';
import type {
  LegendStatePersistence,
  LegendStatePersistenceOptions,
} from './features/state-persistence/createLegendStatePersistence';
import { createLegendStatePersistence } from './features/state-persistence/createLegendStatePersistence';
import type { StateRecord } from './types/state';

export type {
  LegendStatePersistence,
  LegendStatePersistenceOptions,
  LegendStatePersistenceStatus,
} from './features/state-persistence/createLegendStatePersistence';

export interface LegendStateAdapterOptions {
  readonly initialState?: Record<string, StateValue>;
  readonly persistence?: LegendStatePersistenceOptions;
}

export type LegendStateAdapter = StateAdapter & {
  readonly persistence?: LegendStatePersistence;
};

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

/*** Creates the observable Legend State context behind the StateAdapter boundary. */
function createLegendStateContext(options: LegendStateAdapterOptions): LegendStateContext {
  const root$ = observable<{ state: unknown }>({ state: { ...(options.initialState ?? {}) } });
  const listeners = new Map<string, StateListenerEntry>();
  const notifications: StateNotification[] = [];
  const mutationListeners = new Set<(path: StatePath) => void>();
  const readRootState = (): StateRecord => {
    const currentState = root$.state.get();
    return statePaths.isPlainRecord(currentState) ? currentState : {};
  };
  const writeRootState = (nextState: StateRecord) => root$.state.set(nextState);
  const emit = createEmitter(listeners, notifications, readRootState);
  const stateMutated = (path: StatePath) => {
    emit(path);
    for (const listener of mutationListeners) listener(path);
  };
  return {
    emit,
    listeners,
    readRootState,
    replaceRootState: writeRootState,
    stateMutated,
    subscribeToMutations: (listener) => mutationListeners.add(listener),
    writeRootState,
  };
}

/*** Creates ordered notification delivery that handles re-entrant state mutations. */
function createEmitter(
  listeners: ReadonlyMap<string, StateListenerEntry>,
  notifications: StateNotification[],
  readRootState: () => StateRecord,
): (path: StatePath) => void {
  let isNotifying = false;
  return (path) => {
    const pathResult = statePaths.normalize(path);
    if (!pathResult.ok) return;
    notifications.push({ changedParts: pathResult.parts, state: readRootState() });
    if (isNotifying) return;
    isNotifying = true;
    try {
      while (notifications.length > 0) {
        const notification = notifications.shift();
        if (notification !== undefined) deliverNotification(listeners, notification);
      }
    } finally {
      isNotifying = false;
    }
  };
}

/*** Builds the StateAdapter get operation. */
function createGetOperation(context: LegendStateContext): StateAdapter['get'] {
  return function get<TValue extends StateValue = StateValue>(
    path: StatePath,
  ): StateResult<TValue | undefined> {
    const pathResult = statePaths.normalize(path);
    if (!pathResult.ok) return pathResult;
    return statePaths.createDataResult(
      statePaths.read(context.readRootState(), pathResult.parts) as TValue | undefined,
    );
  };
}

/*** Builds the StateAdapter set operation. */
function createSetOperation(context: LegendStateContext): StateAdapter['set'] {
  return function set<TValue extends StateValue = StateValue>(
    path: StatePath,
    value: TValue,
  ): StateResult {
    const pathResult = statePaths.normalize(path);
    if (!pathResult.ok) return pathResult;
    const nextStateResult = statePaths.set(context.readRootState(), pathResult.parts, value);
    if (!nextStateResult.ok) return nextStateResult;
    context.writeRootState(nextStateResult.data);
    context.stateMutated(path);
    return { ok: true };
  };
}

/*** Builds the StateAdapter append update operation. */
function createUpdateOperation(context: LegendStateContext): NonNullable<StateAdapter['update']> {
  return function update<TValue extends StateValue = StateValue>(
    path: StatePath,
    stateUpdate: StateUpdate,
  ): StateResult<TValue> {
    const pathResult = statePaths.normalize(path);
    if (!pathResult.ok) return pathResult;
    const rootState = context.readRootState();
    const updateResult = applyStateUpdate(
      statePaths.read(rootState, pathResult.parts),
      stateUpdate,
    );
    if (!updateResult.ok) return updateResult;
    const nextStateResult = statePaths.set(rootState, pathResult.parts, updateResult.data);
    if (!nextStateResult.ok) return nextStateResult;
    context.writeRootState(nextStateResult.data);
    context.stateMutated(path);
    return statePaths.createDataResult(updateResult.data as TValue);
  };
}

/*** Builds the StateAdapter subscription operation. */
function createSubscribeOperation(context: LegendStateContext): StateAdapter['subscribe'] {
  return function subscribe<TValue extends StateValue = StateValue>(
    path: StatePath,
    listener: StateListener<TValue>,
  ): StateResult<StateSubscription> {
    const pathResult = statePaths.normalize(path);
    if (!pathResult.ok) return pathResult;
    const key = statePaths.toKey(pathResult.parts);
    const entry = context.listeners.get(key) ?? { listeners: new Set(), parts: pathResult.parts };
    const wrappedListener = (value: StateValue | undefined) =>
      listener({ path, value: value as TValue | undefined });
    entry.listeners.add(wrappedListener);
    context.listeners.set(key, entry);
    return {
      ok: true,
      data: {
        unsubscribe: () => {
          entry.listeners.delete(wrappedListener);
          if (entry.listeners.size === 0) context.listeners.delete(key);
        },
      },
    };
  };
}

/*** Builds the StateAdapter delete operation. */
function createDeleteOperation(context: LegendStateContext): NonNullable<StateAdapter['delete']> {
  return function deleteState(path: StatePath): StateResult {
    const pathResult = statePaths.normalize(path);
    if (!pathResult.ok) return pathResult;
    const nextStateResult = statePaths.delete(context.readRootState(), pathResult.parts);
    if (!nextStateResult.ok) return nextStateResult;
    context.writeRootState(nextStateResult.data);
    context.stateMutated(path);
    return { ok: true };
  };
}

/*** Notifies every related subscription with the value read from the notification's state. */
function deliverNotification(
  listeners: ReadonlyMap<string, StateListenerEntry>,
  notification: StateNotification,
): void {
  for (const entry of [...listeners.values()]) {
    if (!statePaths.areRelated(notification.changedParts, entry.parts)) continue;
    const value = statePaths.read(notification.state, entry.parts);
    for (const listener of [...entry.listeners]) listener(value);
  }
}
