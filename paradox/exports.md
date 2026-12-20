# Public API

## createLegendStateAdapter

Kind: `function`
Module: `src/index.ts`
Source: `src/index.ts:59:1`

Creates an in-memory Legend adapter with optional explicit selected-path persistence.

### Signatures

- `(options?: LegendStateAdapterOptions) => LegendStateAdapter`
  - options: `LegendStateAdapterOptions` (optional)
  - returns: `LegendStateAdapter`

## LegendStateAdapter

Kind: `unknown`
Module: `src/index.ts`
Source: `src/index.ts:32:1`

## LegendStateAdapterOptions

Kind: `type`
Module: `src/index.ts`
Source: `src/index.ts:27:1`

### Members

| Name | Kind | Type | Required | Description |
| --- | --- | --- | --- | --- |
| initialState | property | `Record<string, import("@ankhorage/contracts").SerializableValue> \| undefined` | no |  |
| persistence | property | `LegendStatePersistenceOptions \| undefined` | no |  |

## LegendStatePersistence

Kind: `type`
Module: `src/features/state-persistence/createLegendStatePersistence.ts`
Source: `src/features/state-persistence/createLegendStatePersistence.ts:27:1`

Observes and explicitly initializes selected-path persistence.

### Members

| Name | Kind | Type | Required | Description |
| --- | --- | --- | --- | --- |
| getStatus | method | `() => LegendStatePersistenceStatus` | yes |  |
| hydrateAsync | method | `() => Promise<StateResult>` | yes |  |
| subscribe | method | `(listener: (status: LegendStatePersistenceStatus) => void) => StateSubscription` | yes |  |

## LegendStatePersistenceOptions

Kind: `type`
Module: `src/features/state-persistence/createLegendStatePersistence.ts`
Source: `src/features/state-persistence/createLegendStatePersistence.ts:14:1`

Selects the ordinary state paths persisted through a caller-provided local store.

### Members

| Name | Kind | Type | Required | Description |
| --- | --- | --- | --- | --- |
| key | property | `string` | yes |  |
| paths | property | `readonly StatePath[]` | yes |  |
| store | property | `LocalStorePort` | yes |  |

## LegendStatePersistenceStatus

Kind: `type`
Module: `src/features/state-persistence/createLegendStatePersistence.ts`
Source: `src/features/state-persistence/createLegendStatePersistence.ts:21:1`

Describes whether explicitly configured persistence is ready or failed.

### Members

| Name | Kind | Type | Required | Description |
| --- | --- | --- | --- | --- |
| error | property | `StateAdapterError \| undefined` | no |  |
| state | property | `"idle" \| "hydrating" \| "ready" \| "failed"` | yes |  |
