#!/usr/bin/env node
/**
 * 打包入口。
 *
 * 产物是「一个目录 + 三个入口（wbm / wbm-gate / wbm-hook）」，
 * 不是单文件。理由见 bundle.mjs 顶部的注释——核心是：
 * 三个入口同处一个目录，版本天然一致，不需要靠"打成一个文件"来保证。
 */
import { build } from './bundle.mjs';

const out = await build();
console.log(`打包完成：${out.dir}`);
console.log(`  带入：${out.copied.join(', ')}`);
console.log(`  文件数：${out.files}`);
console.log('');
console.log('部署：把整个目录拷进宿主技能目录，例如 ~/.workbuddy/skills/wbm/');
