import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Plus, Users } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ModalDialog } from '@/components/ui/dialog'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/ui/page'
import { Tabs } from '@/components/ui/tabs'
import { toast } from '@/components/ui/toast'
import { WorkspaceLeaveGuard } from '@/components/ui/workspace-leave-guard'
import { PendingInvitesCard } from '@/features/teams/PendingInvitesCard'
import { TeamDetailCard } from '@/features/teams/TeamDetailCard'
import { TeamListCard } from '@/features/teams/TeamListCard'
import type { TeamRow } from '@/features/teams/types'
import { pagedPath, usePagedQuery, type Paged } from '@/hooks/use-paged-query'
import { useWorkspaceEditor } from '@/hooks/use-workspace-editor'
import { ApiError, apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { qk } from '@/lib/query-keys'

const nameInput = (root: HTMLElement) => root.querySelector<HTMLInputElement>('#tname')

export function TeamsPage() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const task = useWorkspaceEditor<TeamRow>()
  const { editor, visible } = task
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [issuing, setIssuing] = useState(false)
  const { query: teams, pager, rows } = usePagedQuery({
    queryKey: page => qk.myTeamsPage(page),
    queryFn: page => apiFetch<Paged<TeamRow>>(pagedPath('/api/teams', page)),
    retry: false,
  })
  const submitting = useRef(false)
  const create = useMutation({
    mutationFn: (name: string) => apiFetch<{ team_id: number }>('/api/teams', { method: 'POST', body: { name } }),
    onSettled: () => { submitting.current = false },
    onSuccess: () => {
      toast.success(t('team:created'))
      setName('')
      setCreating(false)
      void queryClient.invalidateQueries({ queryKey: qk.myTeams })
    },
  })
  const trimmed = name.trim()
  const tooLong = new TextEncoder().encode(trimmed).length > 48
  const locked = teams.error instanceof ApiError && teams.error.status === 401
  const close = () => { if (!submitting.current) setCreating(false) }
  const open = (id: number) => {
    if (editor?.item.team_id === id) return task.setVisible(true)
    const row = rows.find(item => item.team_id === id)
    if (row) task.start(row, false)
  }
  const active = editor && (rows.find(row => row.team_id === editor.item.team_id) ?? editor.item)
  return (
    <div className="list-page">
      <PageHeader title={t('team:title')} description={visible ? undefined : t('team:hint')}
        className={visible ? 'flex-row items-center justify-between gap-2' : undefined}
        action={locked ? undefined : visible ? (
          <Button variant="outline" disabled={issuing} onClick={() => task.setVisible(false)}><ArrowLeft aria-hidden className="size-4" />{t('team:back')}</Button>
        ) : <Button onClick={() => setCreating(true)}><Plus aria-hidden className="size-4" />{t('team:create')}</Button>} />
      {task.dialog}
      <WorkspaceLeaveGuard dirty={task.dirty || (creating && !!trimmed)} />
      {locked ? <Alert tone="warning" title={t('team:title')}>{t('team:sessionRequired')}</Alert> : <>
        {active && <Tabs id="teams-tabs" variant="underline" ariaLabel={t('team:title')}
          active={visible ? 'edit' : 'list'} onChange={id => { if (!issuing) task.setVisible(id === 'edit') }}
          items={[
            { id: 'list', icon: Users, label: t('team:list'), panelId: 'teams-list' },
            { id: 'edit', label: active.name, dirty: task.dirty, panelId: 'teams-edit' },
          ]} />}
        <div id="teams-list" hidden={visible} role={active ? 'tabpanel' : undefined}
          aria-labelledby={active ? 'teams-tabs-list' : undefined} className="list-page-section">
          <PendingInvitesCard enabled={!locked && teams.isSuccess} />
          <TeamListCard teams={rows} total={teams.data?.total} pager={pager} loading={teams.isPending}
            error={teams.isError ? describeError(teams.error) : null} onRetry={() => void teams.refetch()}
            onPick={open} onCreate={() => setCreating(true)} />
        </div>
        {editor && active && <TeamDetailCard key={editor.key} team={active} active={visible}
          onClose={task.finish} onDirtyChange={task.setDirty} onIssuing={setIssuing} />}
      </>}
      <ModalDialog open={creating && !locked} onClose={close} initialFocus={nameInput}
        dataSlot="team-create-dialog" ariaLabel={t('team:create')} className="max-w-md overflow-hidden">
        <form className="flex min-h-0 flex-col" onSubmit={event => {
          event.preventDefault()
          if (submitting.current || !trimmed || tooLong) return
          submitting.current = true
          create.mutate(trimmed)
        }}>
          <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-5">
            <div className="flex items-start gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-ink"><Users aria-hidden className="size-5" /></span>
              <div className="space-y-1">
                <h2 className="text-base font-semibold">{t('team:create')}</h2>
                <p className="text-sm leading-5 text-muted-foreground">{t('team:createHint')}</p>
              </div>
            </div>
            <Field label={t('team:name')} htmlFor="tname" error={tooLong ? t('team:createTooLong') : undefined}>
              <Input id="tname" required autoComplete="off" className="max-md:h-11" value={name} readOnly={create.isPending}
                onChange={event => setName(event.target.value)} />
            </Field>
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border bg-muted/25 px-5 py-3 [&>button]:min-h-11 md:[&>button]:min-h-9">
            <Button variant="ghost" disabled={create.isPending} onClick={close}>{t('common:cancel')}</Button>
            <Button type="submit" loading={create.isPending} disabled={!trimmed || tooLong}>{t('team:create')}</Button>
          </div>
        </form>
      </ModalDialog>
    </div>
  )
}
