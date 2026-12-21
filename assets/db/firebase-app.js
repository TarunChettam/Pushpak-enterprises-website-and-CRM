// Stand-in for firebase-app.js: the pages keep calling initializeApp(config);
// the config is ignored because the backend comes from config.js.
const apps = [];
export function initializeApp(options = {}, name = '[DEFAULT]') {
  let app = apps.find((a) => a.name === name);
  if (!app) { app = { name, options, automaticDataCollectionEnabled: false }; apps.push(app); }
  return app;
}
export function getApp(name = '[DEFAULT]') {
  const app = apps.find((a) => a.name === name);
  if (!app) throw Object.assign(new Error(`No app '${name}' has been created`), { code: 'app/no-app' });
  return app;
}
export const getApps = () => apps.slice();
export async function deleteApp(app) { const i = apps.indexOf(app); if (i >= 0) apps.splice(i, 1); }
