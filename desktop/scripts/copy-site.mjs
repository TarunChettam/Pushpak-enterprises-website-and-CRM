// Copies the website and CRM pages into desktop/site, which the app serves
// to its window. Run before "npm start" and "npm run dist".
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = path.resolve(import.meta.dirname, '../site');
const SKIP = new Set(['.git', '.github', '.claude', 'node_modules', 'tests', 'functions', 'supabase', 'desktop', 'docs',
  'scripts', 'QA-tests', 'qa-results', 'playwright-report', 'test-results']);
const SKIP_FILES = /^(package(-lock)?\.json|playwright\.config\.js|firebase\.json|firestore\.(rules|indexes\.json)|storage\.rules|.*\.md)$/;

fs.rmSync(OUT, { recursive: true, force: true });
function copy(dir, rel = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
    // assets/logos also holds an old copy of the whole site: take only its images.
    const inLogos = r.startsWith(path.join('assets', 'logos') + path.sep);
    if (e.isDirectory()) copy(path.join(dir, e.name), r);
    else if (inLogos ? /\.(png|jpe?g|svg|webp|ico|gif)$/i.test(e.name) : !SKIP_FILES.test(e.name)) {
      fs.mkdirSync(path.join(OUT, rel), { recursive: true });
      fs.copyFileSync(path.join(dir, e.name), path.join(OUT, r));
    }
  }
}
copy(ROOT);
console.log('site copied to', OUT);
