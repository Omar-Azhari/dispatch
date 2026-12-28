package app

import (
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/auth"
)

type LoginInput struct {
	Email     string `json:"email"`
	Password  string `json:"password"`
	Workspace string `json:"workspace"` // optional slug when the user belongs to several
	Client    string `json:"client"`    // "web" (cookie) or "mobile" (bearer token)
}

type Membership struct {
	WorkspaceID   string `json:"workspace_id"`
	WorkspaceSlug string `json:"workspace_slug"`
	WorkspaceName string `json:"workspace_name"`
	Role          string `json:"role"`
}

type Session struct {
	Token       string       `json:"-"`
	Principal   Principal    `json:"principal"`
	Workspace   Workspace    `json:"workspace"`
	Memberships []Membership `json:"memberships"`
	ExpiresAt   time.Time    `json:"expires_at"`
}

var errBadLogin = apperr.New(401, "invalid_credentials", "Email or password is incorrect.")

func (s *Service) Login(ctx context.Context, in LoginInput, userAgent string) (Session, error) {
	var out Session
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if email == "" || in.Password == "" || len(email) > 254 || len(in.Password) > 200 {
		auth.CheckPassword("", in.Password)
		return out, errBadLogin
	}
	var userID, name, hash string
	var disabled *time.Time
	err := s.DB.QueryRow(ctx, `SELECT id, display_name, password_hash, disabled_at FROM users WHERE email = $1`, email).Scan(&userID, &name, &hash, &disabled)
	if err == pgx.ErrNoRows {
		auth.CheckPassword("", in.Password)
		return out, errBadLogin
	}
	if err != nil {
		return out, err
	}
	if !auth.CheckPassword(hash, in.Password) || disabled != nil {
		return out, errBadLogin
	}
	rows, err := s.DB.Query(ctx, `SELECT w.id, w.slug, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
		WHERE m.user_id = $1 ORDER BY w.name`, userID)
	if err != nil {
		return out, err
	}
	out.Memberships, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Membership, error) {
		var m Membership
		err := r.Scan(&m.WorkspaceID, &m.WorkspaceSlug, &m.WorkspaceName, &m.Role)
		return m, err
	})
	if err != nil {
		return out, err
	}
	if len(out.Memberships) == 0 {
		return out, apperr.Forbidden("This account has no workspace access.")
	}
	chosen := out.Memberships[0]
	if in.Workspace != "" {
		found := false
		for _, m := range out.Memberships {
			if m.WorkspaceSlug == in.Workspace {
				chosen, found = m, true
			}
		}
		if !found {
			return out, apperr.Forbidden("You are not a member of that workspace.")
		}
	}
	kind := "cookie"
	if in.Client == "mobile" {
		kind = "bearer"
	}
	token, err := auth.NewToken()
	if err != nil {
		return out, err
	}
	csrf, err := auth.NewToken()
	if err != nil {
		return out, err
	}
	out.ExpiresAt = s.Now().Add(s.Cfg.SessionTTL)
	if len(userAgent) > 200 {
		userAgent = userAgent[:200]
	}
	var sessionID string
	err = s.tx(ctx, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `INSERT INTO sessions (token_hash, user_id, workspace_id, kind, csrf_token, user_agent, expires_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`, auth.HashToken(token), userID, chosen.WorkspaceID, kind, csrf, userAgent, out.ExpiresAt).Scan(&sessionID); err != nil {
			return err
		}
		p := Principal{UserID: userID, WorkspaceID: chosen.WorkspaceID, Role: chosen.Role, DisplayName: name}
		return audit(ctx, tx, p, "auth.login", "user", userID, name+" signed in ("+kind+")", nil, nil)
	})
	if err != nil {
		return out, err
	}
	out.Token = token
	p, err := s.Authenticate(ctx, token)
	if err != nil {
		return out, err
	}
	out.Principal = p
	out.Workspace, err = s.Workspace(ctx, s.DB, p.WorkspaceID)
	return out, err
}

// Authenticate resolves a session token to a principal. Membership and role are re-read on every
// request, so removing a membership takes effect immediately.
func (s *Service) Authenticate(ctx context.Context, token string) (Principal, error) {
	var p Principal
	if token == "" || len(token) > 100 {
		return p, apperr.ErrUnauthenticated
	}
	var lastSeen time.Time
	var driverID *string
	err := s.DB.QueryRow(ctx, `SELECT s.id, s.kind, s.csrf_token, s.last_seen_at, u.id, u.email, u.display_name, s.workspace_id, m.role, d.id
		FROM sessions s
		JOIN users u ON u.id = s.user_id AND u.disabled_at IS NULL
		JOIN memberships m ON m.user_id = s.user_id AND m.workspace_id = s.workspace_id
		LEFT JOIN drivers d ON d.user_id = u.id AND d.workspace_id = s.workspace_id
		WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`, auth.HashToken(token)).
		Scan(&p.SessionID, &p.SessionKind, &p.CSRFToken, &lastSeen, &p.UserID, &p.Email, &p.DisplayName, &p.WorkspaceID, &p.Role, &driverID)
	if err == pgx.ErrNoRows {
		return p, apperr.ErrUnauthenticated
	}
	if err != nil {
		return p, err
	}
	if p.Role == "driver" && driverID != nil {
		p.DriverID = *driverID
	}
	if time.Since(lastSeen) > time.Minute {
		_, _ = s.DB.Exec(ctx, `UPDATE sessions SET last_seen_at = now() WHERE id = $1`, p.SessionID)
	}
	return p, nil
}

func (s *Service) Logout(ctx context.Context, p Principal) error {
	_, err := s.DB.Exec(ctx, `UPDATE sessions SET revoked_at = now() WHERE id = $1`, p.SessionID)
	return err
}

type Me struct {
	Principal   Principal    `json:"principal"`
	Workspace   Workspace    `json:"workspace"`
	Memberships []Membership `json:"memberships"`
	CSRFToken   string       `json:"csrf_token,omitempty"`
	DemoMode    bool         `json:"demo_mode"`
}

func (s *Service) Me(ctx context.Context, p Principal) (Me, error) {
	var out Me
	out.Principal = p
	if p.SessionKind == "cookie" {
		out.CSRFToken = p.CSRFToken
	}
	out.DemoMode = s.Cfg.DemoMode
	var err error
	out.Workspace, err = s.Workspace(ctx, s.DB, p.WorkspaceID)
	if err != nil {
		return out, err
	}
	rows, err := s.DB.Query(ctx, `SELECT w.id, w.slug, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 ORDER BY w.name`, p.UserID)
	if err != nil {
		return out, err
	}
	out.Memberships, err = pgx.CollectRows(rows, func(r pgx.CollectableRow) (Membership, error) {
		var m Membership
		err := r.Scan(&m.WorkspaceID, &m.WorkspaceSlug, &m.WorkspaceName, &m.Role)
		return m, err
	})
	return out, err
}
