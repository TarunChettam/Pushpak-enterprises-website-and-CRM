// Entry for the Supabase Edge Function bundle (built by scripts/build-edge.mjs
// into supabase/functions/_shared/crm-runtime.js). The Firebase package names
// that index.js requires are aliased to pg/shims/*, which return the
// stand-ins placed on globalThis just before index.js is evaluated.
'use strict';
const { createRuntime, HttpsError, HTTP_STATUS } = require('./runtime');

function createCrmRuntime({ pool, adminAuth, storage }) {
  return createRuntime({
    pool, adminAuth, storage,
    loadIndex: (modules) => {
      globalThis.__crmFirebaseModules = modules;
      return require('../index.js');
    }
  });
}

module.exports = { createCrmRuntime, HttpsError, HTTP_STATUS };
