-- Staff two-step sign-in. last_step stops a code from being used twice.
alter table users add column mfa_enabled boolean not null default false, add column mfa_last_step bigint;
