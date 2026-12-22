import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function injectSwManifest() {
  return {
    name: 'hesavi-inject-sw-manifest',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve(import.meta.dirname, 'dist');
      const swPath = path.join(distDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const exts = new Set(['.html', '.js', '.css', '.json', '.png']);
      const files = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else {
            const rel = path.relative(distDir, full).split(path.sep).join('/');
            if (rel === 'sw.js') continue;
            if (exts.has(path.extname(rel))) {
              files.push('./' + rel);
            }
          }
        }
      };
      walk(distDir);
      files.sort();

      const hash = crypto.createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 8);
      const cacheVersion = `hesavi-arcane-compendium-v25-${hash}`;
      const manifestList = ['./', ...files];

      let sw = fs.readFileSync(swPath, 'utf8');
      sw = sw.replace('__CACHE_VERSION__', cacheVersion);
      sw = sw.replace('/*__PRECACHE_MANIFEST__*/ []', JSON.stringify(manifestList, null, 2));
      fs.writeFileSync(swPath, sw, 'utf8');
    }
  };
}

export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: true
  },
  plugins: [injectSwManifest()]
});
