-- TM-10: tie each session to a device so it can be revoked.
alter table sessions add column device_id uuid references devices;
delete from sessions; -- old sessions have no device; everyone signs in again
