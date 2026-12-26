const { configureEmail, sendEmail } = require('@xeplr/utils');
const Queue = require('@xeplr/utils/lib/queue');
// The PLAIN Node HTTP server (no Express, no auth gate) — base-apis 2.x
// exports it as createHttpServer; 1.x called it `http`.
const { createHttpServer: httpFactory } = require('@xeplr/base-apis');
const emailHandler = require('./lib/emailHandler');
const controlling = require('./lib/controlling');
// The TEMPLATE STORE — this service's own database. Required lazily inside
// initTemplates so an install that only sends mail never needs @xeplr/db or a
// database at all; everything below it is unchanged and still works with no
// templates configured.
let _templatesDb = null;
let _templates = null;

var _queue = null;
var _healthy = false;
var _testTo = null;
var _allowRules = null;

/**
 * Initialize xeplr-email (configure the email provider).
 *
 * @param {object} config
 * @param {string} config.provider - 'smtp' | 'aws' | 'azure' | 'brevo'
 * @param {boolean} [config.useQueue=false] - Queue emails instead of sending immediately
 * @param {number} [config.flushIntervalInSeconds=5] - Queue flush interval
 * @param {number} [config.maxEmptyTicks=3] - Auto-pause after N empty ticks
 * @param {string} [config.testTo] - Send a test email on startup to verify health
 * @param {object} [config.smtp] - { host, port, user, pass, from }
 * @param {object} [config.aws] - { region, accessKeyId, secretAccessKey, from }
 * @param {object} [config.azure] - { connectionString, from }
 * @param {object} [config.brevo] - { apiKey, fromEmail, fromName }
 * @param {object} [config.allow] - The body pattern POST /internal/send accepts
 *   (lib/controlling.js). Falls back to EMAIL_ALLOW; unset, every send is accepted.
 */
function init(config = {}) {
  // First, so a malformed rule stops the boot before anything is configured.
  _allowRules = config.allow ? controlling.compileRules(config.allow) : controlling.fromEnv();

  if (config.provider) {
    configureEmail(config);
  }

  if (config.useQueue) {
    _queue = new Queue({
      action: async function(item) {
        await sendEmail(item.to, item.subject, item.html, item.cc, item.attachments, item.extra);
      },
      autoIntervalInSeconds: config.flushIntervalInSeconds || 5,
      maxEmptyTicks: config.maxEmptyTicks || 3
    });
  }

  _testTo = config.testTo || process.env.EMAIL_TEST_TO || null;

  if (_testTo) {
    _sendTestEmail();
  }
}

async function _sendTestEmail() {
  try {
    var timestamp = new Date().toISOString();
    await sendEmail(
      [_testTo],
      'xeplr-email health check - ' + timestamp,
      '<p>Email service started and healthy at <strong>' + timestamp + '</strong></p>'
    );
    _healthy = true;
  } catch (err) {
    _healthy = false;
    console.error('[email] health check FAILED — could not send test mail to ' +
      _testTo + ': ' + (err && err.message ? err.message : err));
  }
}

/**
 * Check if the email service is healthy (test email was sent successfully).
 */
function isHealthy() {
  return _healthy;
}

/** The compiled body rules /internal/send checks against, or null when off. */
function getAllowRules() {
  return _allowRules;
}

/**
 * Send an email. If useQueue is enabled, queues the email for later delivery.
 *
 * @param {string[]} to - Recipient emails
 * @param {string} subject - Email subject
 * @param {string} html - HTML body
 * @param {string[]} [cc] - CC recipients
 * @param {string[]} [attachments] - File paths to attach
 * @param {object} [extra] - { text, headers }: a plain-text part and mail
 *   headers (List-Unsubscribe…), as @xeplr/utils sendEmail takes them
 */
function send(to, subject, html, cc, attachments, extra) {
  if (_queue) {
    _queue.addToQueue({ to, subject, html, cc, attachments, extra });
  } else {
    return sendEmail(to, subject, html, cc, attachments, extra);
  }
}

/**
 * Start xeplr-email as a standalone plain HTTP server.
 *
 * @param {object} config
 * @param {number|string} config.port - Port to listen on (default: EMAIL_PORT env or 19007)
 * @param {string} [config.provider] - Email provider
 * @param {boolean} [config.useQueue=false] - Queue emails
 * @param {string} [config.testTo] - Send test email on startup
 * @param {object} [config.smtp] - SMTP options
 * @param {object} [config.aws] - AWS SES options
 * @param {object} [config.azure] - Azure Communication options
 * @param {object} [config.brevo] - Brevo options
 * @returns {http.Server}
 */
function start(config = {}) {
  init(config);

  var port = config.port || process.env.EMAIL_PORT || 19007;
  return httpFactory.init(port, 'xeplr-email', emailHandler);
}

/**
 * Start the PUBLIC email service — what a website's forms reach. A separate
 * process from start(): this one never takes a recipient, a subject or HTML
 * from a request, only a form's key and its field values; the forms
 * themselves are config (lib/public/forms.js). Never point a website at
 * start()'s /internal/send.
 *
 * @param {object} config
 * @param {object} config.forms - { key: { to, subject, fields, origins, limits, … } }
 * @param {number|string} [config.port] - default EMAIL_PUBLIC_PORT or 19008
 * @param {string} [config.host] - default EMAIL_PUBLIC_HOST or 127.0.0.1: only nginx on the same
 *   machine reaches it. Anything wider lets a caller skip nginx and claim any X-Real-IP
 * @param {number} [config.maxBodyBytes=10240] - a larger request is refused (413)
 * @param {boolean} [config.trustProxy=false] - behind nginx: read the visitor's address from X-Real-IP
 * @param {boolean} [config.dryRun=false] - log each mail instead of sending it
 * @param {object} [config.tokens] - form tokens: { ttlSeconds=3600, minSeconds=3, perIpPerHour=30 }.
 *   The signing secret comes from EMAIL_PUBLIC_TOKEN_SECRET; unset, a new one each start (lib/public/formToken.js)
 * @param {string} [config.provider] - and its settings, as for init(); omitted, the provider comes from the environment
 * @returns {http.Server}
 */
function startPublic(config = {}) {
  var { loadForms } = require('./lib/public/forms');
  var { createPublicHandler } = require('./lib/public/handler');
  var forms = loadForms(config);   // a bad form stops the boot, naming it

  if (config.provider) {
    init(config);
  } else if (!configureFromEnv() && !config.dryRun) {
    throw new Error('email public: no provider — set EMAIL_PROVIDER and its settings, or pass config.provider. Nothing would ever be sent.');
  }

  var port = config.port || process.env.EMAIL_PUBLIC_PORT || 19008;
  var handler = createPublicHandler({
    forms: forms,
    // Read through module.exports so a test (or an app) can replace send().
    send: function(to, subject, html) { return module.exports.send(to, subject, html); },
    maxBodyBytes: config.maxBodyBytes,
    trustProxy: config.trustProxy,
    dryRun: config.dryRun,
    log: config.log,
    // The secret never goes in forms.json, which sits beside a website's code.
    tokens: Object.assign({}, config.tokens, { secret: process.env.EMAIL_PUBLIC_TOKEN_SECRET || undefined })
  });
  var host = config.host || process.env.EMAIL_PUBLIC_HOST || '127.0.0.1';
  console.log('[email-public] forms: ' + Object.keys(forms).join(', ') + (config.dryRun ? ' (DRY RUN — nothing is sent)' : ''));
  // Its own plain server rather than base-apis', which listens on every
  // address and takes no host. This one must not: see config.host.
  var server = require('http').createServer(handler);
  server.on('error', function(err) {
    if (err.code === 'EADDRINUSE') { console.error('[email-public] ' + host + ':' + port + ' is already in use'); process.exit(1); }
    throw err;
  });
  server.listen(Number(port), host, function() {
    console.log('[email-public] listening on ' + host + ':' + server.address().port);
  });
  return server;
}

// Env vars this library needs (Brevo provider). Apps that send email spread
// this into their env.required.js — names owned here, not re-listed per app.
// WHICH vars are mandatory depends on the PROVIDER. A fixed BREVO_* list
// refused to boot an install running on SMTP, over credentials it never uses
// — and the reverse would wave through a real misconfiguration. Only the
// providers emailConfigFromEnv actually builds a config for are listed;
// anything else needs EMAIL_PROVIDER alone.
//
// Read at ACCESS time (see the getter on module.exports, not a constant): a
// consumer loads its .env and only then requires env.required.js, so the
// provider is not known when this module is first evaluated.
var providerRequiredEnv = {
  brevo: ['BREVO_API_KEY', 'BREVO_FROM_EMAIL', 'BREVO_FROM_NAME'],
  // SMTP_PORT is deliberately absent — it defaults to 587 (STARTTLS), which
  // is a protocol default, not a guess at where data lives.
  smtp: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']
};

function requiredEnvFor(provider) {
  var extra = providerRequiredEnv[String(provider || '').toLowerCase()] || [];
  return ['EMAIL_PROVIDER'].concat(extra);
}

// SENDING mail and STORING templates are two different capabilities, so they
// are two different lists. Most apps only send — they need a provider and no
// database at all (see the note at the top of this file). Only an app that
// calls initTemplates() needs a store, and only that app spreads this:
//
//   ...require('@xeplr/email').templatesRequiredEnv,   // EMAIL_DB_NAME
//
// Required with no default because TEMPLATES ARE APP-SPECIFIC — a
// registration mail is written for one product's wording and branding. One
// shared store would mean two apps overwriting each other's template of the
// same name, so each app owns its own (see lib/db.js).
var templatesRequiredEnv = ['EMAIL_DB_NAME'];

/**
 * Configure the email provider from the environment — reads process.env (NOT a
 * .env file; the consumer app loads that). So no app/lib hand-wires email:
 * call this once at boot and everything that uses @xeplr/utils sendEmail (auth,
 * jobs, …) is ready. No-op + returns false if EMAIL_PROVIDER isn't set.
 */
function configureFromEnv() {
  // Single source for env→email config lives in @xeplr/utils. Here we reuse it,
  // then run it through init() so the wrapper's queue/health extras apply too.
  var config = require('@xeplr/utils').emailConfigFromEnv();
  if (!config) return false;
  init(config);
  return true;
}

/**
 * Bring up the template store: connect, create the database if absent, run
 * migrations. Call once at boot IF you want templates — sending works without
 * it, so an install that does not use templates configures nothing.
 *
 * Connection comes from the shared XEPLR_DB_CONNECTION (override with
 * EMAIL_DB_CONNECTION_INFO_ENCRYPTED). Database: config.name, else
 * EMAIL_DB_NAME — required, no default (lib/db.js). An app may pass its own
 * database's name: the store is a few tables, and the app is its only user.
 */
async function initTemplates(config) {
  _templatesDb = require('./lib/db');
  _templates = require('./lib/templates');
  await _templatesDb.ready(config);
  return _templates;
}

/** Express router for template CRUD + preview. Mount after initTemplates(). */
function templatesRouter(config) {
  return require('./lib/templatesRouter')(config);
}

/**
 * Render a stored template into { subject, html, text }.
 * Throws EMAIL_TEMPLATE_NOT_FOUND / EMAIL_TEMPLATE_MISSING_VARS.
 */
async function renderTemplate(name, variables, opts) {
  if (!_templates) throw new Error('email: call initTemplates() before renderTemplate().');
  return _templates.render(name, variables, opts);
}

// Said once per process: a design set to be tracked, on an app without tracking.
var _untrackedSaid = false;

/**
 * Each recipient's own copy of a stored template, ready to hand to any sender
 * (this package's send(), or a step's own SMTP connection):
 *   → { messages: [{ to, subject, html, text, headers, code? }], skipped: [{ to, reason }] }
 *
 * Plain (no track, no marketing): one message for all recipients, as before.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.track]      count opens and clicks — a designed
 *   template only (its links are known). On by itself when the design's
 *   "Track opens and clicks" is on (track: true); false never turns that off
 * @param {boolean} [opts.marketing]  a marketing mail (always so for a design
 *   that carries {{unsubscribeLink}}): whoever unsubscribed
 *   from this company's marketing mail is skipped, and each copy gets its
 *   {{unsubscribeLink}} and a one-click List-Unsubscribe header. The design
 *   must carry {{unsubscribeLink}} somewhere, or it is refused
 * @param {string} [opts.mtId1] / [opts.mtId2]  whose template and whose
 *   marketing list
 * @param {object} [opts.answers]  { first, second, third? }: Answer buttons
 *   added at the end when the design has none (an approval's Approve / Reject)
 * @param {string} [opts.subjectPrefix]  words before the subject ("Urgent:")
 * @param {string} [opts.sendKey]  which campaign step sent it ("<campaignRunId>_<stepKey>"):
 *   each copy recorded under it, read back by results(sendKey)
 * @param {*} [opts.who]  whose copy it is (a customer id): one value, a list in
 *   recipients' order, or { address: value }
 * @param {string} [opts.resumeKey]   a workflow run waiting on this mail,
 *   woken by the first real open — or click, with opts.waitFor: 'click'
 *   (the default for a run, as opens are not reliable)
 * @param {string} [opts.expiresAt]  when the waiting run stops waiting (its
 *   "If it takes longer than"): a click after it wakes nothing and shows
 *   "This link has expired". Only with opts.resumeKey.
 */
async function messagesFor(name, to, variables, opts) {
  opts = opts || {};
  if (!_templates) throw new Error('email: call initTemplates() before sending a template.');
  if (opts.expiresAt !== undefined && opts.expiresAt !== null && opts.expiresAt !== '') {
    if (isNaN(new Date(opts.expiresAt).getTime())) throw new Error('email: expiresAt "' + opts.expiresAt + '" is not a time.');
    if (!opts.resumeKey) throw new Error('email: expiresAt is when a waiting run stops waiting, so it needs resumeKey.');
  }
  var recipients = (Array.isArray(to) ? to : [to]).map(function(r) { return String(r).trim(); }).filter(Boolean);
  if (!recipients.length) throw new Error('email: no one to send "' + name + '" to.');
  var tpl = await _templates.get(name, opts.mtId1, opts.mtId2);
  if (!tpl) {
    var nf = new Error('No email template named "' + name + '".');
    nf.code = 'EMAIL_TEMPLATE_NOT_FOUND';
    throw nf;
  }
  // ANSWER BUTTONS ADDED WHEN THE DESIGN HAS NONE (opts.answers: { first,
  // second, third? }): an approval's email always carries Approve / Reject,
  // whether or not the person who designed it put them in. Its own block,
  // where they put it and in their words, is kept as it is.
  if (opts.answers && require('./lib/designed').isDocument(tpl.document)) {
    var mA = await require('./lib/designed').load();
    if (typeof mA.emailAsksAnswer === 'function' && !mA.emailAsksAnswer(tpl.document)) {
      var block = { id: 'xeplr_answers', type: 'answers', props: Object.assign({ first: 'Approve', second: 'Reject', third: '', align: 'left', radius: 6 }, opts.answers) };
      tpl = Object.assign({}, tpl, { document: Object.assign({}, tpl.document, { blocks: (tpl.document.blocks || []).concat([block]) }) });
    }
  }
  // A design with an unsubscribe link IS marketing: each copy must get its
  // own link, and whoever unsubscribed must not get it.
  var designedDoc = require('./lib/designed').isDocument(tpl.document);
  if (designedDoc && !opts.marketing && (await require('./lib/designed').load()).emailValues(tpl.document).indexOf(_templates.UNSUBSCRIBE) !== -1) {
    opts = Object.assign({}, opts, { marketing: true });
  }
  // ANSWER BUTTONS (@xeplr/ui-factory's `answers` block): each copy's buttons
  // must reach the run waiting on this mail, or they would go nowhere. So a
  // send with them and no run waiting is refused, and the run waits for a
  // CLICK — an open carries no answer.
  var m0 = designedDoc ? await require('./lib/designed').load() : null;
  var asksAnswer = Boolean(m0 && typeof m0.emailAsksAnswer === 'function' && m0.emailAsksAnswer(tpl.document));
  if (asksAnswer && !opts.resumeKey) {
    var lone = new Error('Template "' + name + '" has Answer buttons: send it from a workflow step that waits for the reply, so a click reaches the run.');
    lone.code = 'EMAIL_ANSWERS_NEED_WAIT';
    throw lone;
  }
  if (asksAnswer) opts = Object.assign({}, opts, { waitFor: 'click' });
  // TRACKED BY ITS DESIGN — the designer's "Track opens and clicks" (on for a
  // new email, @xeplr/ui-factory 1.51): every send of it counts opens and
  // clicks, from any step, with nothing to set there. A sender can add
  // tracking, never take it away. An app with no public address for tracking
  // sends it untracked (said once in the log) instead of refusing every mail.
  if (!opts.track && m0 && typeof m0.emailTracked === 'function' && m0.emailTracked(tpl.document)) {
    if (require('./lib/tracking').configured()) opts = Object.assign({}, opts, { track: true });
    else if (!_untrackedSaid) {
      _untrackedSaid = true;
      console.warn('[email] "' + name + '" is set to be tracked, but tracking has no public address (tracking({ publicUrl })): sent untracked.');
    }
  }
  // A campaign step's copies are each recorded (sendKey), so they are one each too.
  var perCopy = Boolean(opts.track || opts.marketing || opts.resumeKey || opts.sendKey);
  // A TABLE OF ROWS that attaches the rest: the files each copy carries, the
  // same for every copy (the rows are the send's, not a recipient's). The
  // sender writes and attaches them (@xeplr/actions email-send).
  var files = designedDoc ? await rowFiles(tpl.document, variables) : [];
  if (!perCopy) {
    var one = await _templates.renderRow(tpl, variables, opts);
    return { messages: [{ to: recipients, subject: withPrefix(opts, one.subject), html: one.html, text: one.text, headers: null }], skipped: [], files: files };
  }

  var tracking = require('./lib/tracking');
  var designed = require('./lib/designed');
  if (!designed.isDocument(tpl.document)) {
    var hand = new Error('Template "' + name + '" is hand-written HTML: tracking, unsubscribe links and waiting on a mail need a template made in the email designer.');
    hand.code = 'EMAIL_TEMPLATE_NOT_DESIGNED';
    throw hand;
  }
  if (opts.marketing) {
    var used = (await designed.load()).emailValues(tpl.document);
    if (used.indexOf(_templates.UNSUBSCRIBE) === -1) {
      var noLink = new Error('Template "' + name + '" is sent as marketing but has no {{unsubscribeLink}}: add one (usually at the bottom) in the email designer.');
      noLink.code = 'EMAIL_NO_UNSUBSCRIBE';
      throw noLink;
    }
  }
  tracking.publicUrl();   // refuses now, before anything is recorded, when it is not set

  var skipped = [];
  if (opts.marketing) {
    var gone = await tracking.unsubscribed(recipients, opts.mtId1);
    recipients = recipients.filter(function(r) {
      if (gone.indexOf(r.toLowerCase()) === -1) return true;
      skipped.push({ to: r, reason: 'unsubscribed' });
      return false;
    });
  }

  var messages = [];
  for (var i = 0; i < recipients.length; i++) {
    var started = await tracking.startSend({
      to: recipients[i], templateName: tpl.name, mtId1: opts.mtId1, mtId2: opts.mtId2,
      track: opts.track, marketing: opts.marketing, resumeKey: opts.resumeKey, waitFor: opts.waitFor,
      sendKey: opts.sendKey, who: whoFor(opts, recipients[i], i), expiresAt: opts.expiresAt
    });
    var links = [];
    var vars = Object.assign({}, variables);
    if (opts.marketing) vars[_templates.UNSUBSCRIBE] = started.urls.unsubscribe;
    var copy = await _templates.renderRow(tpl, vars, Object.assign({}, opts, opts.track || opts.resumeKey ? {
      // Only web links and Answer buttons (answer:<words>) are counted;
      // mailto:/tel: and the unsubscribe link itself go as they are.
      link: function(url) {
        var answer = m0 && typeof m0.answerOf === 'function' ? m0.answerOf(url) : null;
        if ((!/^https?:\/\//i.test(url) && answer === null) || url === started.urls.unsubscribe) return url;
        links.push(url);
        return started.urls.click(links.length - 1);
      },
      pixel: started.urls.open
    } : {}));
    await tracking.saveLinks(started.id, links);
    messages.push({
      to: [recipients[i]], subject: withPrefix(opts, copy.subject), html: copy.html, text: copy.text, code: started.code,
      headers: opts.marketing
        ? { 'List-Unsubscribe': '<' + started.urls.unsubscribe + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
        : null
    });
  }
  return { messages: messages, skipped: skipped, files: files };
}

/** Whose copy this is: opts.who (one value, or { address: value }, or a list in recipients' order). */
function whoFor(opts, recipient, i) {
  var w = opts && opts.who;
  if (w === undefined || w === null) return null;
  if (Array.isArray(w)) return w[i] === undefined ? null : w[i];
  if (typeof w === 'object') return w[recipient] !== undefined ? w[recipient] : (w[String(recipient).toLowerCase()] !== undefined ? w[String(recipient).toLowerCase()] : null);
  return w;
}

/** opts.subjectPrefix ("Urgent:") before the subject, once. */
function withPrefix(opts, subject) {
  var p = opts && typeof opts.subjectPrefix === 'string' ? opts.subjectPrefix.trim() : '';
  if (!p) return subject;
  var s = String(subject || '');
  return s.toLowerCase().indexOf(p.toLowerCase()) === 0 ? s : p + ' ' + s;
}

/** The row files a designed email attaches (ui-factory emailRowFiles; none with an older one). */
async function rowFiles(doc, variables) {
  var m = await require('./lib/designed').load();
  return typeof m.emailRowFiles === 'function' ? m.emailRowFiles(doc, variables || {}) : [];
}

/**
 * Send a stored template — each recipient's copy (see messagesFor) handed to
 * the configured provider. → { sent: [to…], skipped: [{ to, reason }], codes: { to: code } }
 */
async function sendTemplate(name, to, variables, opts) {
  opts = opts || {};
  var made = await messagesFor(name, to, variables, opts);
  var sent = [];
  var codes = {};
  for (var i = 0; i < made.messages.length; i++) {
    var m = made.messages[i];
    await send(m.to, m.subject, m.html, opts.cc, opts.attachments, { text: m.text, headers: m.headers });
    sent = sent.concat(m.to);
    if (m.code) codes[m.to[0]] = m.code;
  }
  return { sent: sent, skipped: made.skipped, codes: codes };
}

/**
 * Turn tracking on for this process: where it is reached from outside, and
 * (optional) how to wake a workflow run waiting on a mail. Mount
 * trackingRouter() on that address, outside the sign-in gate.
 *   tracking({ publicUrl: 'https://app.example.com', resume: (key, output) => engine.resumeByKey(key, output) })
 */
function tracking(config) {
  require('./lib/tracking').configure(config);
}

/** The public /email/o|c|u routes (no sign-in by design). Mount after initTemplates(). */
function trackingRouter() {
  return require('./lib/trackingRouter')();
}

/** One copy's state by its code: opened / clicked / unsubscribed, and the automatic events beside them. */
/** A campaign step's results (lib/tracking.js results): one row per copy, people only. */
function sendResults(sendKey, mt) {
  return require('./lib/tracking').results(sendKey, mt);
}

function trackingStatus(code) {
  return require('./lib/tracking').status(code);
}

function templatesReady() {
  return Boolean(_templatesDb && _templatesDb.isInitialised());
}

module.exports = {
  templatesRequiredEnv,
  initTemplates,
  templatesRouter,
  // The template routes' permissions: names, catalog, the auth rows' folder.
  templatesApi: require('./lib/templatesCatalog').API,
  templatesCatalog: require('./lib/templatesCatalog').catalog,
  authMigrationsDir: require('path').join(__dirname, 'migrations-auth'),
  renderTemplate,
  messagesFor,
  sendTemplate,
  tracking,
  trackingRouter,
  trackingStatus,
  sendResults,
  templatesReady,
  init,
  configureFromEnv,
  start,
  startPublic,
  send,
  isHealthy,
  getAllowRules,
  controlling
};

// A getter, so `...require('@xeplr/email').requiredEnv` reflects the provider
// the consumer configured rather than whatever was set when this file loaded.
Object.defineProperty(module.exports, 'requiredEnv', {
  enumerable: true,
  get: function () { return requiredEnvFor(process.env.EMAIL_PROVIDER); }
});
