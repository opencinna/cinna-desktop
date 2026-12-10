import { LocalDevelopmentPage } from '../localdev/LocalDevelopmentPage'
import { useLiveRunWatch } from '../../hooks/useLiveRunWatch'
import { useReadChatResult } from '../../hooks/useReadChatResult'
import { useReadJobResult } from '../../hooks/useReadJobResult'
import { useChatStore } from '../../stores/chat.store'
import { useUIStore } from '../../stores/ui.store'
import { ChatWorkspace } from './ChatWorkspace'
import { ChatTransition } from './ChatTransition'
import { SettingsPage } from '../settings/SettingsPage'
import { JobDetail } from '../jobs/JobDetail'
import { JobEditPage } from '../jobs/JobEditPage'
import { NewJobPage } from '../jobs/NewJobPage'
import { CinnaTaskRunView } from '../jobs/CinnaTaskRunView'
import { NoteDetail } from '../notes/NoteDetail'
import { InboxView } from '../inbox/InboxView'
import { TasksView } from '../tasks/TasksView'
import { TaskView } from '../tasks/TaskView'
import { ExternalAgentPage } from '../agents/ExternalAgentPage'
import { LocalAgentPage } from '../agents/local/LocalAgentPage'
import { DashboardView } from '../dashboards/DashboardView'

export function MainArea(): React.JSX.Element {
  const activeView = useUIStore((s) => s.activeView)
  const activeChatId = useChatStore((s) => s.activeChatId)
  const activeJobId = useUIStore((s) => s.activeJobId)
  const extraUIAnimation = useUIStore((s) => s.extraUIAnimation)
  useLiveRunWatch()
  useReadChatResult(activeView === 'chat' ? activeChatId : null)
  useReadJobResult(activeView === 'job-detail' ? activeJobId : null)
  switch (activeView) {
    case 'settings': return <SettingsPage />
    case 'inbox': return <InboxView />
    case 'tasks': return <TasksView />
    case 'task': return <TaskView />
    case 'job-detail': return <JobDetail />
    case 'job-edit': return <JobEditPage />
    case 'job-new': return <NewJobPage />
    case 'cinna-task-run': return <CinnaTaskRunView />
    case 'note-detail': return <NoteDetail />
    case 'external-agent': return <ExternalAgentPage />
    case 'local-development': return <LocalDevelopmentPage />
    case 'local-agent': return <LocalAgentPage />
    case 'dashboard': return <DashboardView />
    default: return (
      <ChatTransition chatId={activeChatId} enabled={extraUIAnimation}>
        <ChatWorkspace />
      </ChatTransition>
    )
  }
}
