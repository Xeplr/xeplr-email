// The template routes' catalog is exactly what the router serves, each route
// checks the permission its catalog line names, and the auth migration has
// a row for every name. Listed from the REAL router's stack; no database.
var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var http = require('node:http');
var express = require('express');
var email = require('..');

function served(router) {
  var out = [];
  router.stack.forEach(function(layer) {
    if (!layer.route) return;
    Object.keys(layer.route.methods).forEach(function(m) { out.push(m.toUpperCase() + ' ' + layer.route.path); });
  });
  return out.sort();
}

test('every route the templates router serves is in the catalog, and nothing else', function() {
  var inCatalog = email.templatesCatalog.routes.map(function(r) { return r.method + ' ' + r.path; }).sort();
  assert.deepEqual(inCatalog, served(email.templatesRouter({})));
});

test('every route names a declared group and a permission name; the auth migration has each row and the menu', function() {
  var groups = new Set(email.templatesCatalog.groups);
  var names = new Set(Object.values(email.templatesApi));
  email.templatesCatalog.routes.forEach(function(r) {
    assert.ok(groups.has(r.group), r.path + ': group ' + r.group);
    assert.ok(names.has(r.label), r.path + ': label ' + r.label);
  });
  var sql = fs.readFileSync(path.join(email.authMigrationsDir, 'email_0001_templates_access.sql'), 'utf8');
  names.forEach(function(n) { assert.ok(sql.indexOf("('" + n + "', 'emails:") !== -1, 'apis row for ' + n); });
  email.templatesCatalog.menus.forEach(function(m) { assert.ok(sql.indexOf("'" + m.name + "'") !== -1, 'menu ' + m.name); });
  assert.ok(fs.readdirSync(email.authMigrationsDir).every(function(f) { return f.indexOf('email_') === 0; }), 'every auth migration is named for this package');
});

test('requireApi: each route asks for its own name before anything is read', async function() {
  var asked = [];
  var app = express();
  app.use(express.json());
  app.use(email.templatesRouter({
    requireApi: function(name) {
      return function(req, res) { asked.push(req.method + ' ' + req.path + ' → ' + name); res.status(403).json({ code: 'ACCESS_DENIED' }); };
    }
  }));
  var server = await new Promise(function(r) { var s = app.listen(0, '127.0.0.1', function() { r(s); }); });
  var base = 'http://127.0.0.1:' + server.address().port;
  try {
    var calls = [
      ['GET', '/email-templates'], ['GET', '/email-templates/Invite'], ['GET', '/email-templates/Invite/sends'],
      ['POST', '/email-templates/save'], ['POST', '/email-templates/delete'], ['POST', '/email-templates/Invite/preview']
    ];
    for (var i = 0; i < calls.length; i++) {
      var res = await fetch(base + calls[i][1], { method: calls[i][0], headers: { 'content-type': 'application/json' }, body: calls[i][0] === 'POST' ? '{}' : undefined });
      assert.equal(res.status, 403, calls[i].join(' '));
    }
    assert.deepEqual(asked, [
      'GET /email-templates → List email templates',
      'GET /email-templates/Invite → List email templates',
      'GET /email-templates/Invite/sends → List email templates',
      'POST /email-templates/save → Save an email template',
      'POST /email-templates/delete → Remove an email template',
      'POST /email-templates/Invite/preview → Preview an email template'
    ]);
  } finally {
    server.close();
  }
});
