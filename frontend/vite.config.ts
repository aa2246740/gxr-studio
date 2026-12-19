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
const spatialWgslPath = fileURLToPath(new URL('src/shaders/spatial.wgsl', import.meta.url));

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

// spatial.wgsl 不参与 pair_color 文本派生；构建期去掉行注释和多余换行，避免产物 web/assets/gpu/engine.js 触发 800 行上限。
function spatialShaderPlugin(): Plugin {
  return {
    name: 'gxr-spatial-wgsl-compact',
    enforce: 'pre',
    load(id) {
      if (!id.endsWith('/shaders/spatial.wgsl?raw') && !id.endsWith('\\shaders\\spatial.wgsl?raw')) return null;
      this.addWatchFile(spatialWgslPath);
      const src = readFileSync(spatialWgslPath, 'utf8');
      const compact = src
        .split('\n')
        .map((line) => line.replace(/\/\/.*$/, '').trim())
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ');
      return `export default ${JSON.stringify(compact)};`;
    },
  };
}

export default defineConfig({
  plugins: [pairShaderPlugin(), spatialShaderPlugin()],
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
