# @xeplr/email — map

Three things: (1) sending — a thin wrapper over `@xeplr/utils` `sendEmail` (SMTP / SES / Azure / Brevo)
with an optional queue and a plain-HTTP `/internal/send` service; (2) a PUBLIC forms service for websites
(separate process, never takes `to`/`html` from a request) + `embed/embed.js`; (3) an optional per-app
template store (`email_templates`). Used by actions, actions-params, workflow-api, suite workflow, BI backend.
The provider code itself lives in `@xeplr/utils`, not here.

## Where things are
- `index.js` — `init()`, `configureFromEnv()`, `send()` (queue or direct), `start()` (internal HTTP, base-apis `createHttpServer`), `startPublic()`, `initTemplates()`, `templatesRouter()`, `renderTemplate()`, `sendTemplate()`, `requiredEnv` (getter, per `EMAIL_PROVIDER`), `templatesRequiredEnv`
- `lib/emailHandler.js` — internal plain-http handler: `GET /`, `POST /internal/send` (no auth by design)
- `lib/controlling.js` — `allow` body rules for `/internal/send`: `compileRules()`, `check()` (403 naming the field), `fromEnv()` (`EMAIL_ALLOW`)
- `lib/public/handler.js` → `createPublicHandler()` — `/public/v1/forms|token|send/:key`, `/embed*.js`, `/health`; `clientIp()`, `parseSubmission()`, `verifyTurnstile()`
- `lib/public/forms.js` — `loadForms()` / `checkForm()` (forms.json validated at boot), `originAllowed()`, `checkSubmission()`, `composeMail()`, `escapeHtml()`
- `lib/public/formToken.js` → `createFormTokens()` (HMAC, single use, min/max age); `lib/public/throttle.js` → `createThrottle()` (in-memory)
- `lib/db.js` → `ready()` (ensureDatabase + `sqlMigrator.up` with `migrationsFor('email')` + `getConnection(bind:false)`), `model()`, `dbName()` (`EMAIL_DB_NAME`, no default)
- `lib/templates.js` — `render()` (`{{token}}`, strict on required vars), `substitute()`, `tokensIn()`, `describeVariables()`, `list/get/save/remove` (mtId1/mtId2 resolution, soft delete)
- `lib/templatesRouter.js` — Express: `GET /email-templates[/:name]`, `POST /email-templates/save|delete`, `POST /email-templates/:name/preview`; gate = `config.auth`
- `lib/htmlSafety.js` — `sanitize()`, `inspect()`; not exported or called
- `models/EmailTemplate.js` (`multiTenant: false`), `migrations/0001_email_templates.sql`
- `bin/xeplr-email-public.js` — CLI for `startPublic()` (`--config forms.json`, `--dry-run`, …)
- `embed/embed.js` (source) → `embed/embed.min.js` (built by `npm run build:embed`, committed)

## Flow
- Internal: `POST /internal/send` → `emailHandler` → `controlling.check()` → `index.send()` → `Queue` or `utils.sendEmail()`.
- Public: browser `embed.js` → `GET /token/:key` → `POST /send/:key` → limits → honeypot → token → `checkSubmission()` → captcha → `composeMail()` → `send(form.to, …)`.
- Template: `sendTemplate(name, to, vars)` → `templates.render()` → `send()`.

## To change X, edit Y
- Provider settings / env → `@xeplr/utils` `emailConfigFromEnv` (required list here: `providerRequiredEnv` in `index.js`)
- `/internal/send` restrictions → `lib/controlling.js`
- Public form options / validation → `lib/public/forms.js → checkForm()` / `checkSubmission()`; mail body → `composeMail()`
- Spam defences / order → `lib/public/handler.js → sendForm()`; token rules → `formToken.js`
- Browser script → `embed/embed.js`, then `npm run build:embed`
- Template syntax → `lib/templates.js` (`TOKEN`, `substitute()`)
- Template routes → `lib/templatesRouter.js` (host adds the `apis` rows in its `migrations-auth/`)
- Template table → NEW `migrations/000N_*.sql`

## Rules and traps
- Template bodies use `{{name}}`; single `{x}` is left alone because `@xeplr/schema-handler` resolves `{…}` in workflow inputs first.
- `EMAIL_DB_NAME` is required, one store per app (`xeplr_bi_email`); sending never needs a DB. `initTemplates()` doc comment still says "fixed at xeplr_email" — `lib/db.js` is the truth.
- Known gaps (README → Limitations): needs `resolveConfig('email', …)` before `initTemplates()`; `bindModels` rebinds Objection's base `Model` process-wide; `list/get/save` use `mtId1`/`mtId2` columns that `0001` does not create; `models/EmailTemplate.js` cites a `0002_templates_tenancy.sql` that does not exist.
- Never point a website at `start()`; `startPublic()` binds `127.0.0.1` by default, and `trustProxy` only behind nginx.
- `EMAIL_PUBLIC_TOKEN_SECRET` unset → new secret per start (tokens die on restart). Throttle is in-memory, per process.
- `requiredEnv` is a getter — read after `.env` is loaded.

## Test
- `npm test` (`node --test test/*.test.js`) — no DB or provider: `templates.test.js` (substitution only), `controlling.test.js` (rules + the real handler over http), `public.test.js` (public handler, forms, tokens, throttle; `send` replaced). The template store and DB paths are untested.
