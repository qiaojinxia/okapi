import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Mail, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { toast } from '@/components/ui/toast'
import { teamRoleLabel, type MyTeamInviteRow } from '@/features/teams/types'
import { apiFetch } from '@/lib/api'
import { describeError } from '@/lib/i18n'
import { formatMoney } from '@/lib/money'
import { qk } from '@/lib/query-keys'

export function PendingInvitesCard({ enabled }: { enabled: boolean }) {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const invites = useQuery({
    queryKey: qk.myTeamInvites,
    queryFn: () => apiFetch<{ data: MyTeamInviteRow[] }>('/api/me/team-invites'),
    enabled,
    retry: false,
  })

  const accept = useMutation({
    mutationFn: (inviteId: number) =>
      apiFetch<{ ok: boolean; team_id: number }>(`/api/me/team-invites/${inviteId}/accept`, {
        method: 'POST',
      }),
    onSuccess: () => {
      toast.success(t('team:inviteAccepted'))
      void queryClient.invalidateQueries({ queryKey: qk.myTeamInvites })
      void queryClient.invalidateQueries({ queryKey: qk.myTeams })
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const decline = useMutation({
    mutationFn: (inviteId: number) =>
      apiFetch<{ ok: boolean }>(`/api/me/team-invites/${inviteId}/decline`, {
        method: 'POST',
      }),
    onSuccess: () => {
      toast.success(t('team:inviteDeclined'))
      void queryClient.invalidateQueries({ queryKey: qk.myTeamInvites })
    },
    onError: (err) => toast.error(describeError(err)),
  })

  const rows = invites.data?.data ?? []
  if (!enabled || rows.length === 0) return null

  const busy = accept.isPending || decline.isPending

  return (
    <Card data-slot="team-incoming-invites" className="border-primary/25 bg-card">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Mail aria-hidden className="size-4 text-primary" />
          {t('team:incomingInvitesTitle', { n: rows.length })}
        </CardTitle>
        <CardDescription>{t('team:incomingInvitesDesc')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2.5 pt-0">
        {rows.map((inv) => (
          <div
            key={inv.invite_id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-3.5 py-2.5"
          >
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">{inv.team_name}</span>
                <Badge variant="muted">{teamRoleLabel(inv.role, t)}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('team:incomingInviteMeta', {
                  inviter: inv.inviter_username,
                  limit:
                    inv.monthly_spend_limit_micro === null
                      ? t('team:noLimit')
                      : formatMoney(inv.monthly_spend_limit_micro, i18n.language),
                })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                loading={decline.isPending && decline.variables === inv.invite_id}
                onClick={() => decline.mutate(inv.invite_id)}
              >
                <X aria-hidden className="size-3.5" />
                {t('team:inviteDecline')}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                loading={accept.isPending && accept.variables === inv.invite_id}
                onClick={() => accept.mutate(inv.invite_id)}
              >
                <Check aria-hidden className="size-3.5" />
                {t('team:inviteAccept')}
              </Button>
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  )
}
