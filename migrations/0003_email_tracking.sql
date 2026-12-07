-- 0003_email_tracking.sql
-- WHAT HAPPENED TO A MAIL AFTER IT WAS SENT: opened, a link clicked,
-- unsubscribed. Only for a send that asked for it (track, or marketing for
-- the unsubscribe link alone) — nothing is recorded for any other mail.
--
-- One row per RECIPIENT, not per send call: "Ann opened it" is a fact about
-- Ann's copy, and each copy carries its own code in its links.
--
-- `code` is the only thing in a tracking address. It is long and random, so
-- an address cannot be guessed or walked to another recipient's.
--
-- The *At columns hold the FIRST real event; automatic ones (mail scanners
-- that click every link, Apple Mail loading every picture) are kept in
-- email_events marked `automatic` and never set them.

CREATE TABLE IF NOT EXISTS "email_sends" (
  "id"              varchar(25) PRIMARY KEY,
  "code"            varchar(64) NOT NULL UNIQUE,
  "templateName"    varchar(128),
  "recipient"       varchar(320) NOT NULL,
  "mtId1"           varchar(25) NOT NULL DEFAULT '*',
  "mtId2"           varchar(25) NOT NULL DEFAULT '*',
  "tracked"         boolean NOT NULL DEFAULT false,
  "marketing"       boolean NOT NULL DEFAULT false,
  -- A workflow run parked on this mail: woken once, by the first real event
  -- it waits for ('open' or 'click').
  "resumeKey"       varchar(128),
  "waitFor"         varchar(10),
  "resumedAt"       timestamptz,
  "sentAt"          timestamptz NOT NULL DEFAULT now(),
  "openedAt"        timestamptz,
  "clickedAt"       timestamptz,
  "unsubscribedAt"  timestamptz
);
CREATE INDEX IF NOT EXISTS "email_sends_template_idx" ON "email_sends" ("templateName", "mtId1", "sentAt");

CREATE TABLE IF NOT EXISTS "email_send_links" (
  "sendId"  varchar(25) NOT NULL REFERENCES "email_sends" ("id") ON DELETE CASCADE,
  "n"       integer NOT NULL,
  "url"     text NOT NULL,
  PRIMARY KEY ("sendId", "n")
);

CREATE TABLE IF NOT EXISTS "email_events" (
  "id"         varchar(25) PRIMARY KEY,
  "sendId"     varchar(25) NOT NULL REFERENCES "email_sends" ("id") ON DELETE CASCADE,
  "kind"       varchar(12) NOT NULL,          -- open | click | unsubscribe
  "n"          integer,                       -- which link, for a click
  "automatic"  boolean NOT NULL DEFAULT false,
  "userAgent"  varchar(512),
  "at"         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "email_events_send_idx" ON "email_events" ("sendId", "at");

-- Unsubscribed from a company's MARKETING mail in this app (mtId1). Service
-- mail (a password reset, an invoice) still goes: it is not marketing.
CREATE TABLE IF NOT EXISTS "email_unsubscribes" (
  "email"   varchar(320) NOT NULL,
  "mtId1"   varchar(25) NOT NULL DEFAULT '*',
  "sendId"  varchar(25),
  "at"      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("email", "mtId1")
);
