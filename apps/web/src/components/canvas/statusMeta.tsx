import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  GitBranch,
  ImageOff,
  ListOrdered,
  PlayCircle
} from 'lucide-react';
import type { NodeStatus } from '@aiw/contracts';

export interface StatusMeta {
  label: string;
  icon: typeof CheckCircle2;
  tone: 'ok' | 'warn' | 'danger' | 'accent';
  hint: string;
}

/** 失效状态展示：主提示按“链未完成 > 直接更新 > 参数已改 > 正常”排序，保留全部原因。 */
export function statusMeta(status: NodeStatus | undefined): StatusMeta {
  if (!status) {
    return { label: '未计算', icon: ListOrdered, tone: 'accent', hint: '状态尚未计算' };
  }
  switch (status.kind) {
    case 'ok':
      return { label: '正常', icon: CheckCircle2, tone: 'ok', hint: '当前产物与输入一致' };
    case 'needsGenerate':
      return { label: '待生成', icon: PlayCircle, tone: 'accent', hint: '尚未生成产物' };
    case 'missingInput':
      return { label: '缺少输入', icon: ImageOff, tone: 'warn', hint: '参考图尚未就绪' };
    case 'invalidConfig':
      return { label: '配置无效', icon: AlertTriangle, tone: 'danger', hint: '模型或参数不满足要求' };
    case 'upstreamUpdated':
      return { label: '上游已更新', icon: ArrowUpCircle, tone: 'warn', hint: '直接来源产生了新版本' };
    case 'upstreamChainIncomplete':
      return { label: '上游链未完成', icon: GitBranch, tone: 'warn', hint: '依赖的上游尚未按最新输入生成' };
    case 'paramsChanged':
      return { label: '参数已改', icon: ListOrdered, tone: 'warn', hint: '参数草稿与当前产物不一致' };
    default:
      return { label: '未计算', icon: ListOrdered, tone: 'accent', hint: '状态尚未计算' };
  }
}

export const TONE_TEXT: Record<StatusMeta['tone'], string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  danger: 'text-danger',
  accent: 'text-accent'
};

export const TONE_BORDER: Record<StatusMeta['tone'], string> = {
  ok: 'border-ok/50',
  warn: 'border-warn/50',
  danger: 'border-danger/50',
  accent: 'border-accent/50'
};
