/**
 * CLI 调用上下文。
 *
 * 抽出来是为了让「home 从哪来」只有一个答案。
 * 之前各处直接读 process.env，顺序一乱就读到别人的目录，
 * 测试里表现为「明明写了却在另一个地方找不到」。
 */
import { homeDir } from '../core/paths.ts';
import type { Parsed } from './args.ts';
import { str } from './args.ts';

export class Straw {
  readonly home: string;

  constructor(p?: Parsed) {
    // 优先级：--home 显式指定 > WBM_HOME 环境变量 > ~/.wbm
    const explicit = p ? str(p, 'home') : undefined;
    this.home = explicit ?? homeDir();
  }
}
