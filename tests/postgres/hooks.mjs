// Node module hook: when the shared case tables in tests/emulator import
// './runner.mjs', give them the Postgres runner instead of the Firebase one.
// The same 355 cases then check the ported rules in supabase/migrations.
export async function resolve(specifier, context, next) {
  if (specifier === './runner.mjs' && context.parentURL && context.parentURL.includes('/tests/emulator/')) {
    return next(new URL('./runner.mjs', import.meta.url).href, context);
  }
  // workflows.test.mjs: the Postgres environment (database + functions runtime)
  if (specifier === './env.mjs' && context.parentURL && context.parentURL.endsWith('/tests/emulator/workflows.test.mjs')) {
    return next(new URL('./emulator-env.mjs', import.meta.url).href, context);
  }
  return next(specifier, context);
}
