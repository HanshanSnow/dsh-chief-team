import { boardStyles } from './board-styles.mjs';
import { build } from 'esbuild';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const base = {
  absWorkingDir: root,
  bundle: true,
  legalComments: 'none',
  charset: 'utf8',
  metafile: true,
};
const { name } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
const host = await build({
  ...base,
  entryPoints: ['src/host/index.mjs'],
  outfile: 'lib/index.js',
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
});
const worker = await build({
  ...base,
  entryPoints: ['src/host/gemini-worker.mjs'],
  outfile: 'lib/gemini-worker.js',
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
});
const ui = await build({
  ...base,
  entryPoints: ['src/client/index.jsx'],
  outfile: 'lib/client.js',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  loader: { '.css': 'text' },
  external: ['react'],
  define: { CT_BOARD_STYLE: JSON.stringify(boardStyles()) },
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:(require)=>{const module={exports:{}};const exports=module.exports;`,
  },
  footer: { js: 'return module.exports;}});' },
});
for (const meta of [host.metafile, ui.metafile, worker.metafile])
  for (const src of Object.keys(meta.inputs))
    if (
      !src.startsWith('src/') &&
      !['board-v1/src/icons.jsx', 'board-v1/src/workflow.mjs'].includes(src)
    )
      throw Error('Unexpected bundled package: ' + src);
console.log('Built host + web plugin, shared modules remain external.');
