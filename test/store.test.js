// The template store and tracking, against a real Postgres and a real SMTP
// conversation: designed templates, tenancy, each recipient's copy, the public
// tracking addresses over HTTP, unsubscribing, and waking a waiting run.
// Skipped, out loud, when there is no Postgres.

var { test, before, after } = require('node:test');
var assert = require('node:assert/strict');
var net = require('node:net');
var os = require('node:os');
var crypto = require('node:crypto');
var express = require('express');
var knexLib = require('knex');
var { encrypt } = require('@xeplr/utils/isomorphic/crypto');

var DB = 'xeplr_email_test_' + process.pid;
var email, admin, smtp, server, base, skip = null;
var woken = [];

// An SMTP server that keeps each message whole.
function smtpServer() {
  var messages = [];
  return new Promise(function(resolve) {
    var srv = net.createServer(function(socket) {
      var inData = false, buf = '';
      socket.write('220 test ESMTP\r\n');
      socket.on('data', function(chunk) {
        buf += String(chunk);
        var i;
        while ((i = buf.indexOf('\r\n')) !== -1) {
          var line = buf.slice(0, i); buf = buf.slice(i + 2);
          if (inData) { if (line === '.') { inData = false; socket.write('250 queued\r\n'); } else messages[messages.length - 1] += line + '\n'; continue; }
          if (/^(EHLO|HELO)/i.test(line)) socket.write('250-test\r\n250 OK\r\n');
          else if (/^DATA/i.test(line)) { inData = true; messages.push(''); socket.write('354 go on\r\n'); }
          else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
          else socket.write('250 OK\r\n');
        }
      });
    });
    srv.listen(0, '127.0.0.1', function() { resolve({ server: srv, messages: messages }); });
  });
}

// The quoted-printable body of a captured message, joined back into lines.
function bodyOf(msg) {
  return msg.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, function(m, h) { return String.fromCharCode(parseInt(h, 16)); });
}

function designedEmail(withUnsubscribe) {
  var blocks = [
    { id: 'b1', type: 'heading', props: { text: 'Hello {{firstName}}', level: 1 } },
    { id: 'b2', type: 'text', props: { text: 'Here is **10% off**. Write to [us](mailto:shop@example.com).' } },
    { id: 'b3', type: 'button', props: { label: 'Back to the shop', href: '{{shopLink}}' } }
  ];
  if (withUnsubscribe) blocks.push({ id: 'b4', type: 'text', props: { text: '[Unsubscribe]({{unsubscribeLink}})' } });
  return { kind: 'xeplr-email', version: 1, id: 'winback', name: 'Win-back', subject: 'We miss you, {{firstName}}', blocks: blocks };
}

before(async function() {
  admin = knexLib({ client: 'pg', connection: { database: 'postgres' } });
  try { await admin.raw('SELECT 1'); } catch (err) { skip = 'no Postgres available (' + err.message + ')'; return; }
  await admin.raw('DROP DATABASE IF EXISTS ??', [DB]);
  process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  var login = await encrypt(JSON.stringify({ host: 'localhost', port: 5432, user: os.userInfo().username, password: '' }), process.env.ENCRYPTION_KEY);
  smtp = await smtpServer();
  email = require('..');
  email.init({ provider: 'smtp', smtp: { host: '127.0.0.1', port: smtp.server.address().port, secure: false, ignoreTLS: true, from: 'shop@example.com' } });
  var origLog = console.log; console.log = function() {};
  try { await email.initTemplates({ connection: login, name: DB }); } finally { console.log = origLog; }

  var app = express();
  app.use(express.json());
  app.use(email.trackingRouter());
  app.use(email.templatesRouter({ owner: function(req) { return { mtId1: req.headers['x-company-id'] } } }));
  await new Promise(function(r) { server = app.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
  email.tracking({ publicUrl: base, resume: function(key, output) { woken.push({ key: key, output: output }); } });
});

after(async function() {
  if (server) server.close();
  if (smtp) smtp.server.close();
  if (!skip) {
    await require('../lib/db').close();
    await admin.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [DB]);
  }
  if (admin) await admin.destroy();
});

var BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
function get(path, ua, method) { return fetch(base + path, { method: method || 'GET', redirect: 'manual', headers: { 'user-agent': ua || BROWSER } }); }
async function sendRow(code) { return require('../lib/db').model().knex()('email_sends').where({ code: code }).first(); }
async function aged(code) { await require('../lib/db').model().knex()('email_sends').where({ code: code }).update({ sentAt: new Date(Date.now() - 60000).toISOString() }); }

test('the store binds only its own model: the host\'s models keep their own database', async function(t) {
  if (skip) return t.skip(skip);
  var { Model } = require('objection');
  var EmailTemplate = require('../models/EmailTemplate');
  assert.ok(EmailTemplate.knex(), 'the template model has the store');
  var hostModel = class extends Model { static get tableName() { return 'things'; } };
  assert.throws(function() { hostModel.knex().client; }, 'a host model was not handed the email database');
});

test('a fresh store has the tenancy columns, and a company\'s own template wins over the product\'s', async function(t) {
  if (skip) return t.skip(skip);
  await require('../lib/templates').save({ name: 'Welcome', subject: 'Welcome', html: '<p>Hi {{name}}</p>' });
  await require('../lib/templates').save({ name: 'Welcome', subject: 'Welcome to Acme', html: '<p>Hi {{name}}</p>', mtId1: 'acme' });
  assert.equal((await email.renderTemplate('Welcome', { name: 'Ann' }, { mtId1: 'acme' })).subject, 'Welcome to Acme');
  assert.equal((await email.renderTemplate('Welcome', { name: 'Ann' }, { mtId1: 'other' })).subject, 'Welcome');
  assert.equal((await email.renderTemplate('Welcome', { name: 'Ann' })).subject, 'Welcome');
});

test('a designed template: saved from its document, checked by the designer\'s rules', async function(t) {
  if (skip) return t.skip(skip);
  var saved = await require('../lib/templates').save({ name: 'Win-back', document: designedEmail(true) });
  var row = await require('../lib/templates').get('Win-back');
  assert.equal(row.subject, 'We miss you, {{firstName}}');
  assert.match(row.html, /<table role="presentation"/);
  assert.deepEqual(row.variables.map(function(v) { return v.name; }), ['firstName', 'shopLink']);
  assert.deepEqual(saved.warnings, []);
  var bad = designedEmail(true); bad.blocks[2].props.href = 'javascript:alert(1)';
  await assert.rejects(require('../lib/templates').save({ name: 'Bad', document: bad }), function(e) { return e.code === 'EMAIL_TEMPLATE_INVALID' && e.errors.length > 0; });
  var hand = await require('../lib/templates').save({ name: 'Flex', subject: 's', html: '<div style="display:flex">x</div>' });
  assert.ok(hand.warnings.length > 0, 'hand-written HTML gets advice');
});

test('a Table of rows that attaches the rest: messagesFor hands the sender the file, the copy says so', async function(t) {
  if (skip) return t.skip(skip);
  var m = await import('@xeplr/ui-factory/model');
  if (typeof m.emailRowFiles !== 'function') return t.skip('needs @xeplr/ui-factory with emailRowFiles');
  var doc = m.setEmailProperty(m.createEmail({ id: 'orders', name: 'Orders', subject: 'Your orders' }), 'track', false);   // about the rows, not tracking
  var r = m.addBlock(doc, 'rows');
  doc = m.setBlockProps(r.doc, r.id, { source: 'orders', max: 1, rest: 'csv', columns: [{ key: 'no', label: 'Order' }] });
  await require('../lib/templates').save({ name: 'Orders list', document: doc });
  var rows = [{ no: 'SO-1' }, { no: 'SO-2' }];
  var made = await email.messagesFor('Orders list', ['ann@example.com'], { orders: rows });
  assert.equal(made.files.length, 1);
  assert.equal(made.files[0].filename, 'orders.csv');
  assert.deepEqual(made.files[0].rows, rows);
  assert.ok(made.messages[0].html.includes('and 1 more — the full list is attached'));
  var few = await email.messagesFor('Orders list', ['ann@example.com'], { orders: rows.slice(0, 1) });
  assert.deepEqual(few.files, [], 'within the limit: nothing to attach');
});

test('a designed template\'s values are text, and a link value must be a link', async function(t) {
  if (skip) return t.skip(skip);
  var out = await email.renderTemplate('Win-back', { firstName: '<img src=x onerror=alert(1)>', shopLink: 'https://shop.example' }, { strict: false });
  assert.ok(out.html.includes('Hello &lt;img src=x onerror=alert(1)&gt;') && !out.html.includes('<img src=x'));
  assert.ok(out.html.includes('href="https://example.invalid/unsubscribe"'), 'a preview shows a stand-in unsubscribe link');
  await assert.rejects(email.renderTemplate('Win-back', { firstName: 'Ann', shopLink: 'javascript:alert(1)' }, { strict: false }), /cannot go in an email/);
  await assert.rejects(email.renderTemplate('Win-back', { firstName: 'Ann' }), /missing required variable\(s\): shopLink/);
  await assert.rejects(email.renderTemplate('Win-back', { firstName: 'Ann', shopLink: 'https://s.example' }), function(e) { return e.code === 'EMAIL_UNSUBSCRIBE_NEEDS_SEND'; });
});

test('tracked marketing: one copy each, links counted, a picture for opens, one-click unsubscribe', async function(t) {
  if (skip) return t.skip(skip);
  var r = await email.sendTemplate('Win-back', ['ann@example.com', 'bo@example.com'], { firstName: 'Ann', shopLink: 'https://shop.example/?a=1&b=2' }, { track: true, marketing: true, mtId1: 'acme', resumeKey: 'run-key-1' });
  assert.deepEqual(r.sent, ['ann@example.com', 'bo@example.com']);
  assert.equal(smtp.messages.length, 2);
  var ann = bodyOf(smtp.messages[0]);
  var code = r.codes['ann@example.com'];
  assert.match(ann, new RegExp('href="' + base + '/email/c/' + code + '/0"'), 'the button is counted');
  assert.ok(ann.includes('href="mailto:shop@example.com"'), 'a mailto: link goes as it is');
  assert.ok(ann.includes('href="' + base + '/email/u/' + code + '"'), 'the unsubscribe link is this copy\'s, not counted');
  assert.ok(ann.includes('src="' + base + '/email/o/' + code + '"'), 'the picture for opens');
  var headers = smtp.messages[0].split('\n\n')[0].replace(/\n[ \t]+/g, ' ');   // unfolded, as a mail app reads them
  assert.ok(headers.includes('\nList-Unsubscribe: <' + base + '/email/u/' + code + '>') || headers.startsWith('List-Unsubscribe: <' + base + '/email/u/' + code + '>'));
  assert.match(smtp.messages[0], /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
  assert.match(smtp.messages[0], /Content-Type: text\/plain/);
  assert.notEqual(r.codes['bo@example.com'], code, 'each copy its own code');
});

test('opens and clicks: people counted, scanners and Apple Mail kept apart, the waiting run woken once', async function(t) {
  if (skip) return t.skip(skip);
  var code = (await require('../lib/db').model().knex()('email_sends').where({ recipient: 'ann@example.com' }).first()).code;

  var px = await get('/email/o/' + code, 'Mozilla/5.0');
  assert.equal(px.headers.get('content-type'), 'image/gif');
  assert.equal((await sendRow(code)).openedAt, null, 'Apple Mail loading every picture is not an open');

  var early = await get('/email/c/' + code + '/0');
  assert.equal(early.status, 302);
  assert.equal((await sendRow(code)).clickedAt, null, 'a click seconds after sending is a scanner');
  assert.equal((await get('/email/c/' + code + '/0', 'Mozilla/5.0 (compatible; Barracuda link scan)')).status, 302);

  await aged(code);
  await get('/email/o/' + code);
  assert.ok((await sendRow(code)).openedAt, 'a person opening it');
  assert.equal(woken.length, 0, 'the run waits for a click, not an open');

  var click = await get('/email/c/' + code + '/0');
  assert.equal(click.status, 302);
  assert.equal(click.headers.get('location'), 'https://shop.example/?a=1&b=2');
  assert.ok((await sendRow(code)).clickedAt);
  await get('/email/c/' + code + '/0');
  assert.equal(woken.length, 1, 'woken once');
  assert.deepEqual([woken[0].key, woken[0].output.clicked, woken[0].output.url], ['run-key-1', true, 'https://shop.example/?a=1&b=2']);

  var st = await email.trackingStatus(code);
  assert.ok(st.opened && st.clicked && !st.unsubscribed);
  assert.deepEqual(st.automatic, { opens: 1, clicks: 2 });
  assert.equal((await get('/email/c/' + code + '/9')).status, 404, 'a link it never had');
  assert.equal((await get('/email/c/not-a-code-at-all-really/0')).status, 404);
});

test('a wake the run was not ready for is tried again on the next click; a gone key is not', async function(t) {
  if (skip) return t.skip(skip);
  var answers = [Object.assign(new Error('not parked yet'), { code: 'RESUME_KEY_NOT_READY' }), null];
  var calls = 0;
  email.tracking({ resume: function() { calls++; var a = answers.shift(); if (a) throw a; } });
  var origError = console.error; console.error = function() {};
  try {
    var r = await email.sendTemplate('Win-back', ['dee@example.com'], { firstName: 'D', shopLink: 'https://shop.example' }, { track: true, mtId1: 'acme', resumeKey: 'run-key-2' });
    var code = r.codes['dee@example.com'];
    await aged(code);
    await get('/email/c/' + code + '/0');
    assert.equal((await sendRow(code)).resumedAt, null, 'given back');
    await get('/email/c/' + code + '/0');
    assert.ok((await sendRow(code)).resumedAt, 'woken the second time');
    await get('/email/c/' + code + '/0');
    assert.equal(calls, 2, 'and not again');

    email.tracking({ resume: function() { calls++; throw Object.assign(new Error('gone'), { code: 'RESUME_KEY_INVALID' }); } });
    var r2 = await email.sendTemplate('Win-back', ['eve@example.com'], { firstName: 'E', shopLink: 'https://shop.example' }, { track: true, mtId1: 'acme', resumeKey: 'run-key-3' });
    await aged(r2.codes['eve@example.com']);
    await get('/email/c/' + r2.codes['eve@example.com'] + '/0');
    assert.ok((await sendRow(r2.codes['eve@example.com'])).resumedAt, 'a gone key stays used');
  } finally {
    console.error = origError;
    email.tracking({ resume: function(key, output) { woken.push({ key: key, output: output }); } });
  }
});

test('Answer buttons: each a counted link; a real click wakes the run with its answer, once; never sent with no run waiting', async function(t) {
  if (skip) return t.skip(skip);
  await require('../lib/templates').save({ name: 'Approve order', document: {
    kind: 'xeplr-email', version: 1, id: 'approve', name: 'Approve order', subject: 'Approve order {{orderNo}}?',
    blocks: [
      { id: 'b1', type: 'text', props: { text: 'Order {{orderNo}} needs your answer.' } },
      { id: 'b2', type: 'answers', props: { first: 'Approve', second: 'Send back', third: '' } }
    ]
  } });
  await assert.rejects(email.sendTemplate('Approve order', ['fay@example.com'], { orderNo: 'PO-7' }, { mtId1: 'acme' }),
    function(e) { return e.code === 'EMAIL_ANSWERS_NEED_WAIT'; }, 'no run waiting: refused, nothing sent');
  var before = smtp.messages.length;
  var r = await email.sendTemplate('Approve order', ['fay@example.com'], { orderNo: 'PO-7' }, { mtId1: 'acme', resumeKey: 'run-key-answer', waitFor: 'open' });
  assert.equal(smtp.messages.length, before + 1);
  var code = r.codes['fay@example.com'];
  var body = bodyOf(smtp.messages[smtp.messages.length - 1]);
  assert.ok(body.includes('href="' + base + '/email/c/' + code + '/0"') && body.includes('href="' + base + '/email/c/' + code + '/1"'), 'each answer a counted link');
  assert.ok(!/href="answer:/.test(body), 'no answer: link is left in the mail');
  assert.equal((await sendRow(code)).waitFor, 'click', 'waits for a click even when asked for an open: an open carries no answer');

  var start = woken.length;
  var scanned = await get('/email/c/' + code + '/1', 'Mozilla/5.0 (compatible; Barracuda link scan)');
  assert.equal(scanned.status, 200, 'a scanner gets the page, not a redirect');
  assert.equal(woken.length, start, '...and answers nothing');
  await aged(code);
  var opened = await get('/email/c/' + code + '/0');
  assert.equal(opened.status, 200);
  var html = await opened.text();
  assert.match(html, /Your answer: Approve[\s\S]*<form method="post">[\s\S]*name="comment"[\s\S]*Send/, 'a person\'s click opens the answer, a comment box and Send');
  assert.equal(woken.length, start, '...and opening it answers nothing: only Send does');
  assert.ok((await sendRow(code)).clickedAt, '...though it counts as a click');

  var postAnswer = function(n, comment) {
    return fetch(base + '/email/c/' + code + '/' + n, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': BROWSER }, body: 'comment=' + encodeURIComponent(comment) });
  };
  // The run refuses a rejection with no reason: said on the page, nothing used up.
  email.tracking({ resume: function(key, output) {
    if (output.answer === 'Send back' && !output.comment) throw Object.assign(new Error('Say why it is rejected.'), { status: 400, code: 'REASON_REQUIRED' });
    woken.push({ key: key, output: output });
  } });
  try {
    var noReason = await postAnswer(1, '');
    assert.equal(noReason.status, 400);
    assert.match(await noReason.text(), /Your answer: Send back[\s\S]*Say why it is rejected/, 'the run\'s refusal, on the page, the form again');
    assert.equal((await sendRow(code)).resumedAt, null, '...and given back, so it can be sent again');
    var sent = await postAnswer(1, 'Quantity is wrong');
    assert.equal(sent.status, 200);
    assert.match(await sent.text(), /Thank you/);
    assert.equal(woken.length, start + 1);
    assert.deepEqual([woken[start].key, woken[start].output.answer, woken[start].output.comment], ['run-key-answer', 'Send back', 'Quantity is wrong']);
    var twice = await postAnswer(0, 'changed my mind');
    assert.match(await twice.text(), /Already answered/, 'a second Send, even on the other button, says so');
    assert.match(await (await get('/email/c/' + code + '/0')).text(), /Already answered/, '...and so does opening a button again');
    assert.equal(woken.length, start + 1, '...and nothing more is woken');
    assert.equal((await fetch(base + '/email/c/' + code + '/9', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'comment=x' })).status, 404, 'a link it never had');
  } finally {
    email.tracking({ resume: function(key, output) { woken.push({ key: key, output: output }); } });
  }
});

test('an approval\'s email: Answer buttons added when the design has none, its own kept; Urgent: before the subject', async function(t) {
  if (skip) return t.skip(skip);
  await require('../lib/templates').save({ name: 'Plain approval', document: {
    kind: 'xeplr-email', version: 1, id: 'plainapproval', name: 'Plain approval', subject: 'Order {{orderNo}} to approve',
    blocks: [{ id: 'b1', type: 'text', props: { text: 'Order {{orderNo}} is waiting for you.' } }]
  } });
  var m = await email.messagesFor('Plain approval', ['gil@example.com'], { orderNo: 'PO-9' }, { mtId1: 'acme', resumeKey: 'task-key-1', answers: { first: 'Approve', second: 'Reject' }, subjectPrefix: 'Urgent:' });
  var html = m.messages[0].html;
  assert.equal(m.messages[0].subject, 'Urgent: Order PO-9 to approve');
  assert.ok(/>Approve<\/a>/.test(html) && />Reject<\/a>/.test(html), 'Approve and Reject added at the end');
  assert.ok(!/href="answer:/.test(html) && /\/email\/c\/[^"]+\/0"/.test(html), '...as counted links');
  var own = await email.messagesFor('Approve order', ['gil@example.com'], { orderNo: 'PO-9' }, { mtId1: 'acme', resumeKey: 'task-key-2', answers: { first: 'Approve', second: 'Reject' }, subjectPrefix: 'Urgent:' });
  assert.ok(/>Send back<\/a>/.test(own.messages[0].html) && !/>Reject<\/a>/.test(own.messages[0].html), 'a design with its own Answer buttons keeps them, in its words');
  var noPrefixTwice = await email.messagesFor('Plain approval', ['gil@example.com'], { orderNo: 'Urgent: x' }, { mtId1: 'acme', resumeKey: 'task-key-3', answers: {}, subjectPrefix: 'Order' });
  assert.equal(noPrefixTwice.messages[0].subject, 'Order Urgent: x to approve', 'a subject already starting with the words is not given them twice');
  await assert.rejects(email.messagesFor('Plain approval', ['gil@example.com'], { orderNo: 'PO-9' }, { mtId1: 'acme', answers: {} }),
    function(e) { return e.code === 'EMAIL_ANSWERS_NEED_WAIT'; }, 'added Answer buttons still need a run waiting');
});

test('a campaign step\'s results: each copy under its sendKey and whose it is; people only; the answer kept', async function(t) {
  if (skip) return t.skip(skip);
  var key = 'run_camp1_mail1';
  var r = await email.sendTemplate('Approve order', ['hal@example.com', 'ida@example.com', 'joe@example.com'], { orderNo: 'PO-1' },
    { mtId1: 'acme', mtId2: 'w1', resumeKey: 'camp-wait', sendKey: key, who: ['cust1', 'cust2', 'cust3'] });
  var other = await email.sendTemplate('Approve order', ['hal@example.com'], { orderNo: 'PO-2' },
    { mtId1: 'acme', resumeKey: 'camp2-wait', sendKey: 'run_camp2_mail1', who: { 'hal@example.com': 'cust1' } });
  var c1 = r.codes['hal@example.com'], c2 = r.codes['ida@example.com'];
  await aged(c1); await aged(c2);
  await get('/email/o/' + c2);
  await fetch(base + '/email/c/' + c1 + '/0', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': BROWSER }, body: 'comment=' + encodeURIComponent('Looks good') });
  await get('/email/c/' + r.codes['joe@example.com'] + '/0', 'Mozilla/5.0 (compatible; Barracuda link scan)');
  var res = await email.sendResults(key, { mtId1: 'acme' });
  assert.deepEqual(res.map(function(x) { return x.who; }), ['cust1', 'cust2', 'cust3'], 'one row per copy, in the order sent, whose it is');
  var by = {}; res.forEach(function(x) { by[x.who] = x; });
  assert.ok(by.cust1.clicked && by.cust1.opened && by.cust1.answer === 'Approve' && by.cust1.comment === 'Looks good', 'answered: clicked, the answer and its comment kept');
  assert.ok(by.cust2.opened && !by.cust2.clicked && by.cust2.answer === null, 'opened only');
  assert.ok(!by.cust3.opened && !by.cust3.clicked, 'a scanner\'s click is no one\'s');
  assert.equal(res[0].email, 'hal@example.com');
  assert.equal((await email.sendResults('run_camp2_mail1', { mtId1: 'acme' })).length, 1, 'another campaign\'s copy to the same person is its own');
  assert.equal((await email.sendResults(key, { mtId1: 'other-co' })).length, 0, 'another company finds nothing under the same key');
  assert.equal((await email.sendResults(key, { mtId1: 'acme', mtId2: 'w9' })).length, 0, '...nor another workspace');
  assert.deepEqual(await email.sendResults(null, { mtId1: 'acme' }), []);
  assert.ok(other.codes['hal@example.com']);
});

test('a waiting copy past its expiresAt: a click wakes nothing and says the link has expired; before it, it works', async function(t) {
  if (skip) return t.skip(skip);
  var start = woken.length;
  var soon = new Date(Date.now() + 60 * 60000).toISOString();
  var inTime = await email.sendTemplate('Win-back', ['kim@example.com'], { firstName: 'K', shopLink: 'https://shop.example/verify' }, { mtId1: 'verify-co', resumeKey: 'verify-in-time', waitFor: 'click', expiresAt: soon });
  var c1 = inTime.codes['kim@example.com'];
  assert.equal(new Date((await sendRow(c1)).expiresAt).toISOString(), soon, 'kept on the copy');
  await aged(c1);
  var ok = await get('/email/c/' + c1 + '/0');
  assert.equal(ok.status, 302, 'in time: sent on');
  assert.deepEqual(woken.slice(start).map(function(w) { return w.key; }), ['verify-in-time'], '...and the run woken');

  var late = await email.sendTemplate('Win-back', ['lou@example.com'], { firstName: 'L', shopLink: 'https://shop.example/verify' }, { mtId1: 'verify-co', resumeKey: 'verify-late', waitFor: 'click', expiresAt: soon });
  var c2 = late.codes['lou@example.com'];
  await aged(c2);
  await require('../lib/db').model().knex()('email_sends').where({ code: c2 }).update({ expiresAt: new Date(Date.now() - 1000).toISOString() });
  var gone = await get('/email/c/' + c2 + '/0');
  assert.equal(gone.status, 410, 'late: 410, not sent on');
  assert.match(await gone.text(), /This link has expired/);
  assert.ok(!woken.slice(start).some(function(w) { return w.key === 'verify-late'; }), '...and nothing woken');
  assert.ok((await sendRow(c2)).clickedAt, '...the click still counted');

  var ask = await email.sendTemplate('Approve order', ['max@example.com'], { orderNo: 'PO-8' }, { mtId1: 'verify-co', resumeKey: 'answer-late', expiresAt: soon });
  var c3 = ask.codes['max@example.com'];
  await aged(c3);
  await require('../lib/db').model().knex()('email_sends').where({ code: c3 }).update({ expiresAt: new Date(Date.now() - 1000).toISOString() });
  assert.match(await (await get('/email/c/' + c3 + '/0')).text(), /This link has expired/, 'an Answer button too');
  var sent = await fetch(base + '/email/c/' + c3 + '/0', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': BROWSER }, body: 'comment=late' });
  assert.equal(sent.status, 410, '...and its Send');
  assert.ok(!woken.slice(start).some(function(w) { return w.key === 'answer-late'; }) && (await sendRow(c3)).answer === null, '...answering nothing');

  await assert.rejects(email.messagesFor('Win-back', ['x@example.com'], { firstName: 'X', shopLink: 'https://a.example' }, { mtId1: 'verify-co', expiresAt: soon }), /needs resumeKey/);
  await assert.rejects(email.messagesFor('Win-back', ['x@example.com'], { firstName: 'X', shopLink: 'https://a.example' }, { mtId1: 'verify-co', resumeKey: 'k', expiresAt: 'tomorrowish' }), /not a time/);
});

test('unsubscribe: the page asks, the button does it, and the next marketing mail skips them', async function(t) {
  if (skip) return t.skip(skip);
  var code = (await require('../lib/db').model().knex()('email_sends').where({ recipient: 'bo@example.com' }).first()).code;
  var page = await get('/email/u/' + code);
  assert.match(await page.text(), /Unsubscribe\?[\s\S]*<form method="post">/);
  assert.equal((await sendRow(code)).unsubscribedAt, null, 'opening the page unsubscribes no one');

  var oneClick = await fetch(base + '/email/u/' + code, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  assert.equal(oneClick.status, 200);
  assert.match(await oneClick.text(), /You are unsubscribed/);
  assert.ok((await sendRow(code)).unsubscribedAt);

  var before = smtp.messages.length;
  var r = await email.sendTemplate('Win-back', ['bo@example.com', 'cy@example.com'], { firstName: 'X', shopLink: 'https://shop.example' }, { marketing: true, mtId1: 'acme' });
  assert.deepEqual(r.sent, ['cy@example.com']);
  assert.deepEqual(r.skipped, [{ to: 'bo@example.com', reason: 'unsubscribed' }]);
  assert.equal(smtp.messages.length, before + 1);
  var unasked = await email.sendTemplate('Win-back', ['bo@example.com'], { firstName: 'X', shopLink: 'https://shop.example' }, { mtId1: 'acme' });
  assert.deepEqual(unasked.skipped, [{ to: 'bo@example.com', reason: 'unsubscribed' }], 'a design with an unsubscribe link is marketing even when not said');
  var other = await email.sendTemplate('Win-back', ['bo@example.com'], { firstName: 'X', shopLink: 'https://shop.example' }, { marketing: true, mtId1: 'another-company' });
  assert.deepEqual(other.sent, ['bo@example.com'], 'unsubscribed from acme\'s marketing only');
});

test('refused before anything is sent: marketing without an unsubscribe link, tracking hand-written HTML, no public address', async function(t) {
  if (skip) return t.skip(skip);
  await require('../lib/templates').save({ name: 'No-unsub', document: designedEmail(false) });
  var before = smtp.messages.length;
  await assert.rejects(email.sendTemplate('No-unsub', ['a@example.com'], { firstName: 'A', shopLink: 'https://s.example' }, { marketing: true }), /no \{\{unsubscribeLink\}\}/);
  await assert.rejects(email.sendTemplate('Welcome', ['a@example.com'], { name: 'A' }, { track: true }), /hand-written HTML/);
  email.tracking({ publicUrl: '' });
  try {
    await assert.rejects(email.sendTemplate('No-unsub', ['a@example.com'], { firstName: 'A', shopLink: 'https://s.example' }, { track: true }), /no public address/);
  } finally { email.tracking({ publicUrl: base }); }
  assert.equal(smtp.messages.length, before);
  var plain = await email.sendTemplate('No-unsub', ['a@example.com', 'b@example.com'], { firstName: 'A', shopLink: 'https://s.example' });
  assert.equal(smtp.messages.length, before + 1, 'untracked: one message for everyone, as before');
  assert.doesNotMatch(bodyOf(smtp.messages[before]), /\/email\/(o|c)\//);
  assert.deepEqual(plain.codes, {});
});

test('a design with "Track opens and clicks" on: every send tracked with nothing asked; a sender cannot turn it off; no public address sends it untracked', async function(t) {
  if (skip) return t.skip(skip);
  var doc = Object.assign(designedEmail(false), { track: true });
  await require('../lib/templates').save({ name: 'Tracked by design', document: doc });
  var vars = { firstName: 'Ann', shopLink: 'https://shop.example/' };
  var r = await email.sendTemplate('Tracked by design', ['ann@example.com', 'bo@example.com'], vars, { mtId1: 'acme' });
  var code = r.codes['ann@example.com'];
  assert.ok(code && r.codes['bo@example.com'] && code !== r.codes['bo@example.com'], 'one copy each, its own code');
  var row = await sendRow(code);
  assert.equal(row.tracked, true);
  assert.equal(row.recipient, 'ann@example.com');
  var body = bodyOf(smtp.messages[smtp.messages.length - 2]);
  assert.match(body, new RegExp('href="' + base + '/email/c/' + code + '/0"'), 'the link is counted');
  assert.ok(body.includes('/email/o/' + code + '" width="1"'), 'the picture for opens');   // the address itself: SMTP may double a dot at a line's start
  await aged(code);
  var click = await get('/email/c/' + code + '/0');
  assert.equal(click.status, 302);
  assert.ok((await sendRow(code)).clickedAt, 'the click is recorded');

  var off = await email.sendTemplate('Tracked by design', ['cy@example.com'], vars, { track: false });
  assert.equal((await sendRow(off.codes['cy@example.com'])).tracked, true, 'track: false from a sender does not turn it off');

  email.tracking({ publicUrl: '' });
  var warn = console.warn, said = [];
  console.warn = function(m) { said.push(m); };
  try {
    var before = smtp.messages.length;
    var plain = await email.sendTemplate('Tracked by design', ['dee@example.com'], vars);
    await email.sendTemplate('Tracked by design', ['dee@example.com'], vars);
    assert.deepEqual(plain.codes, {}, 'no public address: sent untracked');
    assert.equal(smtp.messages.length, before + 2);
    assert.doesNotMatch(bodyOf(smtp.messages[before]), /\/email\/(o|c)\//);
    assert.equal(said.length, 1, 'said once in the log');
    assert.match(said[0], /"Tracked by design" is set to be tracked/);
  } finally { console.warn = warn; email.tracking({ publicUrl: base }); }
});

test('the template routes: save a design, list it, and its totals', async function(t) {
  if (skip) return t.skip(skip);
  var res = await fetch(base + '/email-templates/save', { method: 'POST', headers: { 'content-type': 'application/json', 'x-company-id': 'acme' }, body: JSON.stringify({ name: 'Acme mail', document: designedEmail(true) }) });
  var body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body.warnings, []);
  var bad = designedEmail(true); bad.subject = '';
  var refused = await fetch(base + '/email-templates/save', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Bad', document: bad }) });
  assert.equal(refused.status, 400);
  assert.ok((await refused.json()).errors.some(function(e) { return e.path === 'subject'; }));
  var list = await (await fetch(base + '/email-templates', { headers: { 'x-company-id': 'acme' } })).json();
  var mine = list.dataArray.find(function(x) { return x.name === 'Acme mail'; });
  assert.ok(mine && mine.designed);
  var one = await (await fetch(base + '/email-templates/Acme%20mail', { headers: { 'x-company-id': 'acme' } })).json();
  assert.equal(one.dataArray[0].document.kind, 'xeplr-email');
  var totals = await (await fetch(base + '/email-templates/Win-back/sends', { headers: { 'x-company-id': 'acme' } })).json();
  assert.deepEqual(totals.dataArray[0], { sent: 5, opened: 3, clicked: 3, unsubscribed: 1 });
});

test('an id says which template, never whose: a company\'s first save is its own copy; another\'s row is not there', async function(t) {
  if (skip) return t.skip(skip);
  var T = require('../lib/templates');
  var doc = function(subject) { var d = designedEmail(false); d.subject = subject; return d; };
  function post(path, body, company) {
    var h = { 'content-type': 'application/json' };
    if (company) h['x-company-id'] = company;
    return fetch(base + path, { method: 'POST', headers: h, body: JSON.stringify(body) });
  }
  var product = await T.save({ name: 'Invite', document: doc('Your interview') });
  var opened = (await (await fetch(base + '/email-templates/Invite', { headers: { 'x-company-id': 'acme' } })).json()).dataArray[0];
  assert.equal(opened.id, product.id, 'acme has no copy yet: the designer opens the product\'s');

  var res = await post('/email-templates/save', { id: opened.id, name: 'Invite', document: doc('Your interview at Acme') }, 'acme');
  var body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.copied, true);
  assert.notEqual(body.updatedIds[0], product.id, 'a new row, acme\'s own');
  assert.equal((await T.byId(product.id)).subject, 'Your interview', 'the product\'s default is untouched');
  assert.equal((await email.renderTemplate('Invite', { firstName: 'A', shopLink: 'https://s.example' }, { mtId1: 'acme' })).subject, 'Your interview at Acme');
  assert.equal((await email.renderTemplate('Invite', { firstName: 'A', shopLink: 'https://s.example' }, { mtId1: 'globex' })).subject, 'Your interview', 'other companies still get the default');

  var again = await (await post('/email-templates/save', { id: body.updatedIds[0], name: 'Invite', document: doc('Acme: your interview') }, 'acme')).json();
  assert.deepEqual([again.copied, again.updatedIds[0]], [false, body.updatedIds[0]], 'acme\'s own row is updated in place');

  var foreign = await post('/email-templates/save', { id: body.updatedIds[0], name: 'Invite', document: doc('Hijacked') }, 'globex');
  assert.equal(foreign.status, 404, 'another company\'s row answers as if it were not there');
  assert.equal((await T.byId(body.updatedIds[0])).subject, 'Acme: your interview');

  assert.equal((await post('/email-templates/delete', { ids: [product.id] }, 'acme')).status, 403, 'a company cannot remove the default');
  assert.equal((await post('/email-templates/delete', { ids: [body.updatedIds[0]] }, 'globex')).status, 404);
  assert.equal((await T.byId(product.id)).isActive, true);
  assert.equal((await post('/email-templates/delete', { ids: [body.updatedIds[0]] }, 'acme')).status, 200, 'its own copy, yes');
  assert.equal((await email.renderTemplate('Invite', { firstName: 'A', shopLink: 'https://s.example' }, { mtId1: 'acme' })).subject, 'Your interview', 'and the default is back for it');
  assert.equal((await post('/email-templates/delete', { ids: [product.id] })).status, 200, 'the product\'s owner removes its own');
});
