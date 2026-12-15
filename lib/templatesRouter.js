// HTTP surface for the template store, mountable into any host that already
// has auth — it takes the gate rather than assuming one, the same shape
// @xeplr/jobs' router uses.
//
// Deliberately NOT ungated by default: a template body is the text this
// install sends to customers, so anyone who can PATCH one can change what
// every product here says. `config.auth` omitted leaves it open, which is
// fine for local development and wrong for anything reachable.

var express = require('express');
var templates = require('./templates');
var API = require('./templatesCatalog').API;

function noop(req, res, next) { next(); }

// Whose templates a request reads and writes: `config.owner(req)` →
// { mtId1, mtId2 } (the host's tenancy), omitted = the product's own ('*').
function noOwner() { return {}; }

function buildTemplatesRouter(config) {
  config = config || {};
  var gate = config.auth || noop;
  var ownerOf = config.owner || noOwner;
  // PER-ROUTE PERMISSIONS: `requireApi` (@xeplr/base-apis) checks each route
  // against its name in templatesCatalog.API — the rows an app's auth loads
  // from this package's migrations-auth. Omitted, only `auth` decides.
  var need = config.requireApi ? function(name) { return config.requireApi(name); } : function() { return noop; };
  var router = express.Router();

  // The list a caller's UI turns into a dropdown. Each row carries its
  // variables so the form for "which values does this need" can be rendered
  // without a second round trip.
  router.get('/email-templates', gate, need(API.list), async function(req, res) {
    try {
      var who = ownerOf(req) || {};
      var rows = await templates.list(who.mtId1, who.mtId2);
      res.json({
        dataArray: rows.map(function(t) {
          return {
            id: t.id, name: t.name, description: t.description,
            subject: t.subject, html: t.html, text: t.text,
            designed: Boolean(t.document),
            variables: templates.describeVariables(t)
          };
        })
      });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });

  router.get('/email-templates/:name', gate, need(API.list), async function(req, res) {
    try {
      var who = ownerOf(req) || {};
      var t = await templates.get(req.params.name, who.mtId1, who.mtId2);
      if (!t) return res.status(404).json({ message: 'No template named "' + req.params.name + '".' });
      res.json({ dataArray: [Object.assign({}, t, { variables: templates.describeVariables(t) })] });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });

  router.post('/email-templates/save', gate, need(API.save), async function(req, res) {
    var body = req.body || {};
    // A designed email carries its subject in its document.
    if (!body.name || (!body.subject && !body.document)) {
      return res.status(400).json({ message: 'name and subject (or a designed document) are required' });
    }
    try {
      var who = ownerOf(req) || {};
      var mine = { mtId1: who.mtId1, mtId2: who.mtId2 };
      var entry = Object.assign({}, body, mine);
      var copied = false;
      // AN ID SAYS WHICH ROW, NEVER WHOSE. The designer opens a company's own
      // template, else the product's (get() falls back), and saves with the id
      // it opened. Patching that row would change the product's default for
      // every company — so a row that is not the caller's own is never
      // patched: one the caller can see (the product's, or the company's
      // when the caller is a workspace) becomes the caller's OWN COPY on its
      // first save, and anyone else's answers as if it were not there.
      if (body.id) {
        var row = await templates.byId(body.id);
        var whose = row && row.isActive ? templates.relation(row, mine) : 'none';
        if (whose === 'none' || whose === 'other') return res.status(404).json({ message: 'No such template.', code: 'EMAIL_TEMPLATE_NOT_FOUND' });
        if (whose === 'broader') { delete entry.id; copied = true; }
      }
      var saved = await templates.save(entry, req.user && req.user.id);
      // warnings: what mail clients will draw differently in hand-written HTML (advice).
      res.json({ updatedIds: [saved.id], warnings: saved.warnings, copied: copied });
    } catch (err) {
      res.status(400).json({ message: err.message, code: err.code, errors: err.errors });
    }
  });

  // Only the caller's own rows. Removing a company's copy brings the
  // product's default back for it; the product's default itself is removed
  // only by whoever owns it (a host with no owner, or one that answers
  // { } for its platform admin).
  router.post('/email-templates/delete', gate, need(API.remove), async function(req, res) {
    var ids = (req.body || {}).ids || [];
    try {
      var who = ownerOf(req) || {};
      var mine = { mtId1: who.mtId1, mtId2: who.mtId2 };
      for (var i = 0; i < ids.length; i++) {
        var row = await templates.byId(ids[i]);
        var whose = row && row.isActive ? templates.relation(row, mine) : 'none';
        if (whose === 'broader') return res.status(403).json({ message: 'This is the default everyone starts from; only your own copy can be removed.', code: 'EMAIL_TEMPLATE_NOT_YOURS' });
        if (whose !== 'own') return res.status(404).json({ message: 'No such template.', code: 'EMAIL_TEMPLATE_NOT_FOUND' });
      }
      for (var j = 0; j < ids.length; j++) await templates.remove(ids[j], req.user && req.user.id);
      res.json({ updatedIds: ids });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });

  // PREVIEW — render with sample values and return the result WITHOUT sending.
  // The whole point of a template is that it goes to customers, so being able
  // to see the rendered subject and body before that happens is not a luxury.
  // strict:false so a half-filled preview still shows you something.
  router.post('/email-templates/:name/preview', gate, need(API.preview), async function(req, res) {
    try {
      var who = ownerOf(req) || {};
      var out = await templates.render(req.params.name, (req.body || {}).variables || {}, { strict: false, mtId1: who.mtId1, mtId2: who.mtId2 });
      res.json({ dataArray: [out] });
    } catch (err) {
      res.status(400).json({ message: err.message, code: err.code });
    }
  });

  // WHAT HAPPENED to a template's tracked sends, for this company: people,
  // not events — { sent, opened, clicked, unsubscribed }. Automatic opens and
  // clicks (scanners, Apple Mail) are not in them.
  router.get('/email-templates/:name/sends', gate, need(API.list), async function(req, res) {
    try {
      var who = ownerOf(req) || {};
      var row = await require('./tracking').totals(req.params.name, who.mtId1);
      res.json({ dataArray: [row] });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  });

  return router;
}

module.exports = buildTemplatesRouter;
