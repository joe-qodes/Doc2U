import { Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { audit, db, fail, rows, sessionActor, withTenant } from '../../platform/database';

async function signedInUser(header: string | undefined) {
  const actor = await sessionActor(header?.replace(/^Bearer /, '') ?? '');
  if (!actor) throw fail(401, 'UNAUTHORIZED');
  return actor;
}

@Controller('devices')
export class DevicesController {
  @Get()
  async list(@Headers('authorization') h?: string) {
    const me = await signedInUser(h);
    const found = await db().execute(sql`select id, platform, registered_at from devices
      where user_id=${me.userId} and revoked_at is null order by registered_at desc limit 50`);
    return found.rows.map((d: Record<string, unknown>) => ({
      ...d,
      current: d.id === me.deviceId,
    }));
  }

  /** Signs that device out at once. You can only revoke your own devices. */
  @Delete(':id')
  @HttpCode(204)
  async revoke(@Param('id', ParseUUIDPipe) id: string, @Headers('authorization') h?: string) {
    const me = await signedInUser(h);
    const done = await withTenant(me.hospitalId, async (tx) => {
      const [device] = await rows(
        tx,
        sql`update devices set revoked_at=now()
          where id=${id} and user_id=${me.userId} and revoked_at is null returning id`,
      );
      if (device) await tx.execute(sql`delete from sessions where device_id=${id}`);
      await audit(tx, me, 'device.revoke', id, device ? 'SUCCESS' : 'DENIED');
      return Boolean(device);
    });
    if (!done) throw fail(404, 'NOT_FOUND');
  }
}
