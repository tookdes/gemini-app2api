import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { root, assertContainedRegularFile } from './release-files.mjs';
import { buildOpenCodePackage } from './build-opencode-package.mjs';
import { assertSafePackageOutDir } from './lib/package-builder.mjs';

export function buildMagpiePackage({ baseRoot = root, outDir = path.join(baseRoot, '.magpie-package-build', 'package'), sourceRevision = process.env.MAGPIE_SOURCE_REVISION } = {}) {
  if (sourceRevision !== undefined && !/^[a-f0-9]{40}$/.test(sourceRevision)) throw new Error('INVALID_MAGPIE_SOURCE_REVISION');
  const out = assertSafePackageOutDir(outDir, baseRoot);
  for (const f of ['extensions/magpie/index.js', 'extensions/magpie/gateway.js', 'extensions/magpie/README.md']) assertContainedRegularFile(baseRoot, f, 'Unsafe Magpie source');
  // Existing closure check proves that the direct plugin imports only its
  // reviewed runtime. The connector adds two local, zero-dependency modules.
  const result = buildOpenCodePackage({ baseRoot, outDir: out });
  for (const f of ['index.js', 'gateway.js']) {
    const target = path.join(out, 'extensions/magpie', f);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(baseRoot, 'extensions/magpie', f), target, fs.constants.COPYFILE_EXCL);
  }
  fs.copyFileSync(path.join(baseRoot, 'extensions/magpie/README.md'), path.join(out, 'README.md'));
  const manifestFile = path.join(out, 'package.json');
  const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const source = JSON.parse(fs.readFileSync(path.join(baseRoot, 'package.json'), 'utf8'));
  m.name = 'magpie-gemini-app2api-tookdes';
  m.version = `${source.version}-magpie.1`;
  if (sourceRevision) m.tookdesSourceRevision = sourceRevision;
  m.description = 'tookdes fork: direct Gemini App OAuth with quota cards, plus scoped full gateway connector for Magpie';
  m.main = './extensions/magpie/index.js';
  m.exports = { '.': m.main, './server': m.main };
  m.homepage = 'https://github.com/tookdes/gemini-app2api/tree/magpie';
  m.repository = { type: 'git', url: 'git+https://github.com/tookdes/gemini-app2api.git' };
  m.bugs = { url: 'https://github.com/tookdes/gemini-app2api/issues' };
  m.magpie = { name: 'Gemini App2API (tookdes fork)', icon: 'https://raw.githubusercontent.com/tookdes/gemini-app2api/main/extensions/antigravity/assets/logo.png', maxConcurrency: 2, summary: { en: 'Native Gemini App OAuth + full fork gateway connector with quota cards.', zh: '原生 Gemini App OAuth + 完整自有网关接入，支持额度卡。' } };
  m.files = [...new Set([...m.files, 'extensions/magpie/index.js', 'extensions/magpie/gateway.js'])].sort();
  if (m.pi || m.keywords?.includes('pi-package') || Object.keys(m.dependencies ?? {}).length) throw new Error('INVALID_MAGPIE_MANIFEST');
  fs.writeFileSync(manifestFile, JSON.stringify(m, null, 2) + '\n');
  fs.unlinkSync(path.join(out, '.opencode-package-build-marker'));
  return { ...result, name: m.name, version: m.version, files: m.files.length + 1, runtimeFiles: result.runtimeFiles + 2, runtimeBytes: result.runtimeBytes + ['index.js', 'gateway.js'].reduce((n, f) => n + fs.statSync(path.join(out, 'extensions/magpie', f)).size, 0) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== '--out')) throw new Error('Usage: node scripts/build-magpie-package.mjs [--out <directory>]');
  console.log(JSON.stringify(buildMagpiePackage(args.length ? { outDir: args[1] } : {})));
}
