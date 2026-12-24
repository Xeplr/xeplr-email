-- WHEN A WAITING COPY'S WAIT RUNS OUT.
--   expiresAt  the waiting run's "If it takes longer than" (a workflow step's
--              limit): after it a click wakes nothing, and the person sees
--              "This link has expired" instead of being sent on as if it
--              worked. Null: the run waits as long as it takes.
ALTER TABLE "email_sends" ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz;
