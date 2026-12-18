// Maps the Firebase CDN imports used by crm/*.js to the local stubs.
const CDN = /^https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\/(firebase-[a-z]+)\.js$/;
export async function resolve(specifier, context, next) {
  // Pages import the stand-ins in assets/db (the Postgres backend); tests of
  // page code get the stubs instead. Tests of assets/db itself import them directly.
  const local = /assets\/db\/(firebase-[a-z]+)\.js$/.exec(specifier);
  const fromPage = context.parentURL && !context.parentURL.includes('/tests/') && !context.parentURL.includes('/assets/db/');
  const m = CDN.exec(specifier) || (fromPage && local);
  if (m) return { url: new URL(`./stubs/${m[1]}.mjs`, import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
