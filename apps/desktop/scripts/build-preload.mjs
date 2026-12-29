import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopDir = path.resolve(__dirname, '..');

await esbuild.build({
  entryPoints: [path.join(desktopDir, 'src', 'preload', 'index.ts')],
  outfile: path.join(desktopDir, 'dist', 'preload', 'index.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['electron'],
  sourcemap: true,
});

console.log('[desktop] Built preload script -> dist/preload/index.cjs');
