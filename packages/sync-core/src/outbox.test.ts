import { describe, expect, it } from 'vitest';
import {
  planEdit,
  selectDispatchable,
  splitIntoBatches,
  type OutboxEntry,
  type OutboxRecord,
} from './outbox';

const entry = (over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  operation_id: 'op-1',
  resource_type: 'NOTE_DRAFT_UPSERT',
  resource_id: 'note-1',
  base_version: 3,
  status: 'PENDING',
  attempts: 0,
  created_at_ms: 100,
  next_retry_at_ms: 0,
  ...over,
});
const edit = {
  operation_id: 'op-new',
  resource_type: 'NOTE_DRAFT_UPSERT' as const,
  resource_id: 'note-1',
  base_version: 3,
  now_ms: 50,
};

describe('planEdit', () => {
  it('reuses the waiting operation, so many offline edits stay one operation', () => {
    expect(planEdit([entry()], edit).entry.operation_id).toBe('op-1');
  });

  it.each([
    ['in flight', entry({ status: 'IN_FLIGHT', attempts: 1 })],
    ['sent before without an answer', entry({ attempts: 1 })],
  ])('never changes an operation that is %s', (_label, sent) => {
    const plan = planEdit([sent], edit);
    expect(plan.entry.operation_id).toBe('op-new');
    expect(plan.removeOperationIds).toEqual([]);
    // Orders after its predecessor even when the device clock moved backwards.
    expect(plan.entry.created_at_ms).toBeGreaterThan(sent.created_at_ms);
  });

  it('replaces a rejected operation', () => {
    expect(planEdit([entry({ status: 'REJECTED', attempts: 1 })], edit)).toMatchObject({
      entry: { operation_id: 'op-new' },
      removeOperationIds: ['op-1'],
    });
  });
});

describe('selectDispatchable', () => {
  it('sends only the oldest operation of each resource', () => {
    const followUp = entry({ operation_id: 'op-2', created_at_ms: 101 });
    const other = entry({ operation_id: 'op-3', resource_id: 'note-2', created_at_ms: 102 });
    const ids = selectDispatchable([followUp, other, entry()], 1_000).map((e) => e.operation_id);
    expect(ids).toEqual(['op-1', 'op-3']);
  });

  it('holds a follow-up back while its predecessor waits for a retry', () => {
    const waiting = entry({ attempts: 1, next_retry_at_ms: 5_000 });
    const followUp = entry({ operation_id: 'op-2', created_at_ms: 101 });
    expect(selectDispatchable([waiting, followUp], 1_000)).toEqual([]);
  });

  it('resends an operation left in flight by a crashed run', () => {
    const orphan = entry({ status: 'IN_FLIGHT', attempts: 1, next_retry_at_ms: 9_000 });
    expect(selectDispatchable([orphan], 1_000)).toEqual([orphan]);
  });
});

describe('splitIntoBatches', () => {
  const record = (id: string, body: string): OutboxRecord => ({
    ...entry({ operation_id: id }),
    payload: { body },
  });

  it('respects the operation limit', () => {
    const records = Array.from({ length: 5 }, (_, i) => record(`${i}`, 'x'));
    expect(splitIntoBatches(records, 10_000, 2).map((b) => b.length)).toEqual([2, 2, 1]);
  });

  it('measures UTF-8 bytes, not characters', () => {
    const records = [record('a', 'ɛ'.repeat(300)), record('b', 'ɛ'.repeat(300))];
    const batches = splitIntoBatches(records, 1_000);
    expect(batches).toHaveLength(2);
    for (const batch of batches) {
      const request = { operations: batch.map(({ payload }) => payload) };
      expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThanOrEqual(1_000);
    }
  });
});
