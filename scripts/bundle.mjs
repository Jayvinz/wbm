#!/usr/bin/env node
/**
 * 打包：把源码树复制成一份可直接运行的技能目录。
 *
 * ## 为什么不是「打成单文件」
 *
 * 早先设计过单文件产物（esbuild 或手写打包器），理由是「Gate 与 CLI 必须
 * 版本严格一致」。但这个理由不成立，而且代价很大：
 *
 * 1. **手写打包器会引入新的 bug 面**。ESM 的 import 提升、循环依赖、
 *    具名导出的解构重写——每一项都是「看着对、跑起来错」的地方，
 *    而出错时产物已经不可读了。
 * 2. **esbuild 要装依赖**，与「零依赖分发」直接冲突；把二进制放进仓库
 *    又要分平台，几十 MB。
 * 3. **版本一致有更简单的保证方式**：CLI、Gate、钩子本来就是同一份
 *    `src/` 的三个入口。只要它们**在同一个目录里**，就不存在版本漂移。
 *    物理位置一致比文件数量更本质。
 *
 * 所以这里做的是：复制 `src/ bin/ scripts/` 到一个干净的目录，
 * 丢掉 tests 与 docs。产物是「一个目录 + 三个入口」，不是单文件。
 *
 * ## 为什么源码原样分发（不编译）
 *
 * Node 22 的 `--experimental-strip-types` 能直接跑 `.ts`，只剥类型不转译。
 * 依赖它意味着零构建步骤、零构建产物差异、出问题能直接读源码。
 *
 * 代价是有三条限制（踩过）：
 *   · 不支持参数属性（`constructor(private x: T)`）
 *   · 不支持 `interface` 与其他类型的联合声明
 *   · 不作用于 `.mjs`
 * 我们的代码本来就不需要这些，所以这三条不构成障碍。
 */
import { cp, mkdir, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 只带这几样。tests / docs / node_modules 一律不进产物。 */
const INCLUDE = ['src', 'bin', 'scripts', 'SKILL.md', 'package.json', 'tsconfig.json'];

export async function build(opts = {}) {
  const outDir = opts.outDir ?? join(ROOT, 'dist', 'wbm');

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const copied = [];
  for (const item of INCLUDE) {
    const from = join(ROOT, item);
    const to = join(outDir, item);
    try {
      const st = await stat(from);
      if (st.isDirectory()) {
        // filter 掉不该带的东西：测试、临时文件、编辑器残留
        await cp(from, to, {
          recursive: true,
          filter: (src) => {
            const base = src.replace(/\\/g, '/');
            return !/\.(test|spec)\.ts$/.test(base) && !base.includes('/.tmp');
          },
        });
      } else {
        await cp(from, to);
      }
      copied.push(item);
    } catch {
      // SKILL.md 等还没写就跳过，不因为缺一个可选文件就失败
    }
  }

  // package.json 里的 bin 指向 .ts，产物要保持一致才跑得起来
  const pkgPath = join(outDir, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkg.scripts = { start: 'node --experimental-strip-types bin/wbm.ts' };
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  const files = await count(outDir);
  return { dir: outDir, copied, files };
}

async function count(dir) {
  let n = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) n += await count(join(dir, e.name));
    else n += 1;
  }
  return n;
}
