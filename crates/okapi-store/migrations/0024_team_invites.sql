-- 团队成员邀请确认表（P1-8）：禁止强行将任意 user_id 拉入团队，须经被邀请人确认后生效。
CREATE TABLE team_invites (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    team_user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    invitee_user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    inviter_user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    invitee_email_hint varchar(255),
    role varchar(16) NOT NULL DEFAULT 'member',
    monthly_spend_limit_micro bigint,
    status varchar(16) NOT NULL DEFAULT 'pending',
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    responded_at timestamptz,
    CONSTRAINT team_invites_role_check CHECK (role IN ('admin', 'member')),
    CONSTRAINT team_invites_status_check CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
    CONSTRAINT team_invites_limit_nonnegative CHECK (
        monthly_spend_limit_micro IS NULL OR monthly_spend_limit_micro >= 0
    )
);

-- 同一团队对同一用户同时至多一条 pending 邀请
CREATE UNIQUE INDEX idx_team_invites_pending_unique
    ON team_invites (team_user_id, invitee_user_id)
    WHERE status = 'pending';

-- 被邀请人查看待确认邀请
CREATE INDEX idx_team_invites_invitee_pending
    ON team_invites (invitee_user_id, created_at DESC)
    WHERE status = 'pending';

-- 团队管理者查看本团发出的待确认邀请
CREATE INDEX idx_team_invites_team_pending
    ON team_invites (team_user_id, created_at DESC)
    WHERE status = 'pending';
