// The PUBLIC tracking addresses a mail's recipient reaches — no sign-in, by
// design: the person reading a mail is not signed in to anything. The code in
// the address is the only key (lib/tracking.js), and it reaches one copy of
// one mail, nothing else.
//
//   GET  /email/o/:code        the 1×1 picture: an open
//   GET  /email/c/:code/:n     a link: counted, then sent on to where it goes
//   GET  /email/u/:code        "Unsubscribe?" with a button — a GET never
//                              unsubscribes, because mail scanners fetch it
//   POST /email/u/:code        unsubscribes: the button, or the mail app's
//                              one-click (List-Unsubscribe-Post)
//
// The host mounts this OUTSIDE its sign-in gate and lists the four routes as
// public in its apis catalog.

var express = require('express');
var tracking = require('./tracking');

// A transparent 1×1 GIF.
var PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function escapeHtml(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function page(title, body) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>' + escapeHtml(title) + '</title></head>' +
    '<body style="margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:#f4f4f5;color:#1f2937">' +
    '<main style="max-width:480px;margin:12vh auto;padding:32px 24px;background:#fff;border-radius:10px">' + body + '</main></body></html>';
}

function noStore(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Referrer-Policy', 'no-referrer');
}

function failed(res, err) {
  console.error('[email] tracking: ' + err.message);
  res.status(500).type('html').send(page('Something went wrong', '<p>Something went wrong. Please try again later.</p>'));
}

function buildTrackingRouter() {
  var router = express.Router();

  router.get('/email/o/:code', async function(req, res) {
    noStore(res);
    // The picture always comes back, whatever happened: a broken image in
    // someone's mail is worse than an open not counted.
    try { await tracking.record('open', req.params.code, req); } catch (err) { console.error('[email] tracking open: ' + err.message); }
    res.type('gif').send(PIXEL);
  });

  router.get('/email/c/:code/:n', async function(req, res) {
    noStore(res);
    try {
      var r = await tracking.record('click', req.params.code, req, req.params.n);
      if (!r) return res.status(404).type('html').send(page('Link not found', '<p>This link is not valid any more.</p>'));
      // AN ANSWER BUTTON goes nowhere: the click IS the answer. A copy whose
      // run was already woken (an earlier click) says so instead.
      var answer = await tracking.answerOfLink(r.link);
      if (answer !== null) {
        if (r.send.resumedAt) return res.type('html').send(page('Already answered', '<h1 style="font-size:22px;margin:0 0 8px">Already answered</h1><p>This was answered already; nothing more is needed.</p>'));
        return res.type('html').send(page('Thank you', '<h1 style="font-size:22px;margin:0 0 8px">Thank you</h1><p>Your answer: <strong>' + escapeHtml(answer) + '</strong></p>'));
      }
      res.redirect(302, r.link.url);
    } catch (err) { failed(res, err); }
  });

  router.get('/email/u/:code', async function(req, res) {
    noStore(res);
    try {
      var send = await tracking.sendByCode(req.params.code);
      if (!send) return res.status(404).type('html').send(page('Link not found', '<p>This link is not valid any more.</p>'));
      if (send.unsubscribedAt) return res.type('html').send(page('Unsubscribed', '<h1 style="font-size:22px;margin:0 0 8px">You are unsubscribed</h1><p>' + escapeHtml(send.recipient) + ' gets no more of these emails.</p>'));
      res.type('html').send(page('Unsubscribe',
        '<h1 style="font-size:22px;margin:0 0 8px">Unsubscribe?</h1>' +
        '<p>' + escapeHtml(send.recipient) + ' will get no more of these emails. Emails about your account and orders still come.</p>' +
        '<form method="post"><button type="submit" style="font:inherit;font-weight:600;padding:12px 20px;min-height:44px;border:0;border-radius:6px;background:#1f2937;color:#fff;cursor:pointer">Unsubscribe</button></form>'));
    } catch (err) { failed(res, err); }
  });

  router.post('/email/u/:code', express.urlencoded({ extended: false, limit: '1kb' }), async function(req, res) {
    noStore(res);
    try {
      var send = await tracking.unsubscribe(req.params.code, req);
      if (!send) return res.status(404).type('html').send(page('Link not found', '<p>This link is not valid any more.</p>'));
      res.type('html').send(page('Unsubscribed', '<h1 style="font-size:22px;margin:0 0 8px">You are unsubscribed</h1><p>' + escapeHtml(send.recipient) + ' gets no more of these emails.</p>'));
    } catch (err) { failed(res, err); }
  });

  return router;
}

module.exports = buildTrackingRouter;
