import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { audit, auth, fail, rows, withTenant } from '../../platform/database';

@Controller()
export class AppointmentsController {
  @Get('slots')
  async slots(@Headers('authorization') h: string) {
    const c = await auth(h, 'PATIENT');
    return withTenant(c.hospitalId, (tx) =>
      rows(
        tx,
        sql`select s.id,s.start_at,s.end_at from availability_slots s
      where s.status='OPEN' and s.start_at>now() and not exists
      (select 1 from appointments a where a.slot_id=s.id and a.status='BOOKED') order by s.start_at limit 50`,
      ),
    );
  }

  @Get('appointments')
  async mine(@Headers('authorization') h: string) {
    const c = await auth(h, 'PATIENT');
    return withTenant(c.hospitalId, (tx) =>
      rows(
        tx,
        sql`select a.id,a.status,a.version,s.start_at from appointments a
      join patients p on p.id=a.patient_id join availability_slots s on s.id=a.slot_id
      where p.user_id=${c.userId} order by s.start_at desc limit 50`,
      ),
    );
  }

  @Post('appointments')
  async book(
    @Headers('authorization') h: string,
    @Headers('idempotency-key') key: string,
    @Body('slot_id', ParseUUIDPipe) slotId: string,
  ) {
    const c = await auth(h, 'PATIENT');
    if (!key) throw fail(400, 'VALIDATION_ERROR');
    const r = await withTenant(c.hospitalId, async (tx) => {
      const [p] = await rows(tx, sql`select id from patients where user_id=${c.userId}`);
      const [s] = await rows(
        tx,
        sql`select clinician_id from availability_slots where id=${slotId} and status='OPEN' and start_at>now()`,
      );
      const replay = () =>
        rows(
          tx,
          sql`select id,slot_id,status,version from appointments where patient_id=${p?.id} and idempotency_key=${key}`,
        );
      const [old] = await replay();
      if (old) return old.slot_id === slotId ? old : 'REUSED';
      if (!p || !s) {
        await audit(tx, c, 'appointment.book', slotId, 'DENIED');
        return 'MISSING';
      }
      const [a] = await rows(
        tx,
        sql`insert into appointments(hospital_id,patient_id,slot_id,idempotency_key)
        values (${c.hospitalId},${p.id},${slotId},${key}) on conflict do nothing returning id,slot_id,status,version`,
      );
      if (!a) return (await replay())[0] ?? 'TAKEN';
      await tx.execute(sql`insert into care_assignments(hospital_id,patient_id,clinician_id,source)
        values (${c.hospitalId},${p.id},${s.clinician_id},'BOOKING')`);
      await audit(tx, c, 'appointment.book', a.id);
      return a;
    });
    if (r === 'MISSING') throw fail(404, 'NOT_FOUND');
    if (r === 'TAKEN') throw fail(409, 'SLOT_UNAVAILABLE');
    if (r === 'REUSED') throw fail(409, 'INVALID_STATE');
    return r;
  }

  @Patch('appointments/:id')
  async cancel(
    @Headers('authorization') h: string,
    @Headers('if-match') match: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const c = await auth(h, 'PATIENT');
    if (!match) throw fail(428, 'PRECONDITION_REQUIRED');
    const r = await withTenant(c.hospitalId, async (tx) => {
      const [a] = await rows(
        tx,
        sql`select a.status,a.version from appointments a join patients p on p.id=a.patient_id
        where a.id=${id} and p.user_id=${c.userId} for update of a`,
      );
      if (!a) {
        await audit(tx, c, 'appointment.cancel', id, 'DENIED');
        return 'MISSING';
      }
      if (match !== `"${a.version}"`) return { stale: a.version };
      if (a.status !== 'BOOKED') return 'STATE';
      const [n] = await rows(
        tx,
        sql`update appointments set status='CANCELLED',version=version+1 where id=${id} returning id,status,version`,
      );
      await audit(tx, c, 'appointment.cancel', id);
      return n;
    });
    if (r === 'MISSING') throw fail(404, 'NOT_FOUND');
    if (r === 'STATE') throw fail(409, 'INVALID_STATE');
    if (r.stale)
      throw new HttpException(
        {
          code: 'VERSION_CONFLICT',
          message: 'VERSION_CONFLICT',
          current_version: r.stale,
          request_id: randomUUID(),
        },
        412,
      );
    return r;
  }

  @Get('queue')
  async queue(@Headers('authorization') h: string, @Query('date') date: string) {
    const c = await auth(h, 'CLINICIAN');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || Number.isNaN(Date.parse(date)))
      throw fail(400, 'VALIDATION_ERROR');
    // Africa/Accra is UTC+0
    return withTenant(c.hospitalId, (tx) =>
      rows(
        tx,
        sql`select a.id,s.start_at,p.patient_number from appointments a
      join availability_slots s on s.id=a.slot_id join patients p on p.id=a.patient_id
      where s.clinician_id=${c.userId} and a.status='BOOKED'
      and s.start_at >= ${date + 'T00:00:00Z'}::timestamptz and s.start_at < ${date + 'T00:00:00Z'}::timestamptz + interval '1 day'
      order by s.start_at limit 50`,
      ),
    );
  }
}
