-- Run as the admin/owner role. The API must connect as doc2u_app (set its password outside git).
create role doc2u_app login nosuperuser nobypassrls;
create table hospitals(id uuid primary key default gen_random_uuid(), name text not null, status text not null default 'ACTIVE');
create table users(id uuid primary key default gen_random_uuid(), email text unique not null, phone text, password_hash text not null, mfa_secret_enc text, status text not null default 'ACTIVE');
create table devices(id uuid primary key default gen_random_uuid(), user_id uuid not null references users, platform text not null, registered_at timestamptz not null default now(), revoked_at timestamptz);
create table sessions(token_hash text primary key, user_id uuid not null references users, membership_id uuid not null, hospital_id uuid not null references hospitals, expires_at timestamptz not null);
-- h() = columns every hospital-owned table shares
do $$
declare t record;
begin
  for t in select * from (values
   ('departments','name text not null, active boolean not null default true'),
   ('memberships','user_id uuid not null references users, role text not null check (role in (''PATIENT'',''CLINICIAN'',''PHARMACIST'',''ADMIN'')), status text not null default ''ACTIVE'', unique(user_id,hospital_id)'),
   ('patients','user_id uuid not null references users, patient_number text not null, minimal_demographics jsonb not null default ''{}'', unique(hospital_id,patient_number), unique(hospital_id,user_id)'),
   ('staff_profiles','membership_id uuid not null, department_id uuid, profession text, registration_no text, foreign key(membership_id,hospital_id) references memberships(id,hospital_id)'),
   ('care_assignments','patient_id uuid not null, clinician_id uuid not null references users, source text not null, expires_at timestamptz, foreign key(patient_id,hospital_id) references patients(id,hospital_id)'),
   ('availability_slots','clinician_id uuid not null references users, department_id uuid, start_at timestamptz not null, end_at timestamptz not null check (end_at>start_at), status text not null default ''OPEN'''),
   ('appointments','patient_id uuid not null, slot_id uuid not null, status text not null default ''BOOKED'', version int not null default 1, idempotency_key text not null, unique(patient_id,idempotency_key), foreign key(patient_id,hospital_id) references patients(id,hospital_id), foreign key(slot_id,hospital_id) references availability_slots(id,hospital_id)'),
   ('consultations','appointment_id uuid not null, room_name uuid not null default gen_random_uuid(), mode text, tier_log jsonb not null default ''[]'', status text not null default ''OPEN'', foreign key(appointment_id,hospital_id) references appointments(id,hospital_id)'),
   ('consultation_messages','consultation_id uuid not null, sender_id uuid not null references users, client_message_id uuid not null unique, body text not null, created_at timestamptz not null default now(), foreign key(consultation_id,hospital_id) references consultations(id,hospital_id)'),
   ('clinical_notes','consultation_id uuid not null, author_id uuid not null references users, status text not null default ''DRAFT'' check (status in (''DRAFT'',''SIGNED'')), body text not null default '''', version int not null default 1, signed_at timestamptz, foreign key(consultation_id,hospital_id) references consultations(id,hospital_id)'),
   ('note_addenda','note_id uuid not null, author_id uuid not null references users, body text not null, created_at timestamptz not null default now(), foreign key(note_id,hospital_id) references clinical_notes(id,hospital_id)'),
   ('prescriptions','consultation_id uuid not null, prescriber_id uuid not null references users, items jsonb not null, status text not null default ''ISSUED'', version int not null default 1, foreign key(consultation_id,hospital_id) references consultations(id,hospital_id)'),
   ('audit_events','actor_id uuid, action text not null, resource text not null, outcome text not null, resource_version int, request_id uuid not null, at timestamptz not null default now()'),
   ('sync_operations','operation_id uuid not null unique, user_id uuid not null references users, resource_type text not null, resource_id uuid not null, result jsonb, processed_at timestamptz not null default now()'),
   ('change_log','seq bigserial unique, resource_type text not null, resource_id uuid not null, op text not null, changed_at timestamptz not null default now()')
  ) v(name, cols) loop
    execute format('create table %I(id uuid primary key default gen_random_uuid(), hospital_id uuid not null references hospitals, %s, unique(id,hospital_id))', t.name, t.cols);
    execute format('alter table %I enable row level security', t.name);
    execute format('alter table %I force row level security', t.name);
    execute format('create policy tenant on %I using (hospital_id = nullif(current_setting(''app.hospital_id'',true),'''')::uuid)', t.name);
    execute format('grant select, insert, update on %I to doc2u_app', t.name);
  end loop;
end $$;
create policy own_login on memberships for select using (user_id = nullif(current_setting('app.user_id',true),'')::uuid);
create unique index one_active_booking on appointments(slot_id) where status='BOOKED';
revoke update on audit_events from doc2u_app;
grant select on hospitals to doc2u_app;
grant select, insert, update on users, devices, sessions to doc2u_app;
grant delete on sessions to doc2u_app;
grant usage on all sequences in schema public to doc2u_app;
