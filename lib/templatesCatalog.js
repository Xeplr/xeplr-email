// What the template routes serve, by group — for the app that mounts them.
//
// The app mounts `templatesRouter({ requireApi, owner })` and this list
// together (@xeplr/base-apis 3.3:
// `routes: { '/api/email': { router: email.templatesRouter(cfg), catalog: email.templatesCatalog } }`),
// and base-apis registers each route with the app's auth, with the app's
// prefix in front. Each route sits in the group of the name it checks with
// requireApi (API below) and carries that name as `label`; the rows and their
// role mappings are in migrations-auth/email_0001_templates_access.sql.
//
// Every route lib/templatesRouter.js serves is here, and nothing else:
// test/templatesCatalog.test.js lists the real router and fails when they differ.
//
//   emails:view   the list, one template, its tracked totals
//   emails:edit   save, remove, preview — what the install sends to people

var API = {
  list: 'List email templates',
  save: 'Save an email template',
  remove: 'Remove an email template',
  preview: 'Preview an email template'
};

var catalog = {
  source: '@xeplr/email',
  groups: ['emails:view', 'emails:edit'],
  routes: [
    { method: 'GET',  path: '/email-templates',               group: 'emails:view', label: API.list },
    { method: 'GET',  path: '/email-templates/:name',         group: 'emails:view', label: API.list },
    { method: 'GET',  path: '/email-templates/:name/sends',   group: 'emails:view', label: API.list },
    { method: 'POST', path: '/email-templates/save',          group: 'emails:edit', label: API.save },
    { method: 'POST', path: '/email-templates/delete',        group: 'emails:edit', label: API.remove },
    { method: 'POST', path: '/email-templates/:name/preview', group: 'emails:edit', label: API.preview }
  ],
  menus: [
    { name: 'Email templates', group: 'emails:view' }
  ]
};

module.exports = { API: API, catalog: catalog };
