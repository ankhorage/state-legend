import { isSerializableValue } from '@ankhorage/contracts';
import type { StateResult, StateUpdate, StateValue } from '@ankhorage/contracts/state';

/*** Applies one supported atomic update without observing an intermediate state. */
export function applyStateUpdate(
  value: StateValue | undefined,
  stateUpdate: StateUpdate,
): StateResult<StateValue> {
  if (value !== undefined && !isStateValueArray(value)) {
    return {
      ok: false,
      error: {
        code: 'incompatible_value',
        message: 'Append updates require an existing array state value.',
      },
    };
  }

  const data: StateValue = [...(value ?? []), stateUpdate.value];
  return { ok: true, data };
}

/*** Narrows a serializable value to an element-preserving state array. */
function isStateValueArray(value: StateValue): value is readonly StateValue[] {
  return Array.isArray(value) && value.every(isSerializableValue);
}
