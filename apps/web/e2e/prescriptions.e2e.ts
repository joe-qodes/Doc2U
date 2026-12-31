import { SEED_IDS } from '@doc2u/contracts';
import { expect, test } from '@playwright/test';

test('a prescription is issued once after a lost reply, then verified and dispensed', async ({
  browser,
}) => {
  const clinician = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
  await clinician.goto('/');
  await clinician.getByLabel('Appointment UUID').fill(SEED_IDS.APPOINTMENT_A_ID);
  await clinician.getByRole('button', { name: /Open Consultation/ }).click();
  const medicine = `Test medicine ${crypto.randomUUID()}`;
  await clinician.getByLabel('Medicine', { exact: true }).fill(medicine);
  await clinician.getByLabel('Dose').fill('500 mg');
  await clinician.getByLabel('How often').fill('Twice a day');
  await clinician.getByLabel('Days').fill('5');

  // The server gets the first request, but its reply never arrives.
  await clinician.route(
    '**/api/v1/prescriptions',
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 },
  );
  await clinician.getByRole('button', { name: 'Issue prescription' }).click();
  await clinician.getByRole('button', { name: 'Try again' }).click();
  await expect(clinician.getByText(/issued\. The pharmacist/)).toBeVisible();

  // These tests run without PostgreSQL, so sign-in is faked and the dev headers stand in for it.
  const pharmacist = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
  await pharmacist.route('**/api/v1/auth/login', (route) =>
    route.fulfill({
      headers: {
        'access-control-allow-origin': route.request().headers().origin ?? '*',
        'access-control-allow-credentials': 'true',
      },
      json: { access_token: 'test', role: 'PHARMACIST' },
    }),
  );
  await pharmacist.route('**/api/v1/prescriptions**', async (route) => {
    const { authorization, ...headers } = route.request().headers();
    expect(authorization).toBe('Bearer test');
    await route.continue({
      headers: {
        ...headers,
        'x-dev-user-id': SEED_IDS.PHARMACIST_A_ID,
        'x-dev-hospital-id': SEED_IDS.HOSPITAL_A_ID,
        'x-dev-role': 'PHARMACIST',
      },
    });
  });
  await pharmacist.goto('/#portal');
  await pharmacist.getByLabel('Email').fill('pharmacist@a.test');
  await pharmacist.getByLabel('Password').fill('not-a-real-password');
  await pharmacist.getByRole('button', { name: 'Sign in' }).click();

  const card = pharmacist.getByRole('listitem', { name: /^Prescription / }).filter({
    hasText: medicine,
  });
  await expect(card).toHaveCount(1);
  await card.getByRole('button', { name: 'Verify' }).click();
  await expect(card).toContainText('ready to dispense');
  await card.getByRole('button', { name: 'Dispense' }).click();
  await card.getByRole('button', { name: 'Yes, dispensed' }).click();
  await expect(pharmacist.getByText('Dispensed.')).toBeVisible();
  await expect(card).toHaveCount(0);
});
