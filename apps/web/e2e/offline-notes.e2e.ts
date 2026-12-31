import { SEED_IDS } from '@doc2u/contracts';
import { type Browser, expect, type Page, test } from '@playwright/test';

const API = 'http://localhost:3100/api/v1';
const PIN = '246810';
const QA03_RUNS = 50;

/** A separate browser profile, which stands for a second device of the same clinician. */
async function openDevice(browser: Browser): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.getByLabel(/Choose a PIN/).fill(PIN);
  await page.getByRole('button', { name: 'Create PIN' }).click();
  await expect(page.getByText(/Last synced/)).toBeVisible();
  return page;
}

const draft = (page: Page) => page.getByLabel(/Draft for consultation/);
const editorStatus = (page: Page) => page.getByTestId('editor-status');

async function startNote(page: Page): Promise<void> {
  await page.getByLabel('Appointment UUID').fill(SEED_IDS.APPOINTMENT_A_ID);
  await page.getByRole('button', { name: /Open Consultation/ }).click();
  await page.getByRole('button', { name: 'New note' }).click();
}

const noteButton = (page: Page, id: string) =>
  page.getByRole('button', { name: new RegExp(`Note ${id.slice(0, 8)}`) });

async function serverNote(page: Page, id: string) {
  const response = await page.request.get(`${API}/notes/${id}`);
  return (await response.json()) as { body: string; version: number };
}

test('QA-05: a draft typed offline is saved within 1 s, survives a refresh, syncs once', async ({
  browser,
}) => {
  const page = await openDevice(browser);
  await startNote(page);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));

  const sent: string[] = [];
  page.on('requestfinished', (request) => {
    if (request.url().endsWith('/sync/operations')) sent.push(request.postData() ?? '');
  });
  await page.context().setOffline(true);
  await draft(page).fill('Cough for three days');
  await expect(editorStatus(page)).toHaveText('Saved on device', { timeout: 1_000 });

  await page.reload();
  await page.getByLabel(/Enter your PIN/).fill(PIN);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page
    .getByRole('button', { name: /^Note / })
    .first()
    .click();
  await expect(draft(page)).toHaveValue('Cough for three days');

  await page.context().setOffline(false);
  await expect(editorStatus(page)).toHaveText('Synced');
  expect(sent).toHaveLength(1);
});

test('the user merges a conflict and both devices end with the merged note', async ({
  browser,
}) => {
  const [a, b] = [await openDevice(browser), await openDevice(browser)];
  await startNote(a);
  const created = a.waitForRequest((r) => r.url().endsWith('/sync/operations'));
  await draft(a).fill('BP 120/80');
  const id = (await created).postDataJSON().operations[0].resource_id as string;
  await expect(editorStatus(a)).toHaveText('Synced');

  await b.reload();
  await b.getByLabel(/Enter your PIN/).fill(PIN);
  await b.getByRole('button', { name: 'Unlock' }).click();
  await noteButton(b, id).click();
  await expect(draft(b)).toHaveValue('BP 120/80');

  await a.context().setOffline(true);
  await b.context().setOffline(true);
  await draft(a).fill('BP 120/80, pulse 70');
  await draft(b).fill('BP 120/80, temp 37');
  await expect(editorStatus(a)).toHaveText('Saved on device');
  await expect(editorStatus(b)).toHaveText('Saved on device');

  await a.context().setOffline(false);
  await expect(editorStatus(a)).toHaveText('Synced');
  await b.context().setOffline(false);
  const conflict = b.getByRole('group', { name: 'Resolve conflict' });
  await expect(conflict).toContainText('BP 120/80, pulse 70');
  await expect(conflict).toContainText('BP 120/80, temp 37');

  await b.getByLabel('Merged note').fill('BP 120/80, pulse 70, temp 37');
  await b.getByRole('button', { name: 'Save merged note' }).click();
  await expect(editorStatus(b)).toHaveText('Synced');
  expect(await serverNote(b, id)).toMatchObject({
    body: 'BP 120/80, pulse 70, temp 37',
    version: 3,
  });
});

async function sign(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sign note' }).click();
  await page.getByRole('button', { name: 'Sign permanently' }).click();
}

const signedNote = (page: Page) => page.getByRole('article', { name: 'Signed note' });

test('a signed note is read-only, and an addendum written offline is added once', async ({
  browser,
}) => {
  const page = await openDevice(browser);
  await startNote(page);
  const created = page.waitForRequest((r) => r.url().endsWith('/sync/operations'));
  await draft(page).fill('Malaria confirmed');
  const id = (await created).postDataJSON().operations[0].resource_id as string;
  await expect(editorStatus(page)).toHaveText('Synced');

  await page.context().setOffline(true);
  await sign(page);
  await expect(page.getByRole('alert').filter({ hasText: 'needs a connection' })).toBeVisible();
  await expect(draft(page)).toBeEditable();

  await page.context().setOffline(false);
  await sign(page);
  await expect(signedNote(page)).toContainText('Malaria confirmed');
  await expect(draft(page)).toHaveCount(0);

  await page.context().setOffline(true);
  await page.getByLabel('New addendum').fill('Lab result came back');
  await page.getByRole('button', { name: 'Add to signed note' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'needs a connection' })).toBeVisible();
  await expect(editorStatus(page)).toContainText('Saved on device');

  await page.context().setOffline(false);
  await page.getByRole('button', { name: 'Add to signed note' }).click();
  await expect(page.getByRole('list', { name: 'Addenda' })).toContainText('Lab result came back');
  await expect(page.getByLabel('New addendum')).toHaveValue('');
  const stored = await (await page.request.get(`${API}/notes/${id}`)).json();
  expect(stored).toMatchObject({ status: 'SIGNED', body: 'Malaria confirmed' });
  expect(stored.addenda).toHaveLength(1);
});

test('text typed offline survives when another device signs the note', async ({ browser }) => {
  const [a, b] = await Promise.all([openDevice(browser), openDevice(browser)]);
  await startNote(a);
  const created = a.waitForRequest((r) => r.url().endsWith('/sync/operations'));
  await draft(a).fill('Signed text');
  const id = (await created).postDataJSON().operations[0].resource_id as string;
  await expect(editorStatus(a)).toHaveText('Synced');
  await b.evaluate(() => window.dispatchEvent(new Event('online')));
  await noteButton(b, id).click();

  await b.context().setOffline(true);
  await draft(b).fill('Typed on the ward');
  await expect(editorStatus(b)).toHaveText('Saved on device');
  await sign(a);
  await expect(signedNote(a)).toBeVisible();

  await b.context().setOffline(false);
  await b.getByRole('button', { name: 'Keep mine as an addendum draft' }).click();
  await expect(signedNote(b)).toContainText('Signed text');
  await expect(b.getByLabel('New addendum')).toHaveValue('Typed on the ward');
});

test('TM-06: signing out removes the notes and closes the other tab', async ({ browser }) => {
  const page = await openDevice(browser);
  await startNote(page);
  await draft(page).fill('Private');
  await expect(editorStatus(page)).toHaveText('Synced');
  const other = await page.context().newPage();
  await other.goto('/');
  await other.getByLabel(/Enter your PIN/).fill(PIN);
  await other.getByRole('button', { name: 'Unlock' }).click();
  await expect(other.getByRole('button', { name: /^Note / }).first()).toBeVisible();

  await page.context().setOffline(true);
  await draft(page).fill('Private, not sent');
  await expect(editorStatus(page)).toHaveText('Saved on device');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('group', { name: 'Confirm sign out' })).toContainText('1 note has');
  await page.getByRole('button', { name: 'Sign out and lose changes' }).click();

  await expect(page.getByRole('alert').filter({ hasText: 'Signed out' })).toBeVisible();
  await expect(other.getByRole('alert').filter({ hasText: 'another tab' })).toBeVisible();
  await expect(other.getByRole('button', { name: /^Note / })).toHaveCount(0);
  const databases = await page.evaluate(() => indexedDB.databases());
  expect(databases.filter((db) => db.name?.startsWith('doc2u'))).toEqual([]);
});

// Split across workers so the 50 runs do not wait for each other.
const SHARDS = 5;
for (let shard = 0; shard < SHARDS; shard += 1) {
  test(`QA-03: two offline devices, part ${shard + 1} of ${SHARDS}`, async ({ browser }) => {
    const [a, b] = await Promise.all([openDevice(browser), openDevice(browser)]);
    let conflicts = 0;
    let silentOverwrites = 0;

    await startNote(a);
    const created = a.waitForRequest((r) => r.url().endsWith('/sync/operations'));
    await draft(a).fill('start');
    const id = (await created).postDataJSON().operations[0].resource_id as string;
    await expect(editorStatus(a)).toHaveText('Synced');

    const wake = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));
    await wake(b);
    await noteButton(b, id).click();
    await expect(draft(b)).toHaveValue('start');

    const runs = QA03_RUNS / SHARDS;
    for (let run = 0; run < runs; run += 1) {
      await Promise.all([a.context().setOffline(true), b.context().setOffline(true)]);
      const [textA, textB] = [`A ${shard}.${run}`, `B ${shard}.${run}`];
      await Promise.all([draft(a).fill(textA), draft(b).fill(textB)]);
      await expect(editorStatus(a)).toHaveText('Saved on device');
      await expect(editorStatus(b)).toHaveText('Saved on device');

      await Promise.all([a.context().setOffline(false), b.context().setOffline(false)]);
      const conflictOn = (page: Page) => page.getByRole('group', { name: 'Resolve conflict' });
      await expect
        .poll(async () => (await conflictOn(a).count()) + (await conflictOn(b).count()))
        .toBe(1);
      const loser = (await conflictOn(a).count()) === 1 ? a : b;
      const winnerText = loser === a ? textB : textA;
      const loserText = loser === a ? textA : textB;
      conflicts += 1;

      const stored = await serverNote(a, id);
      const shown = await conflictOn(loser).innerText();
      if (stored.body !== winnerText || !shown.includes(textA) || !shown.includes(textB)) {
        silentOverwrites += 1;
      }

      const winner = loser === a ? b : a;
      const mergedText = `${winnerText} + ${loserText}`;
      await loser.getByLabel('Merged note').fill(mergedText);
      await loser.getByRole('button', { name: 'Save merged note' }).click();
      await expect(editorStatus(loser)).toHaveText('Synced');
      await wake(winner);
      await expect(draft(winner)).toHaveValue(mergedText);
    }
    expect({ conflicts, silentOverwrites }).toEqual({ conflicts: runs, silentOverwrites: 0 });
  });
}
