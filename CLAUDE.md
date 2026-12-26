# @xeplr/email — map

Three things: (1) sending — a thin wrapper over `@xeplr/utils` `sendEmail` (SMTP / SES / Azure / Brevo)
with an optional queue and a plain-HTTP `/internal/send` service; (2) a PUBLIC forms service for websites
(separate process, never takes `to`/`html` from a request) + `embed/embed.js`; (3) an optional per-app
template store (`email_templates`) — designed emails (`@xeplr/ui-factory` documents) or hand-written HTML;
(4) tracking of designed sends: opens, clicks, unsubscribes, waking a waiting workflow run. Used by actions, actions-params, workflow-api, suite workflow, BI backend.
The provider code itself lives in `@xeplr/utils`, not here.

## Where things are
- `index.js` — `init()`, `configureFromEnv()`, `send(…, extra)` (queue or direct), `messagesFor()` (each recipient's copy: tracking, marketing/unsubscribe, resumeKey; `answers` = Answer buttons added when the design has none, `subjectPrefix`/`withPrefix`), `sendTemplate()`, `tracking()`, `trackingRouter()`, `trackingStatus()`, `start()` (internal HTTP, base-apis `createHttpServer`), `startPublic()`, `initTemplates()`, `templatesRouter()`, `renderTemplate()`, `sendTemplate()`, `requiredEnv` (getter, per `EMAIL_PROVIDER`), `templatesRequiredEnv`
- `lib/emailHandler.js` — internal plain-http handler: `GET /`, `POST /internal/send` (no auth by design)
- `lib/controlling.js` — `allow` body rules for `/internal/send`: `compileRules()`, `check()` (403 naming the field), `fromEnv()` (`EMAIL_ALLOW`)
- `lib/public/handler.js` → `createPublicHandler()` — `/public/v1/forms|token|send/:key`, `/embed*.js`, `/health`; `clientIp()`, `parseSubmission()`, `verifyTurnstile()`
- `lib/public/forms.js` — `loadForms()` / `checkForm()` (forms.json validated at boot), `originAllowed()`, `checkSubmission()`, `composeMail()`, `escapeHtml()`
- `lib/public/formToken.js` → `createFormTokens()` (HMAC, single use, min/max age); `lib/public/throttle.js` → `createThrottle()` (in-memory)
- `lib/db.js` → `ready()` (ensureDatabase + `sqlMigrator.up` with `migrationsFor('email')` + `getConnection(bind:false)`), `model()`, `dbName()` (`EMAIL_DB_NAME`, no default)
- `lib/designed.js` — `load()` = `import('@xeplr/ui-factory/model')` (emailHtml, fillEmail, validateEmail, emailValues, emailWarnings), `isDocument()`
- `lib/tracking.js` — `configure({ publicUrl, resume })`, `startSend()` (row BEFORE the mail goes; `sendKey` + `who`, migration 0004), `expired(send)` (a waiting copy past `expiresAt`, migration 0005: record() wakes nothing, the router answers 410 "This link has expired"), `results(sendKey, mt)` (= `sendResults`: a campaign step's copies, people only; `answer`/`answerComment` kept by `answer()`), `saveLinks()`, `unsubscribed()`, `record()` (+ `automatic()` heuristics, `wake()` once), `unsubscribe()`, `status()`, `totals()`
- `lib/trackingRouter.js` — PUBLIC `GET /email/o/:code` (gif), `GET /email/c/:code/:n` (302; an answer link: its page), `POST /email/c/:code/:n` (an answer's Send), `GET|POST /email/u/:code` (GET only asks)
- `lib/templates.js` — `render()` → `get()` by owner → `renderRow()` (designed: `fillEmail(emailHtml(doc))`; hand-written: `substitute`), `prepare()` (save: validate a design, derive subject/html/variables; warnings for hand HTML), `substitute()`, `tokensIn()`, `describeVariables()`, `list/get/save/remove` (mtId1/mtId2 resolution, soft delete), `byId()`, `relation(row, owner)` → own / broader / other
- `lib/templatesRouter.js` — Express: `GET /email-templates[/:name]`, `POST /email-templates/save|delete` (`requireApi` → each route checks its `templatesApi` name; an id is checked against `owner(req)`: own → patched, broader → copied as the caller's own, other → 404; delete own only), `POST /email-templates/:name/preview`; gate = `config.auth`
- `lib/templatesCatalog.js` — `API` (= `templatesApi`) and `catalog` (= `templatesCatalog`, groups `emails:view|edit`, menu 'Email templates'); `migrations-auth/email_0001_templates_access.sql` (= `authMigrationsDir`) its rows + Super Admin/CompanyAdmin/Admin mappings
- `lib/htmlSafety.js` — `sanitize()`, `inspect()`; not exported or called
- `models/EmailTemplate.js` (`multiTenant: false`), `migrations/0001_email_templates.sql`, `0002_templates_tenancy.sql` (mtId1/mtId2/document), `0003_email_tracking.sql` (email_sends, email_send_links, email_events, email_unsubscribes), `0004` (sendKey/who/answer), `0005` (expiresAt)
- `bin/xeplr-email-public.js` — CLI for `startPublic()` (`--config forms.json`, `--dry-run`, …)
- `embed/embed.js` (source) → `embed/embed.min.js` (built by `npm run build:embed`, committed)

## Flow
- Internal: `POST /internal/send` → `emailHandler` → `controlling.check()` → `index.send()` → `Queue` or `utils.sendEmail()`.
- Public: browser `embed.js` → `GET /token/:key` → `POST /send/:key` → limits → honeypot → token → `checkSubmission()` → captcha → `composeMail()` → `send(form.to, …)`.
- Template: `sendTemplate(name, to, vars, opts)` → `messagesFor()` → plain: one `renderRow()`; tracked/marketing/resume: per recipient `tracking.startSend()` → `renderRow(…, { link, pixel })` → `saveLinks()` → `send(…, { text, headers })`.
- Tracking: `/email/c/:code/:n` → `tracking.record('click')` → event (automatic?) → `clickedAt` → `wake()` → host's `resume(key, output)` → 302.
- Answer buttons (`answer:<words>` links, ui-factory `answers` block): `messagesFor` refuses them without `resumeKey` (`EMAIL_ANSWERS_NEED_WAIT`), forces `waitFor: 'click'`, counts them in `link()`; a click → its page (`answerForm`: answer, comment, Send), no wake; Send = `POST /email/c/:code/:n` → `tracking.answer()` → host's `resume(key, { answer, comment })` once (a 4xx refusal → the form again, given back; `RESUME_KEY_INVALID` → Already answered).

## To change X, edit Y
- Provider settings / env → `@xeplr/utils` `emailConfigFromEnv` (required list here: `providerRequiredEnv` in `index.js`)
- `/internal/send` restrictions → `lib/controlling.js`
- Public form options / validation → `lib/public/forms.js → checkForm()` / `checkSubmission()`; mail body → `composeMail()`
- Spam defences / order → `lib/public/handler.js → sendForm()`; token rules → `formToken.js`
- Browser script → `embed/embed.js`, then `npm run build:embed`
- Template syntax → `lib/templates.js` (`TOKEN`, `substitute()`); a designed email's HTML or value filling → `@xeplr/ui-factory` `src/email.js` (never a copy here)
- What counts as automatic → `lib/tracking.js` `automatic()`; the public pages → `lib/trackingRouter.js`
- Template routes → `lib/templatesRouter.js` + its line in `lib/templatesCatalog.js` + a row in a NEW `migrations-auth/email_000N_*.sql` (`test/templatesCatalog.test.js` fails otherwise)
- Template table → NEW `migrations/000N_*.sql`

## Rules and traps
- Template bodies use `{{name}}`; single `{x}` is left alone because `@xeplr/schema-handler` resolves `{…}` in workflow inputs first.
- `EMAIL_DB_NAME` is required, one store per app (`xeplr_bi_email`); sending never needs a DB. `initTemplates()` doc comment still says "fixed at xeplr_email" — `lib/db.js` is the truth.
- `lib/db.js` binds ONLY `EmailTemplate` (`EmailTemplate.knex(conn)`): `@xeplr/db` `bindModels` sets Objection's base `Model` and re-pointed the host's models (tested). It calls `resolveConfig('email', …)` itself before migrating.
- A design with `track: true` (the designer's "Track opens and clicks", ui-factory `emailTracked`) is tracked on every send: `messagesFor` turns `opts.track` on; a sender's `track: false` never turns it off. No public address → that send goes untracked, said once (`_untrackedSaid`), not refused.
- Tracking needs `tracking({ publicUrl })`; an asked-for `track: true` is refused before any row is written otherwise (`tracking.configured()`). GET on `/email/u` never unsubscribes (scanners). A design with `{{unsubscribeLink}}` is always marketing.
- Values in a DESIGNED template are text only (fillEmail after rendering); a hand-written one substitutes raw, as before.
- Never point a website at `start()`; `startPublic()` binds `127.0.0.1` by default, and `trustProxy` only behind nginx.
- `EMAIL_PUBLIC_TOKEN_SECRET` unset → new secret per start (tokens die on restart). Throttle is in-memory, per process.
- Never patch or delete a template by id without `relation()`: the designer saves with the id it OPENED, which is the product's default until the company has its own copy.
- `requiredEnv` is a getter — read after `.env` is loaded.

## Test
- `npm test` (`node --test test/*.test.js`). `store.test.js` — real local Postgres (Mac user, no password; skipped without) + a real SMTP server: designed templates, tenancy, tracking over HTTP, unsubscribe, routes. The rest need no DB or provider: `templates.test.js` (substitution only), `controlling.test.js` (rules + the real handler over http), `public.test.js` (public handler, forms, tokens, throttle; `send` replaced), `templatesCatalog.test.js` (catalog == the real router, each route's requireApi name, the auth rows).
