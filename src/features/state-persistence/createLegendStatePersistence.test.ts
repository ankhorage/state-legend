import type { LocalStorePort } from '@ankhorage/store';
import { expect, it } from 'bun:test';

import { createLegendStateAdapter } from '../../index';

it('hydrates only explicitly selected paths', async () => {
  const adapter = createLegendStateAdapter({
    initialState: {
      session: { credential: 'keep-in-memory' },
      workspace: { selectedId: 'initial' },
    },
    persistence: {
      key: 'studio-workspace',
      paths: ['workspace.selectedId'],
      store: createStore('{"workspace":{"selectedId":"persisted"}}'),
    },
  });
  const snapshots: unknown[] = [];
  adapter.subscribe('workspace.selectedId', ({ value }) => snapshots.push(value));

  const hydration = await adapter.persistence?.hydrateAsync();

  expect(hydration).toEqual({ ok: true });
  expect(adapter.get('workspace.selectedId')).toEqual({ ok: true, data: 'persisted' });
  expect(adapter.get('session.credential')).toEqual({ ok: true, data: 'keep-in-memory' });
  expect(snapshots).toEqual(['persisted']);
});

it('keeps synchronous state operations in memory before hydration', () => {
  const writes: string[] = [];
  const adapter = createLegendStateAdapter({
    persistence: {
      key: 'workspace',
      paths: ['workspace.selectedId'],
      store: createStore(undefined, writes),
    },
  });

  expect(adapter.set('workspace.selectedId', 'project-1')).toEqual({ ok: true });
  expect(adapter.get('workspace.selectedId')).toEqual({ ok: true, data: 'project-1' });
  expect(writes).toEqual([]);
  expect(adapter.persistence?.getStatus()).toEqual({ state: 'idle' });
});

it('persists selected state after explicit hydration', async () => {
  const writes: string[] = [];
  const adapter = createLegendStateAdapter({
    persistence: {
      key: 'workspace',
      paths: ['workspace.selectedId'],
      store: createStore(undefined, writes),
    },
  });

  await adapter.persistence?.hydrateAsync();
  adapter.set('workspace.selectedId', 'project-1');
  adapter.set('session.credential', 'never-stored');
  await waitFor(() => writes.length === 1);

  expect(writes).toEqual(['{"workspace":{"selectedId":"project-1"}}']);
});

it('keeps persistence writes ordered', async () => {
  const writes: string[] = [];
  const firstWrite = Promise.withResolvers<{ readonly data: undefined; readonly ok: true }>();
  const secondWrite = Promise.withResolvers<{ readonly data: undefined; readonly ok: true }>();
  const store: LocalStorePort = {
    read: () => ({ data: undefined, ok: true }),
    remove: () => ({ data: undefined, ok: true }),
    write: (_key, value) => {
      writes.push(value);
      return writes.length === 1 ? firstWrite.promise : secondWrite.promise;
    },
  };
  const adapter = createLegendStateAdapter({
    persistence: { key: 'workspace', paths: ['workspace.selectedId'], store },
  });

  await adapter.persistence?.hydrateAsync();
  adapter.set('workspace.selectedId', 'project-1');
  adapter.set('workspace.selectedId', 'project-2');
  await waitFor(() => writes.length === 1);
  firstWrite.resolve({ data: undefined, ok: true });
  await waitFor(() => writes.length === 2);
  secondWrite.resolve({ data: undefined, ok: true });

  expect(writes).toEqual([
    '{"workspace":{"selectedId":"project-1"}}',
    '{"workspace":{"selectedId":"project-2"}}',
  ]);
});

it('does not rehydrate stale storage after readiness while a write is pending', async () => {
  const write = Promise.withResolvers<{ readonly data: undefined; readonly ok: true }>();
  let reads = 0;
  const adapter = createLegendStateAdapter({
    persistence: {
      key: 'workspace',
      paths: ['workspace.selectedId'],
      store: {
        read: () => {
          reads += 1;
          return {
            data: reads === 1 ? undefined : '{"workspace":{"selectedId":"stale"}}',
            ok: true,
          };
        },
        remove: () => ({ data: undefined, ok: true }),
        write: () => write.promise,
      },
    },
  });

  await adapter.persistence?.hydrateAsync();
  adapter.set('workspace.selectedId', 'newer');
  await adapter.persistence?.hydrateAsync();

  expect(reads).toBe(1);
  expect(adapter.get('workspace.selectedId')).toEqual({ ok: true, data: 'newer' });
  write.resolve({ data: undefined, ok: true });
});

it('shares concurrent hydration', async () => {
  const read = Promise.withResolvers<{ readonly data: string | undefined; readonly ok: true }>();
  const adapter = createLegendStateAdapter({
    persistence: {
      key: 'workspace',
      paths: ['workspace.selectedId'],
      store: {
        read: () => read.promise,
        remove: () => ({ data: undefined, ok: true }),
        write: () => ({ data: undefined, ok: true }),
      },
    },
  });

  const first = adapter.persistence?.hydrateAsync();
  const second = adapter.persistence?.hydrateAsync();
  read.resolve({ data: '{"workspace":{"selectedId":"persisted"}}', ok: true });

  expect(await first).toEqual({ ok: true });
  expect(await second).toEqual({ ok: true });
  expect(adapter.get('workspace.selectedId')).toEqual({ ok: true, data: 'persisted' });
});

it('exposes persistence read failures', async () => {
  const statuses: unknown[] = [];
  const adapter = createLegendStateAdapter({
    persistence: {
      key: 'workspace',
      paths: ['workspace.selectedId'],
      store: {
        read: () => ({ error: { code: 'read_failed', message: 'Read failed.' }, ok: false }),
        remove: () => ({ data: undefined, ok: true }),
        write: () => ({ error: { code: 'write_failed', message: 'Write failed.' }, ok: false }),
      },
    },
  });
  adapter.persistence?.subscribe((status) => statuses.push(status));

  expect(await adapter.persistence?.hydrateAsync()).toEqual({
    error: { code: 'persistence_read_failed', message: 'Selected state persistence failed.' },
    ok: false,
  });
  expect(statuses).toEqual([
    { state: 'hydrating' },
    {
      error: { code: 'persistence_read_failed', message: 'Selected state persistence failed.' },
      state: 'failed',
    },
  ]);
});

it('exposes persistence write failures', async () => {
  const statuses: unknown[] = [];
  const adapter = createLegendStateAdapter({
    persistence: {
      key: 'workspace',
      paths: ['workspace.selectedId'],
      store: {
        read: () => ({ data: undefined, ok: true }),
        remove: () => ({ data: undefined, ok: true }),
        write: () => ({ error: { code: 'write_failed', message: 'Write failed.' }, ok: false }),
      },
    },
  });
  adapter.persistence?.subscribe((status) => statuses.push(status));

  await adapter.persistence?.hydrateAsync();
  adapter.set('workspace.selectedId', 'project-1');
  await waitFor(() => adapter.persistence?.getStatus().state === 'failed');

  expect(statuses.at(-1)).toEqual({
    error: { code: 'persistence_write_failed', message: 'Selected state persistence failed.' },
    state: 'failed',
  });
});

function createStore(readValue: string | undefined, writes: string[] = []): LocalStorePort {
  return {
    read: () => ({ data: readValue, ok: true }),
    remove: () => ({ data: undefined, ok: true }),
    write: (_key, value) => {
      writes.push(value);
      return { data: undefined, ok: true };
    },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('Expected asynchronous operation to complete.');
}
