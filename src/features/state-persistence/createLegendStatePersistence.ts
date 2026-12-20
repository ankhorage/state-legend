import { isSerializableValue } from '@ankhorage/contracts';
import type {
  StateAdapterError,
  StatePath,
  StateResult,
  StateSubscription,
} from '@ankhorage/contracts/state';
import type { LocalStorePort } from '@ankhorage/store';

import type { StateRecord } from '../../types/state';
import { statePaths } from '../state-adapter/statePaths';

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

interface PersistenceContext {
  readonly emit: (path: StatePath) => void;
  readonly readRootState: () => StateRecord;
  readonly replaceRootState: (nextState: StateRecord) => void;
  readonly subscribeToMutations: (listener: (path: StatePath) => void) => void;
}

/*** Creates explicit hydration and ordered selected-path persistence for one adapter context. */
export function createLegendStatePersistence(
  options: LegendStatePersistenceOptions,
  context: PersistenceContext,
): LegendStatePersistence {
  const pathsResult = resolvePersistencePaths(options.paths);
  const statusListeners = new Set<(status: LegendStatePersistenceStatus) => void>();
  const state = {
    hydration: undefined as Promise<StateResult> | undefined,
    status: { state: 'idle' } as LegendStatePersistenceStatus,
    writes: Promise.resolve(),
  };
  const publishStatus = createStatusPublisher(state, statusListeners);
  context.subscribeToMutations(
    createPersistenceMutationListener(options, context, pathsResult, state, publishStatus),
  );
  return {
    getStatus: () => state.status,
    hydrateAsync: () =>
      hydratePersistenceAsync(options, context, pathsResult, state, publishStatus),
    subscribe: createStatusSubscription(statusListeners),
  };
}

/*** Publishes persistence status changes to observers. */
function createStatusPublisher(
  state: { status: LegendStatePersistenceStatus },
  listeners: ReadonlySet<(status: LegendStatePersistenceStatus) => void>,
): (status: LegendStatePersistenceStatus) => void {
  return (status) => {
    state.status = status;
    for (const listener of listeners) listener(status);
  };
}

/*** Builds the mutation boundary that schedules only selected-path writes after readiness. */
function createPersistenceMutationListener(
  options: LegendStatePersistenceOptions,
  context: PersistenceContext,
  pathsResult: StateResult<readonly (readonly string[])[]>,
  state: { status: LegendStatePersistenceStatus; writes: Promise<void> },
  publishStatus: (status: LegendStatePersistenceStatus) => void,
): (path: StatePath) => void {
  return (path) => {
    const changedPath = statePaths.normalize(path);
    if (
      pathsResult.ok &&
      changedPath.ok &&
      state.status.state === 'ready' &&
      pathsResult.data.some((persistedPath) =>
        statePaths.areRelated(changedPath.parts, persistedPath),
      )
    ) {
      scheduleWrite(options, context, pathsResult.data, state, publishStatus);
    }
  };
}

/*** Schedules a selected-state snapshot after all earlier writes settle. */
function scheduleWrite(
  options: LegendStatePersistenceOptions,
  context: PersistenceContext,
  paths: readonly (readonly string[])[],
  state: { writes: Promise<void> },
  publishStatus: (status: LegendStatePersistenceStatus) => void,
): void {
  const serializedState = JSON.stringify(selectPersistedState(context.readRootState(), paths));
  state.writes = state.writes
    .then(async () => {
      const result = await Promise.resolve(options.store.write(options.key, serializedState));
      if (!result.ok) publishStatus(createPersistenceFailure('persistence_write_failed'));
    })
    .catch(() => publishStatus(createPersistenceFailure('persistence_write_failed')));
}

/*** Shares concurrent initialization and makes completed initialization idempotent. */
function hydratePersistenceAsync(
  options: LegendStatePersistenceOptions,
  context: PersistenceContext,
  pathsResult: StateResult<readonly (readonly string[])[]>,
  state: { hydration: Promise<StateResult> | undefined; status: LegendStatePersistenceStatus },
  publishStatus: (status: LegendStatePersistenceStatus) => void,
): Promise<StateResult> {
  if (state.status.state === 'ready') return Promise.resolve({ ok: true });
  if (state.hydration !== undefined) return state.hydration;
  const hydration = initializePersistenceAsync(options, context, pathsResult, publishStatus);
  state.hydration = hydration.finally(() => {
    state.hydration = undefined;
  });
  return state.hydration;
}

/*** Reads, validates, and applies the selected persisted snapshot once. */
async function initializePersistenceAsync(
  options: LegendStatePersistenceOptions,
  context: PersistenceContext,
  pathsResult: StateResult<readonly (readonly string[])[]>,
  publishStatus: (status: LegendStatePersistenceStatus) => void,
): Promise<StateResult> {
  if (!pathsResult.ok) return failInitialization(pathsResult.error, publishStatus);
  if (options.key.trim().length === 0) {
    return failInitialization(
      { code: 'invalid_persistence_key', message: 'Persistence key must not be empty.' },
      publishStatus,
    );
  }
  publishStatus({ state: 'hydrating' });
  try {
    const readResult = await Promise.resolve(options.store.read(options.key));
    return applyReadResult(readResult, context, pathsResult.data, publishStatus);
  } catch {
    return failInitialization(createPersistenceError('persistence_read_failed'), publishStatus);
  }
}

/*** Applies one local-store read result to the selected in-memory paths. */
function applyReadResult(
  readResult: Awaited<ReturnType<LocalStorePort['read']>>,
  context: PersistenceContext,
  paths: readonly (readonly string[])[],
  publishStatus: (status: LegendStatePersistenceStatus) => void,
): StateResult {
  if (!readResult.ok)
    return failInitialization(createPersistenceError('persistence_read_failed'), publishStatus);
  if (readResult.data === undefined) {
    publishStatus({ state: 'ready' });
    return { ok: true };
  }
  const parsed = parsePersistedState(readResult.data);
  if (!parsed.ok) return failInitialization(parsed.error, publishStatus);
  const hydratedState = applyPersistedState(context.readRootState(), parsed.data, paths);
  if (!hydratedState.ok) return failInitialization(hydratedState.error, publishStatus);
  context.replaceRootState(hydratedState.data);
  for (const path of paths) context.emit(path);
  publishStatus({ state: 'ready' });
  return { ok: true };
}

/*** Publishes and returns one failed hydration result. */
function failInitialization(
  error: StateAdapterError,
  publishStatus: (status: LegendStatePersistenceStatus) => void,
): StateResult {
  publishStatus({ error, state: 'failed' });
  return { error, ok: false };
}

/*** Creates a status subscription without exposing persistence internals. */
function createStatusSubscription(
  listeners: Set<(status: LegendStatePersistenceStatus) => void>,
): LegendStatePersistence['subscribe'] {
  return (listener) => {
    listeners.add(listener);
    return {
      unsubscribe: () => {
        listeners.delete(listener);
      },
    };
  };
}

/*** Validates persistence paths so only an explicit, non-overlapping state selection is stored. */
function resolvePersistencePaths(
  paths: readonly StatePath[],
): StateResult<readonly (readonly string[])[]> {
  if (paths.length === 0)
    return statePaths.createError(
      'invalid_persistence_path',
      'Persistence requires at least one state path.',
    );
  const results = paths.map(statePaths.normalize);
  for (const result of results) {
    if (!result.ok) return result;
  }
  const resolvedPaths = results.flatMap((result) => (result.ok ? [result.parts] : []));
  const hasRelatedPaths = resolvedPaths.some((path, index) =>
    resolvedPaths.some(
      (otherPath, otherIndex) => index !== otherIndex && statePaths.areRelated(path, otherPath),
    ),
  );
  return hasRelatedPaths
    ? statePaths.createError(
        'invalid_persistence_path',
        'Persistence paths must not overlap or repeat one another.',
      )
    : statePaths.createDataResult(resolvedPaths);
}

/*** Selects only configured state paths for serialization through the ordinary local-store port. */
function selectPersistedState(
  state: StateRecord,
  paths: readonly (readonly string[])[],
): StateRecord {
  return paths.reduce<StateRecord>((selectedState, path) => {
    const value = statePaths.read(state, path);
    const result = value === undefined ? undefined : statePaths.set(selectedState, path, value);
    return result?.ok ? result.data : selectedState;
  }, {});
}

/*** Parses and validates a serializable selected-state snapshot from the local-store port. */
function parsePersistedState(serializedState: string): StateResult<StateRecord> {
  try {
    const parsed: unknown = JSON.parse(serializedState);
    return statePaths.isPlainRecord(parsed) && isSerializableValue(parsed)
      ? statePaths.createDataResult(parsed)
      : statePaths.createError(
          'persistence_invalid_data',
          'Persisted state is not a serializable record.',
        );
  } catch {
    return statePaths.createError('persistence_invalid_data', 'Persisted state is not valid JSON.');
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
    const value = statePaths.read(persistedState, path);
    return value === undefined
      ? statePaths.delete(stateResult.data, path)
      : statePaths.set(stateResult.data, path, value);
  }, statePaths.createDataResult(currentState));
}

/*** Creates an observable failure without exposing persisted data or provider details. */
function createPersistenceFailure(code: string): LegendStatePersistenceStatus {
  return { error: createPersistenceError(code), state: 'failed' };
}

/*** Creates the public error value for one persistence failure. */
function createPersistenceError(code: string): StateAdapterError {
  return { code, message: 'Selected state persistence failed.' };
}
