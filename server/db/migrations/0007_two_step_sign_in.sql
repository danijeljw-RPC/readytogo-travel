alter table "auth"."user" add column "twoFactorEnabled" boolean default false;

create table "auth"."twoFactor" ("id" text not null primary key, "secret" text not null, "backupCodes" text not null, "userId" text not null references "auth"."user" ("id") on delete cascade, "verified" boolean, "failedVerificationCount" integer, "lockedUntil" timestamptz);

create index "twoFactor_secret_idx" on "auth"."twoFactor" ("secret");

create index "twoFactor_userId_idx" on "auth"."twoFactor" ("userId");
-- Every account so far was made by us, for an address we know. New ones must confirm theirs.
update "auth"."user" set "emailVerified" = true;
