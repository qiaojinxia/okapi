import type { ReactNode } from 'react'
import { Card } from '@/components/ui/card'

export function WorkspaceCard({ tabs, children }: { tabs: ReactNode; children: ReactNode }) {
  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between bg-muted/15">
        <div className="relative z-10 -mb-px flex min-w-0 items-center px-4 pt-1 sm:px-5">{tabs}</div>
        {children}
      </div>
    </Card>
  )
}

export function WorkspaceContent({ summary, children }: { summary?: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5 text-xs text-muted-foreground tabular-nums empty:hidden sm:px-5">
        {summary}
      </div>
      <div className="w-full min-w-0 border-t border-border/75 bg-card motion-safe:animate-panel-enter">{children}</div>
    </>
  )
}
