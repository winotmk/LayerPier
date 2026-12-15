import * as Tabs from '@radix-ui/react-tabs';
import { Activity, ArrowLeft, LogIn, Boxes, Plug, ScrollText, Server, Users } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { FeishuTab } from './admin/FeishuTab';
import { ChannelsTab } from './admin/ChannelsTab';
import { ModelsTab } from './admin/ModelsTab';
import { UsersTab } from './admin/UsersTab';
import { JobsTab } from './admin/JobsTab';
import { AuditTab, HealthTab } from './admin/AuditHealthTab';

const TABS = [
  { key: 'channels', label: '渠道', icon: Plug },
  { key: 'models', label: '模型', icon: Boxes },
  { key: 'users', label: '成员', icon: Users },
  { key: 'feishu', label: '飞书登录', icon: LogIn },
  { key: 'jobs', label: '任务与用量', icon: Activity },
  { key: 'audit', label: '审计', icon: ScrollText },
  { key: 'health', label: '系统', icon: Server }
] as const;

export function AdminPage() {
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(item => item.key === params.get('tab'))?.key ?? 'channels';

  return (
    <div className="flex h-full flex-col bg-canvas">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-panel px-4">
        <Link to="/projects" className="flex items-center gap-1 text-xs text-muted hover:text-ink"><ArrowLeft size={14} /> 工作台</Link>
        <span className="border-l border-line-2 pl-3 text-sm font-semibold">管理后台</span>
      </header>
      <Tabs.Root value={tab} onValueChange={value => setParams({ tab: value })} className="flex min-h-0 flex-1 flex-col">
        <Tabs.List className="flex shrink-0 gap-1 overflow-x-auto whitespace-nowrap border-b border-line bg-panel px-3 py-1.5">
          {TABS.map((item) => {
            const Icon = item.icon;
            return (
              <Tabs.Trigger
                key={item.key}
                value={item.key}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-muted data-[state=active]:bg-panel-3 data-[state=active]:text-ink"
              >
                <Icon size={12} /> {item.label}
              </Tabs.Trigger>
            );
          })}
        </Tabs.List>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-5">
          <Tabs.Content value="channels">
            <ChannelsTab />
          </Tabs.Content>
          <Tabs.Content value="models">
            <ModelsTab />
          </Tabs.Content>
          <Tabs.Content value="users">
            <UsersTab />
          </Tabs.Content>
          <Tabs.Content value="feishu"><FeishuTab /></Tabs.Content>
          <Tabs.Content value="jobs">
            <JobsTab />
          </Tabs.Content>
          <Tabs.Content value="audit">
            <AuditTab />
          </Tabs.Content>
          <Tabs.Content value="health">
            <HealthTab />
          </Tabs.Content>
        </div>
      </Tabs.Root>
    </div>
  );
}
