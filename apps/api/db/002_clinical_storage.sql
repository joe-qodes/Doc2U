-- Run after 001_init.sql, as the same admin/owner role.
-- The API contracts return these times, and 001 had no column for them.
alter table consultations add column created_at timestamptz not null default now();
alter table clinical_notes add column updated_at timestamptz not null default now();
alter table prescriptions add column issued_at timestamptz not null default now();
-- GET /sync/changes reads one hospital in order; every note is loaded with its addenda.
create index change_log_by_hospital on change_log(hospital_id, seq);
create index note_addenda_by_note on note_addenda(note_id);
