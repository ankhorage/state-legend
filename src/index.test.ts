import { expect, it } from 'bun:test';

import { createLegendStateAdapter } from './index';

it('createLegendStateAdapter supports path-based set and get', () => {
  const adapter = createLegendStateAdapter();

  const setResult = adapter.set(['forms', 'contact', 'values'], {
    firstname: 'Fabio',
    newsletter: true,
  });
  const getResult = adapter.get(['forms', 'contact', 'values']);

  expect(setResult).toEqual({ ok: true });
  expect(getResult).toEqual({
    ok: true,
    data: {
      firstname: 'Fabio',
      newsletter: true,
    },
  });
});

it('createLegendStateAdapter supports initial state and string paths', () => {
  const adapter = createLegendStateAdapter({
    initialState: {
      session: {
        user: {
          id: 'user-1',
        },
      },
    },
  });

  expect(adapter.get('session.user.id')).toEqual({ ok: true, data: 'user-1' });
});

it('createLegendStateAdapter notifies subscribers on set', () => {
  const adapter = createLegendStateAdapter();
  const snapshots: unknown[] = [];
  const subscriptionResult = adapter.subscribe('counter.value', ({ value }) => {
    snapshots.push(value);
  });

  expect(subscriptionResult.ok).toBe(true);

  adapter.set('counter.value', 1);
  adapter.set('counter.value', 2);

  expect(snapshots).toEqual([1, 2]);
});

it('createLegendStateAdapter stops notifying after unsubscribe', async () => {
  const adapter = createLegendStateAdapter();
  const snapshots: unknown[] = [];
  const subscriptionResult = adapter.subscribe('counter.value', ({ value }) => {
    snapshots.push(value);
  });

  if (!subscriptionResult.ok) {
    throw new Error('Expected subscription to succeed.');
  }

  adapter.set('counter.value', 1);
  await subscriptionResult.data.unsubscribe();
  adapter.set('counter.value', 2);

  expect(snapshots).toEqual([1]);
});

it('createLegendStateAdapter deletes values and notifies subscribers', () => {
  const adapter = createLegendStateAdapter({
    initialState: {
      session: {
        user: {
          id: 'user-1',
        },
      },
    },
  });
  const snapshots: unknown[] = [];
  adapter.subscribe('session.user', ({ value }) => {
    snapshots.push(value);
  });

  const deleteResult = adapter.delete?.('session.user');

  expect(deleteResult).toEqual({ ok: true });
  expect(adapter.get('session.user')).toEqual({ ok: true, data: undefined });
  expect(snapshots).toEqual([undefined]);
});

it('createLegendStateAdapter returns deterministic errors for empty paths', () => {
  const adapter = createLegendStateAdapter();

  expect(adapter.get('')).toEqual({
    ok: false,
    error: {
      code: 'invalid_path',
      message: 'State path must contain at least one segment.',
    },
  });
});

it('createLegendStateAdapter returns deterministic errors for nested path conflicts', () => {
  const adapter = createLegendStateAdapter({
    initialState: {
      session: 'invalid',
    },
  });

  expect(adapter.set('session.user.id', 'user-1')).toEqual({
    ok: false,
    error: {
      code: 'path_conflict',
      message: 'Cannot set nested state below non-object path segment "session".',
    },
  });
});

it('createLegendStateAdapter notifies ancestor and descendant subscribers', () => {
  const adapter = createLegendStateAdapter({
    initialState: { session: { user: { id: 'user-1' } } },
  });
  const parent: unknown[] = [];
  const child: unknown[] = [];
  const sibling: unknown[] = [];
  adapter.subscribe('session', ({ value }) => parent.push(value));
  adapter.subscribe('session.user.id', ({ value }) => child.push(value));
  adapter.subscribe('session.other', ({ value }) => sibling.push(value));

  adapter.set('session.user.id', 'user-2');
  adapter.set('session.user', { id: 'user-3' });

  expect(parent).toEqual([{ user: { id: 'user-2' } }, { user: { id: 'user-3' } }]);
  expect(child).toEqual(['user-2', 'user-3']);
  expect(sibling).toEqual([]);
});

it('createLegendStateAdapter notifies related subscribers on delete', () => {
  const adapter = createLegendStateAdapter({
    initialState: { session: { user: { id: 'user-1' } } },
  });
  const child: unknown[] = [];
  adapter.subscribe('session.user.id', ({ value }) => child.push(value));

  adapter.delete?.('session.user');

  expect(child).toEqual([undefined]);
});

it('createLegendStateAdapter keeps segment paths with dots distinct from nested paths', () => {
  const adapter = createLegendStateAdapter();
  const dotted: unknown[] = [];
  const nested: unknown[] = [];
  adapter.subscribe(['a.b'], ({ value }) => dotted.push(value));
  adapter.subscribe(['a', 'b'], ({ value }) => nested.push(value));

  adapter.set(['a', 'b'], 1);

  expect(dotted).toEqual([]);
  expect(nested).toEqual([1]);
});

it('createLegendStateAdapter unsubscribes only the targeted listener', () => {
  const adapter = createLegendStateAdapter();
  const first: unknown[] = [];
  const second: unknown[] = [];
  const subscription = adapter.subscribe('x', ({ value }) => first.push(value));
  adapter.subscribe('x', ({ value }) => second.push(value));
  if (!subscription.ok) throw new Error('Expected subscription to succeed.');

  void subscription.data.unsubscribe();
  adapter.set('x', 1);

  expect(first).toEqual([]);
  expect(second).toEqual([1]);
});

it('createLegendStateAdapter applies append updates and notifies related subscribers', () => {
  const adapter = createLegendStateAdapter();
  const exact: unknown[] = [];
  const parent: unknown[] = [];
  adapter.subscribe('list.items', ({ value }) => exact.push(value));
  adapter.subscribe('list', ({ value }) => parent.push(value));

  const first = adapter.update?.('list.items', { kind: 'append', value: 'a' });
  const second = adapter.update?.('list.items', { kind: 'append', value: { id: 1 } });

  expect(first).toEqual({ ok: true, data: ['a'] });
  expect(second).toEqual({ ok: true, data: ['a', { id: 1 }] });
  expect(adapter.get('list.items')).toEqual({ ok: true, data: ['a', { id: 1 }] });
  expect(exact).toEqual([['a'], ['a', { id: 1 }]]);
  expect(parent).toEqual([{ items: ['a'] }, { items: ['a', { id: 1 }] }]);
});

it('createLegendStateAdapter rejects incompatible append updates without mutating state', () => {
  const adapter = createLegendStateAdapter({ initialState: { list: 'text', parent: 1 } });
  const snapshots: unknown[] = [];
  adapter.subscribe('list', ({ value }) => snapshots.push(value));

  expect(adapter.update?.('list', { kind: 'append', value: 1 })).toEqual({
    ok: false,
    error: {
      code: 'incompatible_value',
      message: 'Append updates require an existing array state value.',
    },
  });
  expect(adapter.update?.('parent.items', { kind: 'append', value: 1 })).toEqual({
    ok: false,
    error: {
      code: 'path_conflict',
      message: 'Cannot set nested state below non-object path segment "parent".',
    },
  });
  expect(adapter.update?.('', { kind: 'append', value: 1 })).toMatchObject({
    ok: false,
    error: { code: 'invalid_path' },
  });
  expect(adapter.get('list')).toEqual({ ok: true, data: 'text' });
  expect(snapshots).toEqual([]);
});

it('createLegendStateAdapter delivers re-entrant notifications in order', () => {
  const adapter = createLegendStateAdapter();
  const seen: unknown[] = [];
  adapter.subscribe('counter', ({ value }) => {
    seen.push(['first', value]);
    if (value === 1) adapter.set('counter', 2);
  });
  adapter.subscribe('counter', ({ value }) => seen.push(['second', value]));

  adapter.set('counter', 1);

  expect(seen).toEqual([
    ['first', 1],
    ['second', 1],
    ['first', 2],
    ['second', 2],
  ]);
});
