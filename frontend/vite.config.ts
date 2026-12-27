// 库模式：一个不依赖外部包的 ES 模块，写到 web/assets/gpu/engine.js。产物提交进仓库，
// 这样双击「GXR Studio.command」不需要 Node；CI 会重新构建并核对产物和源码一致（scripts/check_frontend.py）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { expandPairColorWgsl } from './src/pair_wgsl.ts';

// GXR_GPU_OUT：scripts/check_frontend.py 构建到临时目录再和提交的产物比较
const out = process.env.GXR_GPU_OUT || fileURLToPath(new URL('../web/assets/gpu', import.meta.url));
const commonWgslPath = fileURLToPath(new URL('src/shaders/common.wgsl', import.meta.url));
const pairColorWgslPath = fileURLToPath(new URL('src/shaders/pair_color.wgsl', import.meta.url));
const COMPACT_WGSL = new Map<string, string>([
  ['dual_compose.wgsl', fileURLToPath(new URL('src/shaders/dual_compose.wgsl', import.meta.url))],
  ['creative.wgsl', fileURLToPath(new URL('src/shaders/creative.wgsl', import.meta.url))],
  ['spatial.wgsl', fileURLToPath(new URL('src/shaders/spatial.wgsl', import.meta.url))],
  ['hist_reduce.wgsl', fileURLToPath(new URL('src/shaders/hist_reduce.wgsl', import.meta.url))],
  ['hist_draw.wgsl', fileURLToPath(new URL('src/shaders/hist_draw.wgsl', import.meta.url))],
  ['parade.wgsl', fileURLToPath(new URL('src/shaders/parade.wgsl', import.meta.url))],
  ['parade_draw.wgsl', fileURLToPath(new URL('src/shaders/parade_draw.wgsl', import.meta.url))],
]);

function pairShaderPlugin(): Plugin {
  return {
    name: 'gxr-pair-recipe-chain2',
    enforce: 'pre',
    load(id) {
      if (!id.endsWith('/shaders/pair_color.wgsl?raw') && !id.endsWith('\\shaders\\pair_color.wgsl?raw')) return null;
      this.addWatchFile(commonWgslPath);
      this.addWatchFile(pairColorWgslPath);
      const commonSrc = readFileSync(commonWgslPath, 'utf8');
      const pairSrc = readFileSync(pairColorWgslPath, 'utf8');
      const expanded = expandPairColorWgsl(commonSrc, pairSrc);
      return `export default ${JSON.stringify(expanded)};`;
    },
  };
}

// 不参与 pair_color 文本派生的 WGSL 在构建期去掉行注释和多余换行，避免产物 web/assets/gpu/engine.js 触发 800 行上限。
function compactWgslPlugin(): Plugin {
  return {
    name: 'gxr-wgsl-compact',
    enforce: 'pre',
    load(id) {
      const normalized = id.replace(/\\/g, '/');
      for (const [name, fullPath] of COMPACT_WGSL) {
        if (!normalized.endsWith(`/shaders/${name}?raw`)) continue;
        this.addWatchFile(fullPath);
        const src = readFileSync(fullPath, 'utf8');
        const compact = src
          .split('\n')
          .map((line) => line.replace(/\/\/.*$/, '').trim())
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ');
        return `export default ${JSON.stringify(compact)};`;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [pairShaderPlugin(), compactWgslPlugin()],
  build: {
    outDir: out,
    emptyOutDir: true,
    target: 'es2022',
    minify: true,
    sourcemap: false,
    reportCompressedSize: false,
    // 库模式的 ES 产物默认保留换行和缩进（只改名字）；去掉空白，产物才不会随功能变长、撞上 800 行的文件上限（scripts/large_files.py）
    rolldownOptions: { output: { minify: { compress: true, mangle: true, codegen: { removeWhitespace: true } } } },
    lib: {
      entry: fileURLToPath(new URL('src/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: () => 'engine.js',
    },
  },
});
