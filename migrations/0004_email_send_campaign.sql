-- WHICH CAMPAIGN A COPY BELONGS TO, AND WHOSE IT IS.
--   sendKey  the step that sent it, of the campaign's run: "<campaignRunId>_<stepKey>"
--            (a workflow's Send step; any sender may give its own) — so
--            "who in campaign 1 clicked email 1" is one lookup: results(sendKey)
--   who      the person in the sender's own words: a customer id, an order no.
--   answer   what an Answer button's Send gave ("Yes", "Approve"), kept
--   answerComment  the comment sent with it
ALTER TABLE "email_sends" ADD COLUMN IF NOT EXISTS "sendKey" varchar(160);
ALTER TABLE "email_sends" ADD COLUMN IF NOT EXISTS "who" varchar(255);
ALTER TABLE "email_sends" ADD COLUMN IF NOT EXISTS "answer" varchar(120);
ALTER TABLE "email_sends" ADD COLUMN IF NOT EXISTS "answerComment" text;
CREATE INDEX IF NOT EXISTS "email_sends_sendKey_idx" ON "email_sends" ("mtId1", "sendKey");
