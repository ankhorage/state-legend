import type { StateAdapterError, StateValue } from '@ankhorage/contracts/state';

export type StateRecord = Record<string, StateValue>;

export type PathResolutionResult =
  | { readonly ok: true; readonly parts: readonly string[] }
  | { readonly ok: false; readonly error: StateAdapterError };
