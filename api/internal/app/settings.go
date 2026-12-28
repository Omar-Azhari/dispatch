package app

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
)

type SettingsInput struct {
	SpeedKmh     *float64 `json:"speed_kmh"`
	DetourFactor *float64 `json:"detour_factor"`
	StaleAfterS  *int     `json:"stale_after_s"`
	Basemap      *string  `json:"basemap"`
}

func (s *Service) UpdateSettings(ctx context.Context, p Principal, in SettingsInput) (Workspace, error) {
	if !p.IsDispatcher() {
		return Workspace{}, apperr.Forbidden("Only dispatchers can change settings.")
	}
	errs := map[string]string{}
	if in.SpeedKmh != nil && (*in.SpeedKmh < 5 || *in.SpeedKmh > 80) {
		errs["speed_kmh"] = "5–80 km/h"
	}
	if in.DetourFactor != nil && (*in.DetourFactor < 1 || *in.DetourFactor > 2) {
		errs["detour_factor"] = "1.0–2.0"
	}
	if in.StaleAfterS != nil && (*in.StaleAfterS < 30 || *in.StaleAfterS > 900) {
		errs["stale_after_s"] = "30–900 seconds"
	}
	if in.Basemap != nil && *in.Basemap != "openfreemap" && *in.Basemap != "schematic" {
		errs["basemap"] = "openfreemap or schematic"
	}
	if len(errs) > 0 {
		return Workspace{}, apperr.Validation("Check the highlighted settings.", errs)
	}
	var out Workspace
	err := s.tx(ctx, func(tx pgx.Tx) error {
		ws, err := s.Workspace(ctx, tx, p.WorkspaceID)
		if err != nil {
			return err
		}
		before := ws.Settings
		set := ws.Settings
		if in.SpeedKmh != nil {
			set.SpeedKmh = *in.SpeedKmh
		}
		if in.DetourFactor != nil {
			set.DetourFactor = *in.DetourFactor
		}
		if in.StaleAfterS != nil {
			set.StaleAfterS = *in.StaleAfterS
		}
		if in.Basemap != nil {
			set.Basemap = *in.Basemap
		}
		b, _ := json.Marshal(set)
		if _, err := tx.Exec(ctx, `UPDATE workspaces SET settings = $2 WHERE id = $1`, p.WorkspaceID, b); err != nil {
			return err
		}
		out, err = s.Workspace(ctx, tx, p.WorkspaceID)
		if err != nil {
			return err
		}
		if err := audit(ctx, tx, p, "settings.updated", "workspace", p.WorkspaceID, "Updated workspace settings", before, set); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "settings.updated", out, emitOpts{DispatchOnly: true})
	})
	return out, err
}

type NotificationRow struct {
	ID          string     `json:"id"`
	Recipient   string     `json:"recipient"`
	Kind        string     `json:"kind"`
	Title       string     `json:"title"`
	Channel     string     `json:"channel"`
	Status      string     `json:"status"`
	Attempts    int        `json:"attempts"`
	LastError   *string    `json:"last_error"`
	CreatedAt   time.Time  `json:"created_at"`
	DeliveredAt *time.Time `json:"delivered_at"`
}

// NotificationLog shows simulated push deliveries, including retries and failures.
func (s *Service) NotificationLog(ctx context.Context, p Principal) ([]NotificationRow, error) {
	if !p.CanRead() {
		return nil, apperr.Forbidden("Not allowed.")
	}
	rows, err := s.DB.Query(ctx, `SELECT n.id, u.display_name, n.kind, n.title, n.channel, n.status, n.attempts, n.last_error, n.created_at, n.delivered_at
		FROM notifications n JOIN users u ON u.id = n.recipient_user_id WHERE n.workspace_id = $1 ORDER BY n.created_at DESC LIMIT 50`, p.WorkspaceID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (NotificationRow, error) {
		var n NotificationRow
		err := r.Scan(&n.ID, &n.Recipient, &n.Kind, &n.Title, &n.Channel, &n.Status, &n.Attempts, &n.LastError, &n.CreatedAt, &n.DeliveredAt)
		return n, err
	})
	if out == nil {
		out = []NotificationRow{}
	}
	return out, err
}

type DriverNotification struct {
	ID        string     `json:"id"`
	Kind      string     `json:"kind"`
	Title     string     `json:"title"`
	Body      string     `json:"body"`
	OrderID   *string    `json:"order_id"`
	CreatedAt time.Time  `json:"created_at"`
	ReadAt    *time.Time `json:"read_at"`
}

func (s *Service) DriverNotifications(ctx context.Context, p Principal) ([]DriverNotification, error) {
	if err := s.requireDriver(p); err != nil {
		return nil, err
	}
	rows, err := s.DB.Query(ctx, `SELECT id, kind, title, body, order_id, created_at, read_at FROM notifications
		WHERE workspace_id = $1 AND recipient_user_id = $2 AND status = 'delivered' ORDER BY created_at DESC LIMIT 30`, p.WorkspaceID, p.UserID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (DriverNotification, error) {
		var n DriverNotification
		err := r.Scan(&n.ID, &n.Kind, &n.Title, &n.Body, &n.OrderID, &n.CreatedAt, &n.ReadAt)
		return n, err
	})
	if out == nil {
		out = []DriverNotification{}
	}
	return out, err
}

func (s *Service) MarkNotificationsRead(ctx context.Context, p Principal) error {
	if err := s.requireDriver(p); err != nil {
		return err
	}
	_, err := s.DB.Exec(ctx, `UPDATE notifications SET read_at = now() WHERE workspace_id = $1 AND recipient_user_id = $2 AND read_at IS NULL`, p.WorkspaceID, p.UserID)
	return err
}

func (s *Service) Describe(p Principal) string {
	return fmt.Sprintf("%s (%s)", p.DisplayName, p.Role)
}
