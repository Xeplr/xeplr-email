// A DESIGNED email — the xeplr-email document the email designer makes — is
// drawn by @xeplr/ui-factory's model: emailHtml makes the HTML, fillEmail puts
// one recipient's values in. The same code the designer previews with, so what
// was designed and what is sent cannot drift apart.
//
// That package is ESM. Loaded with import() once and cached, as @xeplr/factory
// does, so this CommonJS package runs on any Node that has it.

var cached = null;

function load() {
  if (!cached) cached = import('@xeplr/ui-factory/model');
  return cached;
}

/** Whether a value is an email document (and not hand-written HTML). */
function isDocument(doc) {
  return Boolean(doc && typeof doc === 'object' && doc.kind === 'xeplr-email');
}

module.exports = { load: load, isDocument: isDocument };
