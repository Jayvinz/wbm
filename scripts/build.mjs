#!/usr/bin/env node
/**
 * 单文件打包。
 *
 * 为什么打成一个文件：Gate 与 CLI 必须版本严格一致，否则协议漂移。
 * 打包成同一个产物天然保证——不存在"CLI 是新版、Gate 是旧版"的组合。
 *
 * 不用 esbuild 的外部依赖：直接调它的 JS API 会要求装依赖，
 * 这里用最小可用的方案——把 src 树内联进一个 ESM 文件。
 * 见 scripts/bundle.mjs 的实现说明。
 */
import { build } from './bundle.mjs';

const out = await build();
console.log(`打包完成：${out.file} (${(out.bytes / 1024).toFixed(1)} KB)`);
