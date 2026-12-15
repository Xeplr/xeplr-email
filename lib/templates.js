// Rendering a stored template into a sendable message.
//
// VARIABLE SYNTAX IS {{name}}, not {name}, and the difference matters.
// A template body lives in this database and never passes through a caller's
// own interpolation — but the VALUES a caller supplies do. @xeplr/schema-
// handler (which the workflow engine uses on every step's inputs) resolves
// {token} and treats {{token}} as an escape. So a workflow step supplies
// `templateVars: { name: '{params.name}' }`, the engine resolves that to a
// real name, and only then does this file substitute it into `{{name}}`.
// Using {name} in bodies would have meant the engine trying to resolve the
// template's own placeholders against the run context, which it cannot see.

var crypto = require('crypto');
var db = require('./db');
var designed = require('./designed');

// Filled in by the sender (lib/tracking.js) when the send has an unsubscribe
// address, never by the caller: not a variable a template asks for.
var UNSUBSCRIBE = 'unsubscribeLink';
// What a preview shows for it: a real-looking address that goes nowhere.
var PREVIEW_UNSUBSCRIBE = 'https://example.invalid/unsubscribe';

function newId() {
  // 25 chars to match the id column and the rest of the suite's varchar(25).
  return crypto.randomBytes(12).toString('hex').slice(0, 24);
}

// {{ name }} / {{name}} — whitespace tolerated, because people type it.
var TOKEN = /\{\{\s*([\w.]+)\s*\}\}/g;

function substitute(str, vars) {
  if (str == null) return null;
  return String(str).replace(TOKEN, function(_, key) {
    var v = vars[key];
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** Every {{token}} a body actually contains, in order of first appearance. */
function tokensIn(str) {
  var found = [];
  String(str || '').replace(TOKEN, function(_, key) {
    if (found.indexOf(key) === -1) found.push(key);
    return '';
  });
  return found;
}

/**
 * The variables a template uses — declared ones first, then any {{token}} that
 * appears in the body but was never declared.
 *
 * Undeclared tokens are surfaced rather than ignored: a body saying
 * "Hi {{frstName}}" with `firstName` declared is a typo that would otherwise
 * ship silently and mail somebody "Hi ,".
 */
function describeVariables(template) {
  var declared = (template.variables || []).map(function(v) {
    return { name: v.name, description: v.description || null, required: v.required !== false, declared: true };
  });
  var names = declared.map(function(v) { return v.name; });
  var used = tokensIn(template.subject).concat(tokensIn(template.html)).concat(tokensIn(template.text));
  used.forEach(function(t) {
    if (names.indexOf(t) === -1) {
      names.push(t);
      declared.push({ name: t, description: null, required: false, declared: false });
    }
  });
  return declared;
}

/**
 * Render a template by NAME into { subject, html, text }.
 *
 * By name rather than id because that is what a caller stores: a workflow step
 * holding a uuid is unreadable in a diff and wrong in the next environment,
 * where the same template has a different id.
 *
 * @param {string} name
 * @param {object} [vars]
 * @param {object} [opts]
 * @param {boolean} [opts.strict=true] — refuse to render when a REQUIRED
 *   variable is missing. On by default: half-rendered mail reaches a customer
 *   and cannot be recalled, so failing loudly is the cheaper outcome.
 * @param {string} [opts.mtId1] / [opts.mtId2] — whose template: the
 *   workspace's own, else the company's, else the product's ('*'). Omitted =
 *   the product's — a mail sent before anyone belongs anywhere.
 */
async function render(name, vars, opts) {
  vars = vars || {};
  opts = opts || {};
  var tpl = await get(name, opts.mtId1, opts.mtId2);
  if (!tpl) {
    var err = new Error('No email template named "' + name + '".');
    err.code = 'EMAIL_TEMPLATE_NOT_FOUND';
    throw err;
  }
  return renderRow(tpl, vars, opts);
}

/**
 * A template row → { templateName, subject, html, text, designed }.
 *
 * A DESIGNED template (`document`) is drawn from its document now, then the
 * values are put in by fillEmail: each one as text, escaped — never markup —
 * and a value in a link must make a link (EMAIL_BAD_VALUE otherwise).
 * `opts.link` / `opts.pixel` are tracking's (lib/tracking.js).
 *
 * A hand-written one is substituted as it always was: values go in as they
 * are, so its author decides what they may contain.
 */
async function renderRow(tpl, vars, opts) {
  vars = vars || {};
  opts = opts || {};
  var strict = opts.strict !== false;
  if (strict) {
    var missing = (tpl.variables || [])
      .filter(function(v) { return v.required !== false && v.name !== UNSUBSCRIBE; })
      .filter(function(v) { return vars[v.name] === undefined || vars[v.name] === null || vars[v.name] === ''; })
      .map(function(v) { return v.name; });
    if (missing.length) {
      var e2 = new Error('Template "' + tpl.name + '" is missing required variable(s): ' + missing.join(', ') + '.');
      e2.code = 'EMAIL_TEMPLATE_MISSING_VARS';
      throw e2;
    }
  }

  if (designed.isDocument(tpl.document)) {
    var m = await designed.load();
    // {{unsubscribeLink}} is each copy's own, made by a send (index.js
    // messagesFor). Rendered alone, a preview shows a stand-in; anything
    // else is told to send it.
    if ((vars[UNSUBSCRIBE] === undefined || vars[UNSUBSCRIBE] === null || vars[UNSUBSCRIBE] === '') && m.emailValues(tpl.document).indexOf(UNSUBSCRIBE) !== -1) {
      if (strict) {
        var needs = new Error('Template "' + tpl.name + '" has an unsubscribe link, which each copy gets its own of when it is sent: send it with sendTemplate rather than rendering it alone.');
        needs.code = 'EMAIL_UNSUBSCRIBE_NEEDS_SEND';
        throw needs;
      }
      vars = Object.assign({}, vars, { [UNSUBSCRIBE]: PREVIEW_UNSUBSCRIBE });
    }
    var made = m.fillEmail(m.emailHtml(tpl.document), vars, { link: opts.link, pixel: opts.pixel });
    return { templateName: tpl.name, subject: made.subject, html: made.html, text: made.text, designed: true };
  }
  return {
    templateName: tpl.name,
    subject: substitute(tpl.subject, vars),
    html: substitute(tpl.html, vars),
    text: substitute(tpl.text, vars),
    designed: false
  };
}

/**
 * What a template will save as: a designed one is checked by the designer's
 * own rules (refused with `.errors` when they refuse it) and its subject,
 * HTML, text and variables are made from the document; hand-written HTML is
 * kept as written, with `warnings` for what mail clients will draw
 * differently (advice only).
 */
async function prepare(entry) {
  var m = await designed.load();
  if (entry.document !== undefined && entry.document !== null) {
    if (!designed.isDocument(entry.document)) {
      var bad = new Error('document must be an email designed with the email designer (kind "xeplr-email").');
      bad.code = 'EMAIL_TEMPLATE_INVALID';
      throw bad;
    }
    var check = m.validateEmail(entry.document);
    if (!check.ok) {
      var inv = new Error('The email cannot be saved as it is: ' + check.errors.map(function(e) { return e.path + ' ' + e.message; }).join('; '));
      inv.code = 'EMAIL_TEMPLATE_INVALID';
      inv.errors = check.errors;
      throw inv;
    }
    var made = m.emailHtml(entry.document);
    var variables = entry.variables || m.emailValues(entry.document)
      .filter(function(n) { return n !== UNSUBSCRIBE; })
      .map(function(n) { return { name: n, required: true }; });
    return Object.assign({}, entry, { subject: made.subject, html: made.html, text: made.text, variables: variables, warnings: [] });
  }
  return Object.assign({}, entry, { document: null, warnings: entry.html ? m.emailWarnings(entry.html) : [] });
}

// ── CRUD ────────────────────────────────────────────────────────────────

var ALL = '*';

/**
 * Every template this tenant can use — its own, plus the ones inherited from
 * the company and from the product, with the nearest one winning.
 *
 * A name appears once. Seeing "User Registration" three times, each row
 * looking identical in a list, is not a choice anybody can make correctly.
 */
async function list(mtId1, mtId2) {
  var company = mtId1 || ALL;
  var workspace = mtId2 || ALL;
  var rows = await db.model().query()
    .where({ isActive: true })
    .whereIn('mtId1', [company, ALL])
    .whereIn('mtId2', [workspace, ALL])
    .orderBy('name');

  var byName = {};
  rows.forEach(function(row) {
    var held = byName[row.name];
    if (!held || rank(row, company, workspace) > rank(held, company, workspace)) byName[row.name] = row;
  });
  return Object.keys(byName).sort().map(function(name) { return byName[name]; });
}

// How SPECIFIC a row is to the caller. Exact workspace beats company-wide
// beats the product's own — the same order an override is expected to work in
// anywhere else in this system.
function rank(row, company, workspace) {
  var score = 0;
  if (row.mtId1 === company && company !== ALL) score += 2;
  if (row.mtId2 === workspace && workspace !== ALL) score += 1;
  return score;
}

/**
 * ONE template by name, resolved most-specific-first.
 *
 * Explicit rather than a BaseModel tenant filter, and the difference matters:
 * an automatic filter returns NOTHING for a send that has no tenant context —
 * a registration or invitation mail, which goes out before the recipient has
 * joined anything — and nothing is silence rather than an error. Here, no
 * tenant simply resolves to the product's own template at ('*', '*').
 */
async function get(name, mtId1, mtId2) {
  var company = mtId1 || ALL;
  var workspace = mtId2 || ALL;
  var candidates = [
    { mtId1: company, mtId2: workspace },
    { mtId1: company, mtId2: ALL },
    { mtId1: ALL, mtId2: ALL }
  ];
  for (var i = 0; i < candidates.length; i++) {
    var row = await db.model().query()
      .where({ name: name, isActive: true, mtId1: candidates[i].mtId1, mtId2: candidates[i].mtId2 })
      .first();
    if (row) return row;
  }
  return null;
}

/**
 * Create or update → { id, warnings }. `entry.mtId1` decides ownership: a
 * value makes it that tenant's own, omitted makes it a platform template.
 * `entry.document` makes it a designed email (see prepare()).
 *
 * An existing row's owner is NEVER changed here — a patch that silently moved
 * a platform default into one tenant would take it away from every other.
 */
async function save(entry, userId) {
  entry = await prepare(entry);
  var now = new Date().toISOString();
  if (entry.id) {
    await db.model().query().findById(entry.id).patch({
      name: entry.name, description: entry.description, subject: entry.subject,
      html: entry.html, text: entry.text, variables: entry.variables || [], document: entry.document,
      recordModifiedDate: now, recordModifiedBy: userId || null
    });
    return { id: entry.id, warnings: entry.warnings };
  }
  var id = newId();
  await db.model().query().insert({
    id: id, name: entry.name, description: entry.description || null,
    subject: entry.subject, html: entry.html || null, text: entry.text || null,
    variables: entry.variables || [], document: entry.document, isActive: true,
    mtId1: entry.mtId1 || ALL,
    mtId2: entry.mtId2 || ALL,
    recordCreatedDate: now, recordCreatedBy: userId || null
  });
  return { id: id, warnings: entry.warnings };
}

/** One row by id, any owner, active or not (the router decides what the caller may do with it). */
async function byId(id) {
  if (!id) return null;
  return (await db.model().query().findById(String(id))) || null;
}

/**
 * Whose a row is, to a caller who owns `owner` ({ mtId1, mtId2 }, either
 * omitted = '*'): 'own' (exactly the caller's), 'broader' (one the caller
 * reads but does not own: the product's, or the company's to a workspace),
 * or 'other' (another tenant's).
 */
function relation(row, owner) {
  var company = (owner && owner.mtId1) || ALL;
  var workspace = (owner && owner.mtId2) || ALL;
  var rowCompany = row.mtId1 || ALL;
  var rowWorkspace = row.mtId2 || ALL;
  if (rowCompany === company && rowWorkspace === workspace) return 'own';
  var companyOk = rowCompany === company || rowCompany === ALL;
  var workspaceOk = rowWorkspace === workspace || rowWorkspace === ALL;
  return companyOk && workspaceOk ? 'broader' : 'other';
}

// Soft delete, matching the rest of the suite — and the partial unique index
// on (name) WHERE isActive means the name frees up for a replacement.
async function remove(id, userId) {
  return db.model().query().findById(id).patch({
    isActive: false, recordModifiedDate: new Date().toISOString(), recordModifiedBy: userId || null
  });
}

module.exports = {
  UNSUBSCRIBE: UNSUBSCRIBE,
  render: render,
  renderRow: renderRow,
  prepare: prepare,
  describeVariables: describeVariables,
  tokensIn: tokensIn,
  substitute: substitute,
  list: list,
  get: get,
  byId: byId,
  relation: relation,
  save: save,
  remove: remove
};
