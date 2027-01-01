// Bundles the API into .vercel/output (Vercel Build Output API) for the test server in Mumbai.
//   node scripts/build-test-server.ts && vercel deploy --prebuilt --prod
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const out = '.vercel/output';
const fn = `${out}/functions/index.func`;
rmSync(out, { recursive: true, force: true }); // .vercel/project.json stays
mkdirSync(fn, { recursive: true });
await build({
  entryPoints: ['src/vercel.ts'], outfile: `${fn}/index.mjs`, bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'warning',
  external: ['pg-native', 'pg-cloudflare'],
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
const json = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
json(`${fn}/package.json`, { type: 'module' });
json(`${fn}/.vc-config.json`, {
  runtime: 'nodejs24.x', handler: 'index.mjs', launcherType: 'Nodejs', shouldAddHelpers: false, supportsResponseStreaming: true, maxDuration: 30, regions: ['bom1'],
  // A test server is not production. The server refuses to start if DEMO_SERVER and NODE_ENV=production meet.
  environment: { NODE_ENV: 'test', TRUST_PROXY: '1' },
});
json(`${out}/config.json`, { version: 3, routes: [{ src: '/(.*)', dest: '/index?__path=$1' }] });
console.log(`built ${out}`);
