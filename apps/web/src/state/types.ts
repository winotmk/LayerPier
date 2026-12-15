import type { CommandResult, CommandType, NodeEdit } from '@aiw/contracts';

/** 保存状态：正在保存、已保存、离线只读、冲突待处理、保存失败。 */
export type SaveState = 'idle' | 'saving' | 'saved' | 'offline' | 'conflict' | 'error';

/** 仅保存本地改过的字段，远端其他字段可以随时更新。 */
export type DraftState = Omit<NodeEdit, 'nodeId'>;

export interface UndoEntry {
  opId: string;
  label: string;
  forward?: { type: CommandType; payload: Record<string, unknown> };
  inverse: {
    type: CommandType;
    payload: Record<string, unknown>;
    expectedRevs?: Record<string, number>;
  };
  /** 提交成功后记录的对象修订号，撤销时用于检测他人改动。 */
  revAfter?: Record<string, number>;
  at: number;
}

/** 已入队、尚未被服务端确认的命令。 */
export interface PendingCommand {
  opId: string;
  type: CommandType;
  payload: Record<string, unknown>;
  baseSeq: number;
  expectedRevs?: Record<string, number>;
  label: string;
  createdAt: number;
  inFlight: boolean;
  undo?: UndoEntry;
  /** asset.attach 乐观预览用的本地版本记录。 */
  localVersion?: import('@aiw/contracts').VersionDTO;
  /** 草稿版本号：确认成功时只有草稿未被再次修改才清除。 */
  draftToken?: number;
  promise?: Promise<CommandResult>;
  resolve?: (result: CommandResult) => void;
  reject?: (error: unknown) => void;
}

export interface ConflictState {
  opId: string;
  type: CommandType;
  payload: Record<string, unknown>;
  message: string;
  currentRev?: Record<string, number>;
  fieldErrors?: Array<{ field: string; message: string }>;
  nodeId?: string;
}
