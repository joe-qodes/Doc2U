import type { SyncChangesResponse } from '@doc2u/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { OutboxRecord } from './outbox';
import { SyncEngine, type SyncStore, type SyncTransport } from './sync-engine';

const operation = (id: string): OutboxRecord => ({
  operation_id: id,
  resource_type: 'NOTE_DRAFT_UPSERT',
  resource_id: `note-${id}`,
  base_version: 0,
  payload: {},
  status: 'IN_FLIGHT',
  attempts: 1,
  created_at_ms: 0,
  next_retry_at_ms: 0,
});
const emptyPage: SyncChangesResponse = { changes: [], next_cursor: '7', has_more: false };

function setup(claims: OutboxRecord[][]) {
  const store = {
    claimDispatchable: vi.fn(async () => claims.shift() ?? []),
    settle: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    readCursor: vi.fn(async () => '5' as string | null),
    applyChanges: vi.fn(async () => {}),
    resetCursor: vi.fn(async () => {}),
    recordSuccessfulSync: vi.fn(async () => {}),
  } satisfies SyncStore;
  const transport = {
    submit: vi.fn<SyncTransport['submit']>(async ({ operations }) => ({
      results: operations.map((o) => ({
        outcome: 'APPLIED' as const,
        operation_id: o.operation_id,
        version: 1,
      })),
    })),
    pull: vi.fn<SyncTransport['pull']>(async () => emptyPage),
    isResyncRequired: (e: unknown) => e === 'gone',
  };
  const engine = new SyncEngine({
    store,
    transport,
    runExclusive: (work) => work(),
    now: () => 1_000,
    random: () => 0,
  });
  return { store, transport, engine };
}

describe('SyncEngine', () => {
  it('pushes, settles, then pulls from the saved cursor', async () => {
    const { engine, store, transport } = setup([[operation('a')]]);
    await engine.sync();
    expect(store.settle).toHaveBeenCalledOnce();
    expect(transport.pull).toHaveBeenCalledWith('5');
    expect(store.recordSuccessfulSync).toHaveBeenCalledWith(1_000);
  });

  it('releases operations for a later retry when the request fails', async () => {
    const { engine, store, transport } = setup([[operation('a')]]);
    transport.submit.mockRejectedValueOnce(new Error('offline'));
    await expect(engine.sync()).rejects.toThrow('offline');
    expect(store.release).toHaveBeenCalledWith(operation('a'), 2_000);
    expect(store.settle).not.toHaveBeenCalled();
    expect(store.recordSuccessfulSync).not.toHaveBeenCalled();
  });

  it('releases an operation the server left out of its answer', async () => {
    const { engine, store, transport } = setup([[operation('a')]]);
    transport.submit.mockResolvedValueOnce({ results: [] });
    await engine.sync();
    expect(store.release).toHaveBeenCalledOnce();
  });

  it('restarts the pull once when the server no longer knows the cursor', async () => {
    const { engine, store, transport } = setup([]);
    transport.pull.mockRejectedValueOnce('gone');
    await engine.sync();
    expect(store.resetCursor).toHaveBeenCalledOnce();
    expect(transport.pull.mock.calls.map(([c]) => c)).toEqual(['5', null]);
  });
});
