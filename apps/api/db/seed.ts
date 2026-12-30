/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows and driver internals */
// Synthetic data only. Needs DATABASE_ADMIN_URL and SEED_PASSWORD. Run once on an empty database.
import { SEED_IDS as S } from '@doc2u/contracts';
import { hash } from '@node-rs/argon2';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';

export async function seed(adminUrl: string, secret: string) {
  const db = drizzle(adminUrl);
  const password = await hash(secret);
  const fixed: Record<string, string> = {
    'patient@a.test': S.PATIENT_A_ID,
    'clinician@a.test': S.CLINICIAN_A_ID,
    'pharmacist@a.test': S.PHARMACIST_A_ID,
    'admin@a.test': S.ADMIN_A_ID,
  };
  await db.transaction(async (tx) => {
    const one = async (q: ReturnType<typeof sql>) => (await tx.execute(q)).rows[0]?.id as string;
    for (const [h, n] of [
      [S.HOSPITAL_A_ID, 'a'],
      [S.HOSPITAL_B_ID, 'b'],
    ]) {
      await tx.execute(sql`select set_config('app.hospital_id', ${h}, true)`);
      await tx.execute(
        sql`insert into hospitals(id,name) values (${h},${'Hospital ' + n.toUpperCase()})`,
      );
      const id: Record<string, string> = {};
      for (const role of ['PATIENT', 'CLINICIAN', 'PHARMACIST', 'ADMIN']) {
        const email = `${role.toLowerCase()}@${n}.test`;
        id[role] = await one(
          sql`insert into users(id,email,password_hash) values (coalesce(${fixed[email] ?? null}::uuid, gen_random_uuid()),${email},${password}) returning id`,
        );
        await tx.execute(
          sql`insert into memberships(hospital_id,user_id,role) values (${h},${id[role]},${role})`,
        );
      }
      const patient = await one(
        sql`insert into patients(hospital_id,user_id,patient_number) values (${h},${id.PATIENT},'P001') returning id`,
      );
      const slot = (day: number) =>
        one(sql`insert into availability_slots(hospital_id,clinician_id,start_at,end_at)
        values (${h},${id.CLINICIAN},now()+make_interval(days => ${day}::int),now()+make_interval(days => ${day}::int, mins => 30)) returning id`);
      await slot(1);
      if (n === 'a') {
        await tx.execute(sql`insert into appointments(id,hospital_id,patient_id,slot_id,idempotency_key)
          values (${S.APPOINTMENT_A_ID},${h},${patient},${await slot(2)},'seed')`);
      }
    }
  });
  await (db as any).$client.end();
}

if (require.main === module) {
  const { DATABASE_ADMIN_URL: url, SEED_PASSWORD: secret } = process.env;
  if (!url || !secret) throw new Error('Set DATABASE_ADMIN_URL and SEED_PASSWORD');
  void seed(url, secret);
}
