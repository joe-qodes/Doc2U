import { randomUUID } from 'node:crypto';
import { SEED_IDS, type SyncOperationRequest, type SyncOperationResult } from '@doc2u/contracts';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../app.module';
import { configureApp } from '../../configure-app';
import { AuditLog } from '../../platform/audit-log';

const hospitalA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const hospitalB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const user = (hospital: string, role = 'CLINICIAN') => ({
  'x-dev-user-id': randomUUID(),
  'x-dev-hospital-id': hospital,
  'x-dev-role': role,
});
type Headers = ReturnType<typeof user>;

// The clinician on the seeded appointment. Notes need a consultation the author takes part in.
const author = { ...user(hospitalA), 'x-dev-user-id': SEED_IDS.CLINICIAN_A_ID };
const colleague = user(hospitalA);
const patient = user(hospitalA, 'PATIENT');
const outsider = user(hospitalB);

let app: NestExpressApplication;
let consultationId: string;

const http = () => request(app.getHttpServer());

beforeAll(async () => {
  vi.stubEnv('ALLOW_DEV_FAKE_AUTH', 'true');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  configureApp(app);
  await app.init();
  const res = await http()
    .post('/api/v1/consultations')
    .set(author)
    .send({ appointment_id: SEED_IDS.APPOINTMENT_A_ID })
    .expect(201);
  consultationId = res.body.id;
});

afterAll(async () => {
  await app.close();
  vi.unstubAllEnvs();
});

function upsert(noteId: string, baseVersion: number, body: string): SyncOperationRequest {
  return {
    operation_id: randomUUID(),
    resource_type: 'NOTE_DRAFT_UPSERT',
    resource_id: noteId,
    base_version: baseVersion,
    payload: { consultation_id: consultationId, body },
  };
}

async function submit(
  headers: Headers,
  ...operations: SyncOperationRequest[]
): Promise<SyncOperationResult[]> {
  const res = await http()
    .post('/api/v1/sync/operations')
    .set(headers)
    .send({ operations })
    .expect(200);
  return res.body.results;
}

async function createNote(body = 'first'): Promise<string> {
  const noteId = randomUUID();
  const [result] = await submit(author, upsert(noteId, 0, body));
  expect(result).toMatchObject({ outcome: 'APPLIED', version: 1 });
  return noteId;
}

const getNote = (headers: Headers, noteId: string) =>
  http().get(`/api/v1/notes/${noteId}`).set(headers);

const readChanges = (headers: Headers, cursor?: string) =>
  http()
    .get('/api/v1/sync/changes')
    .query(cursor === undefined ? {} : { cursor })
    .set(headers);

async function latestCursor(headers: Headers): Promise<string> {
  let page = (await readChanges(headers).expect(200)).body;
  while (page.has_more) page = (await readChanges(headers, page.next_cursor).expect(200)).body;
  return page.next_cursor;
}

describe('POST /sync/operations', () => {
  it('QA-03: two devices editing one draft offline give 50 conflicts, 0 silent overwrites', async () => {
    let conflicts = 0;
    let overwrites = 0;
    for (let run = 0; run < 50; run += 1) {
      const noteId = await createNote();
      const [a, b] = await Promise.all([
        submit(author, upsert(noteId, 1, `device A ${run}`)),
        submit(author, upsert(noteId, 1, `device B ${run}`)),
      ]);
      const outcomes = [a[0]!, b[0]!];
      const winner = outcomes[0]!.outcome === 'APPLIED' ? 'A' : 'B';
      const loser = outcomes.find((o) => o.outcome === 'CONFLICT');
      if (loser?.outcome === 'CONFLICT') {
        conflicts += 1;
        expect(loser.current.body).toBe(`device ${winner} ${run}`);
      }
      const stored = await getNote(author, noteId).expect(200);
      if (stored.body.body !== `device ${winner} ${run}` || stored.body.version !== 2) {
        overwrites += 1;
      }
    }
    expect({ conflicts, overwrites }).toEqual({ conflicts: 50, overwrites: 0 });
  });

  it('TM-04: applies a repeated operation once and returns the earlier result', async () => {
    const noteId = await createNote();
    const operation = upsert(noteId, 1, 'second');
    const [first] = await submit(author, operation);
    await submit(author, upsert(noteId, 2, 'third'));
    const [replay] = await submit(author, operation);
    expect(replay).toEqual(first);
    const stored = await getNote(author, noteId);
    expect(stored.body).toMatchObject({ body: 'third', version: 3 });
  });

  it('refuses an operation_id reused for different content', async () => {
    const operation = upsert(randomUUID(), 0, 'original');
    await submit(author, operation);
    const changed = { ...operation, payload: { ...operation.payload, body: 'changed' } };
    expect((await submit(author, changed))[0]).toMatchObject({ outcome: 'REJECTED' });
  });

  it('applies the rest of a batch when one operation conflicts', async () => {
    const [stale, fresh] = [await createNote(), await createNote()];
    await submit(author, upsert(stale, 1, 'newer'));
    const results = await submit(author, upsert(stale, 1, 'old'), upsert(fresh, 1, 'ok'));
    expect(results.map((r) => r.outcome)).toEqual(['CONFLICT', 'APPLIED']);
  });

  it.each([
    ['a patient', patient, 'FORBIDDEN'],
    ['a colleague', colleague, 'NOT_FOUND'],
    ['another hospital', outsider, 'NOT_FOUND'],
  ])('rejects an edit by %s and changes nothing', async (_label, headers, code) => {
    const noteId = await createNote('untouched');
    const [result] = await submit(headers, upsert(noteId, 1, 'tampered'));
    expect(result).toMatchObject({ outcome: 'REJECTED', code });
    expect((await getNote(author, noteId)).body).toMatchObject({ body: 'untouched', version: 1 });
  });

  it('rejects a new note on a consultation in another hospital and saves nothing', async () => {
    const noteId = randomUUID();
    const [result] = await submit(outsider, upsert(noteId, 0, 'not mine'));
    expect(result).toMatchObject({ outcome: 'REJECTED', code: 'NOT_FOUND' });
    await getNote(outsider, noteId).expect(404);
  });

  it('rejects unsupported operation types without failing the batch', async () => {
    const operation = {
      ...upsert(randomUUID(), 0, 'x'),
      resource_type: 'APPOINTMENT_BOOK_REQUEST' as const,
    };
    expect((await submit(author, operation))[0]).toMatchObject({ outcome: 'REJECTED' });
  });

  it('accepts a batch above the 100 KB Express default and returns 413 above 256 KB', async () => {
    const operations = (count: number) =>
      Array.from({ length: count }, () => upsert(randomUUID(), 0, 'x'.repeat(19_000)));
    expect(await submit(author, ...operations(10))).toHaveLength(10);
    const res = await http()
      .post('/api/v1/sync/operations')
      .set(author)
      .send({ operations: operations(15) })
      .expect(413);
    expect(res.body.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('GET /sync/changes', () => {
  it('returns each changed note once, then nothing new after the cursor', async () => {
    const start = await latestCursor(author);
    const noteId = await createNote();
    await submit(author, upsert(noteId, 1, 'latest'));
    const page = (await readChanges(author, start).expect(200)).body;
    expect(page.changes).toHaveLength(1);
    expect(page.changes[0].note).toMatchObject({ id: noteId, body: 'latest', version: 2 });
    expect((await readChanges(author, page.next_cursor)).body.changes).toEqual([]);
  });

  it.each([
    ['a patient', patient],
    ['a colleague', colleague],
    ['another hospital', outsider],
  ])('leaks no draft to %s', async (_label, headers) => {
    await createNote();
    expect((await readChanges(headers).expect(200)).body.changes).toEqual([]);
  });

  it('pages through a long history without missing a note', async () => {
    const start = await latestCursor(author);
    const ids = Array.from({ length: 60 }, () => randomUUID());
    await submit(author, ...ids.slice(0, 30).map((id) => upsert(id, 0, 'x')));
    await submit(author, ...ids.slice(30).map((id) => upsert(id, 0, 'x')));
    const seen: string[] = [];
    let cursor = start;
    for (let hasMore = true; hasMore;) {
      const { body } = await readChanges(author, cursor).expect(200);
      seen.push(...body.changes.map((c: { note: { id: string } }) => c.note.id));
      cursor = body.next_cursor;
      hasMore = body.has_more;
    }
    expect(seen.sort()).toEqual(ids.sort());
  });

  it('returns 410 for a cursor from another log and 400 for a malformed one', async () => {
    expect((await readChanges(author, '00000000.1').expect(410)).body.code).toBe(
      'SYNC_RESYNC_REQUIRED',
    );
    await readChanges(author, 'nonsense').expect(400);
  });
});

describe('/notes/{id}', () => {
  it('TM-06: tells browsers and phones not to keep a copy of the reply', async () => {
    const res = await getNote(author, await createNote()).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await readChanges(author)).headers['cache-control']).toBe('no-store');
  });

  const patch = (noteId: string, ifMatch?: string) => {
    const req = http().patch(`/api/v1/notes/${noteId}`).set(author);
    if (ifMatch !== undefined) req.set('If-Match', ifMatch);
    return req.send({ body: 'patched' });
  };

  it('TM-05: 412 for a stale If-Match, 428 without one, 400 for a malformed one', async () => {
    const noteId = await createNote();
    expect((await patch(noteId, '"1"').expect(200)).body.version).toBe(2);
    expect((await patch(noteId, '"1"').expect(412)).body.code).toBe('VERSION_CONFLICT');
    expect((await patch(noteId).expect(428)).body.code).toBe('PRECONDITION_REQUIRED');
    await patch(noteId, '2').expect(400);
  });

  it('gives the same 404 for a missing note and for one that is not yours', async () => {
    const noteId = await createNote();
    for (const headers of [outsider, colleague, patient]) {
      const denied = await getNote(headers, noteId).expect(404);
      const missing = await getNote(headers, randomUUID()).expect(404);
      expect(denied.body.message).toBe(missing.body.message);
    }
  });

  it('audits every change without clinical text (TM-09)', async () => {
    const noteId = await createNote('secret diagnosis');
    await submit(author, upsert(noteId, 9, 'stale secret'));
    const events = (
      await app.get(AuditLog, { strict: false }).list({ hospitalId: hospitalA })
    ).filter((e) => e.resource_id === noteId);
    expect(events.map((e) => e.action)).toEqual(['NOTE_CREATED', 'NOTE_UPDATE_CONFLICT']);
    expect(JSON.stringify(events)).not.toContain('secret');
  });
});

describe('signing and addenda', () => {
  const sign = (noteId: string, ifMatch = '"1"', headers: Headers = author) =>
    http().post(`/api/v1/notes/${noteId}/sign`).set(headers).set('If-Match', ifMatch);

  const addendum = (noteId: string, body: string, key: string = randomUUID(), headers = author) =>
    http()
      .post(`/api/v1/notes/${noteId}/addenda`)
      .set(headers)
      .set('Idempotency-Key', key)
      .send({ body });

  it('makes the note immutable and tells other devices', async () => {
    const noteId = await createNote('final text');
    const start = await latestCursor(author);
    const signed = (await sign(noteId).expect(200)).body;
    expect(signed).toMatchObject({ status: 'SIGNED', version: 2, body: 'final text', addenda: [] });
    expect(signed.signed_at).toEqual(expect.any(String));

    const edit = await http()
      .patch(`/api/v1/notes/${noteId}`)
      .set(author)
      .set('If-Match', '"2"')
      .send({ body: 'tampered' })
      .expect(409);
    expect(edit.body.code).toBe('INVALID_STATE');
    expect((await submit(author, upsert(noteId, 2, 'tampered')))[0]).toMatchObject({
      outcome: 'REJECTED',
      code: 'INVALID_STATE',
    });
    expect((await sign(noteId, '"2"').expect(409)).body.code).toBe('INVALID_STATE');
    expect((await getNote(author, noteId)).body).toEqual(signed);
    expect((await readChanges(author, start)).body.changes[0].note).toEqual(signed);
  });

  it('gives an offline edit made before the signature the signed copy, not a dead end', async () => {
    const noteId = await createNote('signed text');
    await sign(noteId).expect(200);
    const [result] = await submit(author, upsert(noteId, 1, 'typed offline'));
    expect(result).toMatchObject({
      outcome: 'CONFLICT',
      current: { status: 'SIGNED', body: 'signed text' },
    });
  });

  it('signs only the version that was read, and never an empty note', async () => {
    const noteId = await createNote();
    await submit(author, upsert(noteId, 1, 'newer'));
    expect((await sign(noteId).expect(412)).body.code).toBe('VERSION_CONFLICT');
    await http().post(`/api/v1/notes/${noteId}/sign`).set(author).expect(428);
    expect((await getNote(author, noteId)).body).toMatchObject({ status: 'DRAFT', version: 2 });
    await sign(await createNote('  ')).expect(400);
  });

  it('adds a repeated addendum once and keeps the signed text', async () => {
    const noteId = await createNote('signed text');
    expect((await addendum(noteId, 'too early').expect(409)).body.code).toBe('INVALID_STATE');
    await sign(noteId).expect(200);

    const key = randomUUID();
    const first = (await addendum(noteId, 'late result', key).expect(201)).body;
    expect((await addendum(noteId, 'late result', key).expect(201)).body).toEqual(first);
    await addendum(noteId, 'other text', key).expect(400);
    await addendum(noteId, '   ').expect(400);
    await http().post(`/api/v1/notes/${noteId}/addenda`).set(author).send({ body: 'x' }).expect(400);

    const stored = (await getNote(author, noteId)).body;
    expect(stored).toMatchObject({ body: 'signed text', status: 'SIGNED', version: 3 });
    expect(stored.addenda).toMatchObject([
      { id: key, body: 'late result', author_id: SEED_IDS.CLINICIAN_A_ID },
    ]);
  });

  it('keeps addenda that are sent at the same time', async () => {
    const noteId = await createNote();
    await sign(noteId).expect(200);
    const bodies = ['a', 'b', 'c', 'd'];
    await Promise.all(bodies.map((body) => addendum(noteId, body).expect(201)));
    const { addenda } = (await getNote(author, noteId)).body as { addenda: { body: string }[] };
    expect(addenda.map((a) => a.body).sort()).toEqual(bodies);
  });

  it.each([
    ['a patient', patient, 403],
    ['a colleague', colleague, 404],
    ['another hospital', outsider, 404],
  ])('refuses %s', async (_label, headers, status) => {
    const noteId = await createNote();
    await sign(noteId, '"1"', headers).expect(status);
    await sign(noteId).expect(200);
    await addendum(noteId, 'not mine', randomUUID(), headers).expect(status);
    expect((await getNote(author, noteId)).body.addenda).toEqual([]);
  });

  it('audits the signature and the addendum without clinical text (TM-09)', async () => {
    const noteId = await createNote('secret diagnosis');
    await sign(noteId).expect(200);
    await addendum(noteId, 'secret addendum').expect(201);
    const events = (
      await app.get(AuditLog, { strict: false }).list({ hospitalId: hospitalA })
    ).filter((e) => e.resource_id === noteId);
    expect(events.map((e) => e.action)).toEqual([
      'NOTE_CREATED',
      'NOTE_SIGNED',
      'NOTE_ADDENDUM_ADDED',
    ]);
    expect(JSON.stringify(events)).not.toContain('secret');
  });
});
