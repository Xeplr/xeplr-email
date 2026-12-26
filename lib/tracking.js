// TRACKING — what happened to a mail after it was sent: opened, a link
// clicked, unsubscribed. Only for a send that asks for it; see
// migrations/0003_email_tracking.sql for what is kept.
//
// HOW: each recipient's copy gets a code. Its links are swapped for
//   <publicUrl>/email/c/<code>/<n>  — counted, then sent on to the real link
// and a 1×1 picture <publicUrl>/email/o/<code> is added for opens. The
// unsubscribe address <publicUrl>/email/u/<code> goes in {{unsubscribeLink}}
// and in the List-Unsubscribe header (one click, from the mail app itself).
// lib/trackingRouter.js answers those addresses.
//
// WHAT IT CANNOT KNOW, said where it is shown: opens are a picture loading,
// and Apple Mail loads every picture in advance while Gmail and Outlook may
// load none; company mail filters click every link to scan it. Those are
// kept, marked `automatic`, and never count as the person opening or
// clicking (automatic() below). Clicks are the trustworthy signal.

var crypto = require('crypto');
var db = require('./db');

var _config = { publicUrl: null, resume: null };

/**
 * @param {object} config
 * @param {string} config.publicUrl  where this app is reached from outside
 *   (https://app.example.com) — the tracking addresses start with it. The
 *   host passes the address it already has; nothing here guesses it.
 * @param {function} [config.resume]  (resumeKey, output) → a workflow run
 *   parked on a mail is woken with { opened | clicked, url?, at }.
 */
function configure(config) {
  config = config || {};
  if (config.publicUrl !== undefined) {
    var u = String(config.publicUrl || '').replace(/\/+$/, '');
    if (u && !/^https?:\/\/[^/]+/i.test(u)) throw new Error('email tracking: publicUrl must be a web address (https://…), not "' + config.publicUrl + '".');
    _config.publicUrl = u || null;
  }
  if (config.resume !== undefined) _config.resume = typeof config.resume === 'function' ? config.resume : null;
}

function publicUrl() {
  if (!_config.publicUrl) {
    throw new Error('email tracking: no public address — call require("@xeplr/email").tracking({ publicUrl }) at boot with the address this app is reached at. Without it a tracked link would go nowhere.');
  }
  return _config.publicUrl;
}

/** Whether tracking has its public address (tracking({ publicUrl }) was called). */
function configured() { return Boolean(_config.publicUrl); }

function newId() { return crypto.randomBytes(12).toString('hex').slice(0, 24); }
// 32 characters of base64url: 192 random bits. The code is the only key to
// a recipient's events and unsubscribe, so it cannot be guessable.
function newCode() { return crypto.randomBytes(24).toString('base64url'); }

function knex() { return db.model().knex(); }

function addresses(code) {
  var base = publicUrl();
  return {
    open: base + '/email/o/' + code,
    click: function(n) { return base + '/email/c/' + code + '/' + n; },
    unsubscribe: base + '/email/u/' + code
  };
}

/**
 * One recipient's row, before the mail goes: written first because a mail
 * scanner can click a link seconds after delivery.
 * → { id, code, urls }
 */
async function startSend(opts) {
  var id = newId();
  var code = newCode();
  var urls = addresses(code);
  await knex()('email_sends').insert({
    id: id, code: code, templateName: opts.templateName || null, recipient: String(opts.to).toLowerCase(),
    mtId1: opts.mtId1 || '*', mtId2: opts.mtId2 || '*', tracked: Boolean(opts.track), marketing: Boolean(opts.marketing),
    resumeKey: opts.resumeKey || null, waitFor: opts.resumeKey ? (opts.waitFor === 'open' ? 'open' : 'click') : null,
    // Which campaign's step sent it, and whose it is (results()).
    sendKey: opts.sendKey ? String(opts.sendKey).slice(0, 160) : null,
    who: opts.who !== undefined && opts.who !== null && opts.who !== '' ? String(opts.who).slice(0, 255) : null,
    // When the waiting run stops waiting (migration 0005): after it, expired().
    expiresAt: opts.resumeKey && opts.expiresAt ? new Date(opts.expiresAt).toISOString() : null
  });
  return { id: id, code: code, urls: urls };
}

/** The links of a copy, as the renderer handed them over — saved for /email/c. */
async function saveLinks(sendId, links) {
  if (!links.length) return;
  await knex()('email_send_links').insert(links.map(function(url, n) { return { sendId: sendId, n: n, url: url }; }));
}

/** Who no longer gets this company's marketing mail, of these addresses (lower case). */
async function unsubscribed(recipients, mtId1) {
  var list = recipients.map(function(r) { return String(r).toLowerCase(); });
  if (!list.length) return [];
  var rows = await knex()('email_unsubscribes').whereIn('email', list).where('mtId1', mtId1 || '*').select('email');
  return rows.map(function(r) { return r.email; });
}

// ── events ────────────────────────────────────────────────────────────────

// Mail filters and link scanners that fetch a mail's addresses on their own.
var SCANNER = /bot|crawl|spider|scan|preview|barracuda|mimecast|proofpoint|safelinks|urldefense|forcepoint|symantec|trendmicro|python|curl|wget|go-http|java\/|okhttp|headless/i;

/**
 * Whether an event was not a person: a HEAD request, a known scanner, Apple
 * Mail's privacy proxy (which loads every picture with "Mozilla/5.0" and
 * nothing more), or a click within 10 seconds of sending — no one reads a
 * mail and clicks that fast, a scanner does.
 */
function automatic(kind, req, send) {
  var ua = String((req.headers && req.headers['user-agent']) || '');
  if (req.method === 'HEAD') return true;
  if (!ua || SCANNER.test(ua)) return true;
  if (kind === 'open' && ua.trim() === 'Mozilla/5.0') return true;
  if (kind === 'click' && send && Date.now() - new Date(send.sentAt).getTime() < 10000) return true;
  return false;
}

/**
 * Whether a copy's wait is over unanswered: its run stopped waiting at
 * expiresAt ("If it takes longer than"), so a click now wakes nothing and the
 * person is told the link has expired — not sent on as if it worked.
 */
function expired(send, now) {
  return Boolean(send && send.resumeKey && send.expiresAt && !send.resumedAt &&
    new Date(send.expiresAt).getTime() <= (now || Date.now()));
}

async function sendByCode(code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(code)) return null;
  return (await knex()('email_sends').where({ code: code }).first()) || null;
}

/**
 * Record an event for a code. → { send, link?, automatic } or null (no such
 * code — or no such link). The first REAL open/click sets openedAt/clickedAt
 * and wakes a run waiting for it, once.
 */
async function record(kind, code, req, n) {
  var send = await sendByCode(code);
  if (!send) return null;
  var link = null;
  if (kind === 'click') {
    var num = Number(n);
    if (!Number.isInteger(num) || num < 0) return null;
    link = await knex()('email_send_links').where({ sendId: send.id, n: num }).first();
    if (!link) return null;
  }
  var auto = automatic(kind, req, send);
  await knex()('email_events').insert({
    id: newId(), sendId: send.id, kind: kind, n: link ? link.n : null, automatic: auto,
    userAgent: String((req.headers && req.headers['user-agent']) || '').slice(0, 512) || null
  });
  if (!auto) {
    var col = kind === 'open' ? 'openedAt' : kind === 'click' ? 'clickedAt' : 'unsubscribedAt';
    var now = new Date().toISOString();
    await knex()('email_sends').where({ id: send.id }).whereNull(col).update({ [col]: now });
    // A click is a read too: a mail whose picture was blocked is still opened.
    if (kind === 'click') await knex()('email_sends').where({ id: send.id }).whereNull('openedAt').update({ openedAt: now });
    // An Answer button's click only OPENS its page (answer, comment, Send):
    // the answer is given by Send (answer() below), never by the click.
    if (!expired(send) && !(kind === 'click' && (await answerOfLink(link)) !== null)) await wake(send, kind, link, now);
  }
  return { send: send, link: link, automatic: auto, expired: expired(send) };
}

async function wake(send, kind, link, at) {
  if (!send.resumeKey || !_config.resume || kind === 'unsubscribe') return;
  if (send.waitFor === 'click' && kind !== 'click') return;
  // Once: only the request that sets resumedAt wakes the run.
  var claimed = await knex()('email_sends').where({ id: send.id }).whereNull('resumedAt').update({ resumedAt: at });
  if (!claimed) return;
  try {
    // An Answer button's click hands the run its answer ({ answer: 'Yes' }),
    // not a web address.
    var answer = kind === 'click' ? await answerOfLink(link) : null;
    await _config.resume(send.resumeKey, kind === 'click'
      ? (answer !== null ? { opened: true, clicked: true, answer: answer, at: at } : { opened: true, clicked: true, url: link.url, at: at })
      : { opened: true, clicked: false, at: at });
  } catch (err) {
    // Given back, so the next real event tries again — the run's step may not
    // have parked yet (RESUME_KEY_NOT_READY), or the engine was briefly away.
    // Only a key that is gone for good (RESUME_KEY_INVALID) stays used.
    if (err && err.code !== 'RESUME_KEY_INVALID') {
      await knex()('email_sends').where({ id: send.id }).update({ resumedAt: null });
    }
    console.error('[email] could not wake the workflow waiting on ' + send.recipient + ': ' + err.message);
  }
}

/**
 * SEND ON AN ANSWER'S PAGE: the run waiting on this copy is woken with
 * { opened, clicked, answer, comment, at }, once.
 * → { ok: true } | { already: true } | { refused: message } (the run said no —
 *   e.g. a rejection needs a reason; given back, so it can be sent again) |
 *   null (no such code or link, or not an answer).
 */
/** The address behind a copy's link n, or null. */
async function linkOf(code, n) {
  var send = await sendByCode(code);
  if (!send || !Number.isInteger(Number(n))) return null;
  var link = await knex()('email_send_links').where({ sendId: send.id, n: Number(n) }).first();
  return link ? link.url : null;
}

async function answer(code, n, comment) {
  var send = await sendByCode(code);
  if (!send) return null;
  var num = Number(n);
  if (!Number.isInteger(num) || num < 0) return null;
  var link = await knex()('email_send_links').where({ sendId: send.id, n: num }).first();
  var words = await answerOfLink(link);
  if (words === null) return null;
  if (!send.resumeKey || !_config.resume) return { refused: 'Nothing is waiting for this answer.' };
  if (expired(send)) return { expired: true };
  var at = new Date().toISOString();
  var claimed = await knex()('email_sends').where({ id: send.id }).whereNull('resumedAt').update({ resumedAt: at });
  if (!claimed) return { already: true };
  var note0 = typeof comment === 'string' && comment.trim() ? comment.trim().slice(0, 2000) : null;
  // Kept on the copy, so a campaign's results say what each person answered.
  await knex()('email_sends').where({ id: send.id }).update({ answer: String(words).slice(0, 120), answerComment: note0 });
  await knex()('email_sends').where({ id: send.id }).whereNull('clickedAt').update({ clickedAt: at });
  await knex()('email_sends').where({ id: send.id }).whereNull('openedAt').update({ openedAt: at });
  var note = typeof comment === 'string' && comment.trim() ? comment.trim().slice(0, 2000) : null;
  try {
    await _config.resume(send.resumeKey, { opened: true, clicked: true, answer: words, comment: note, at: at });
    return { ok: true };
  } catch (err) {
    // A key that is gone for good stays used: someone else answered first.
    if (err && err.code === 'RESUME_KEY_INVALID') return { already: true, message: err.message };
    await knex()('email_sends').where({ id: send.id }).update({ resumedAt: null, answer: null, answerComment: null });
    // The run's own refusal, in its words (a reason it needs, a step not ready).
    return { refused: (err && err.status && err.status < 500 && err.message) || 'It could not be sent just now. Please try again in a minute.' };
  }
}

/** The answer an Answer button's link gives (@xeplr/ui-factory answerOf), or null. */
async function answerOfLink(link) {
  if (!link || !/^answer:/i.test(String(link.url || ''))) return null;
  var m = await require('./designed').load();
  return typeof m.answerOf === 'function' ? m.answerOf(link.url) : null;
}

/** Unsubscribe the recipient of a code from its company's marketing mail. */
async function unsubscribe(code, req) {
  var r = await record('unsubscribe', code, req);
  if (!r) return null;
  await knex().raw('INSERT INTO "email_unsubscribes" ("email", "mtId1", "sendId") VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
    [r.send.recipient, r.send.mtId1, r.send.id]);
  // Always, automatic or not: only a POST reaches here (the page's button,
  // or the mail app's one-click unsubscribe), and both mean it. A scanner
  // fetching the GET page unsubscribes no one.
  await knex()('email_sends').where({ id: r.send.id }).whereNull('unsubscribedAt').update({ unsubscribedAt: new Date().toISOString() });
  return r.send;
}

// ── what it adds up to ────────────────────────────────────────────────────

/** One copy: { recipient, sentAt, opened, clicked, unsubscribed, automatic: { opens, clicks } }. */
async function status(code) {
  var send = await sendByCode(code);
  if (!send) return null;
  var autos = await knex()('email_events').where({ sendId: send.id, automatic: true }).select('kind');
  return {
    recipient: send.recipient, templateName: send.templateName, sentAt: send.sentAt,
    opened: send.openedAt, clicked: send.clickedAt, unsubscribed: send.unsubscribedAt,
    automatic: { opens: autos.filter(function(a) { return a.kind === 'open'; }).length, clicks: autos.filter(function(a) { return a.kind === 'click'; }).length }
  };
}

/** A template's sends for a company: { sent, opened, clicked, unsubscribed } (people, not events). */
async function totals(templateName, mtId1) {
  var row = await knex()('email_sends')
    .where({ templateName: templateName, mtId1: mtId1 || '*' })
    .select(knex().raw('count(*)::int AS sent'), knex().raw('count("openedAt")::int AS opened'),
      knex().raw('count("clickedAt")::int AS clicked'), knex().raw('count("unsubscribedAt")::int AS unsubscribed'))
    .first();
  return row;
}

/**
 * A CAMPAIGN STEP'S RESULTS: one row per copy its step sent, in this company
 * (and workspace, when given): [{ who, email, sentAt, opened, openedAt,
 * clicked, clickedAt, answer, comment, unsubscribed }]. People only — an
 * automatic open or click (a scanner, Apple Mail's preloading) is not in
 * opened / clicked. In the order they were sent.
 */
async function results(sendKey, mt) {
  if (!sendKey) return [];
  var m = mt || {};
  var q = knex()('email_sends').where({ sendKey: String(sendKey), mtId1: m.mtId1 || '*' });
  if (m.mtId2) q = q.where({ mtId2: m.mtId2 });
  var rows = await q.orderBy('sentAt', 'asc').select('who', 'recipient', 'sentAt', 'openedAt', 'clickedAt', 'unsubscribedAt', 'answer', 'answerComment');
  return rows.map(function(r) {
    return {
      who: r.who, email: r.recipient, sentAt: r.sentAt,
      opened: Boolean(r.openedAt), openedAt: r.openedAt || null,
      clicked: Boolean(r.clickedAt), clickedAt: r.clickedAt || null,
      answer: r.answer || null, comment: r.answerComment || null,
      unsubscribed: Boolean(r.unsubscribedAt)
    };
  });
}

module.exports = {
  results: results,
  configure: configure, configured: configured, publicUrl: publicUrl, startSend: startSend, saveLinks: saveLinks, unsubscribed: unsubscribed, answerOfLink: answerOfLink, answer: answer, linkOf: linkOf, expired: expired,
  record: record, unsubscribe: unsubscribe, status: status, totals: totals, automatic: automatic, sendByCode: sendByCode
};
