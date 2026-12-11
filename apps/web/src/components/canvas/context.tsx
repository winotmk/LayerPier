import { createContext, useContext, type ReactNode } from 'react';

export interface WorkbenchActions {
  renameNode: (id: string, name: string) => void;
  runNode: (id: string) => void;
  openHistory: (id: string) => void;
  deleteNode: (id: string) => void;
  deleteNodes: (ids: string[]) => void;
  duplicateNode: (id: string) => void;
  duplicateNodes: (ids: string[]) => void;
  openJobs: (id: string) => void;
  uploadAsset: (id: string) => void;
  submittingNodes: ReadonlySet<string>;
  canEdit: boolean;
}

const WorkbenchContext = createContext<WorkbenchActions>({
  renameNode: () => undefined,
  runNode: () => undefined,
  openHistory: () => undefined,
  deleteNode: () => undefined,
  deleteNodes: () => undefined,
  duplicateNode: () => undefined,
  duplicateNodes: () => undefined,
  openJobs: () => undefined,
  uploadAsset: () => undefined,
  submittingNodes: new Set(),
  canEdit: false
});

export function WorkbenchProvider({ actions, children }: { actions: WorkbenchActions; children: ReactNode }) {
  return <WorkbenchContext.Provider value={actions}>{children}</WorkbenchContext.Provider>;
}

export function useWorkbench() {
  return useContext(WorkbenchContext);
}
