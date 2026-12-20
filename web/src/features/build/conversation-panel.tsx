import { useCallback, type ReactNode } from 'react'
import { cn } from '../../ui/cn'
import { RevealOnStay } from '../../ui/use-unsaved-changes-guard'

export function ConversationPanel({ tab, setTab, children }: {
  tab: 'conversation' | 'artifact'
  setTab: (tab: 'conversation' | 'artifact') => void
  children: ReactNode
}) {
  const reveal = useCallback(() => setTab('conversation'), [setTab])
  return (
    <div id="build-conversation" role="tabpanel" aria-labelledby="build-tab-conversation" className={cn('min-h-0 min-w-0 flex-1 flex-col md:flex md:border-r md:border-line', tab === 'conversation' ? 'flex' : 'hidden')}>
      <RevealOnStay.Provider value={reveal}>{children}</RevealOnStay.Provider>
    </div>
  )
}
