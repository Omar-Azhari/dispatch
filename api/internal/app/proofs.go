package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
	"github.com/Omar-Azhari/dispatch/api/internal/imagemeta"
)

type ProofUpload struct {
	OrderID       string
	Kind          string
	ClientEventID string
	Data          []byte
}

// UploadProof stores a proof-of-delivery image for an order assigned to the calling driver.
// Content type is decided by sniffing the bytes, never by the client's header. Uploads are
// idempotent by client_event_id so an offline queue can retry safely.
func (s *Service) UploadProof(ctx context.Context, p Principal, in ProofUpload) (Proof, bool, error) {
	if err := s.requireDriver(p); err != nil {
		return Proof{}, false, err
	}
	if in.Kind != "photo" && in.Kind != "signature" {
		return Proof{}, false, apperr.Validation("kind must be photo or signature.", map[string]string{"kind": in.Kind})
	}
	if !clientIDPattern.MatchString(in.ClientEventID) {
		return Proof{}, false, apperr.Validation("client_event_id must be 8–64 URL-safe characters.", map[string]string{"client_event_id": "invalid"})
	}
	if len(in.Data) == 0 {
		return Proof{}, false, apperr.Validation("The file is empty.", map[string]string{"file": "empty"})
	}
	if int64(len(in.Data)) > s.Cfg.MaxProofBytes {
		return Proof{}, false, apperr.New(http.StatusRequestEntityTooLarge, "file_too_large", fmt.Sprintf("Proof images can be at most %d KB.", s.Cfg.MaxProofBytes/1024))
	}
	ct := http.DetectContentType(in.Data)
	if ct != "image/png" && ct != "image/jpeg" {
		return Proof{}, false, apperr.New(http.StatusUnsupportedMediaType, "unsupported_type", "Only PNG or JPEG images are accepted.")
	}
	if _, err := uuid.Parse(in.OrderID); err != nil {
		return Proof{}, false, apperr.NotFound("order")
	}

	// Replay of an earlier upload.
	if existing, err := s.proofByClientID(ctx, p, in.ClientEventID); err == nil {
		return existing, false, nil
	} else if err != pgx.ErrNoRows {
		return Proof{}, false, err
	}

	o, err := s.getOrder(ctx, s.DB, p.WorkspaceID, in.OrderID, false)
	if err != nil {
		return Proof{}, false, err
	}
	if o.AssignedDriver == nil || o.AssignedDriver.ID != p.DriverID {
		return Proof{}, false, apperr.NotFound("order") // indistinguishable from a missing order
	}
	if o.Status != "arrived" && o.Status != "delivered" && o.Status != "failed" {
		return Proof{}, false, apperr.Conflict("invalid_state", "Attach proof once you have arrived at the stop.")
	}

	// Remove EXIF/XMP/text metadata (phone photos can carry the GPS position) before storing.
	clean, err := imagemeta.Strip(ct, in.Data)
	if err != nil {
		return Proof{}, false, apperr.New(http.StatusUnsupportedMediaType, "unsupported_type", "The image could not be read. Take the photo again.")
	}
	in.Data = clean
	sum := sha256.Sum256(in.Data)
	id := uuid.NewString()
	ext := "png"
	if ct == "image/jpeg" {
		ext = "jpg"
	}
	key := fmt.Sprintf("proofs/%s/%s/%s.%s", p.WorkspaceID, o.ID, id, ext)
	if err := s.Store.Put(ctx, key, bytes.NewReader(in.Data), int64(len(in.Data))); err != nil {
		return Proof{}, false, err
	}
	var out Proof
	err = s.tx(ctx, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO proof_attachments (id, workspace_id, order_id, kind, storage_key, content_type, size_bytes, sha256, uploaded_by, client_event_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, id, p.WorkspaceID, o.ID, in.Kind, key, ct, len(in.Data), hex.EncodeToString(sum[:]), p.UserID, in.ClientEventID)
		if err != nil {
			return err
		}
		proofs, err := s.listProofs(ctx, tx, p.WorkspaceID, o.ID)
		if err != nil {
			return err
		}
		for _, pr := range proofs {
			if pr.ID == id {
				out = pr
			}
		}
		if err := audit(ctx, tx, p, "proof.uploaded", "order", o.ID, fmt.Sprintf("%s attached a %s to %s (%d KB)", p.DisplayName, in.Kind, o.Reference, len(in.Data)/1024+1), nil, out); err != nil {
			return err
		}
		return emit(ctx, tx, p.WorkspaceID, "order.proof_added", map[string]any{"order_id": o.ID, "proof": out}, emitOpts{DispatchOnly: true})
	})
	if err != nil {
		_ = s.Store.Delete(context.Background(), key)
		if isUniqueViolation(err, "") {
			existing, e2 := s.proofByClientID(ctx, p, in.ClientEventID)
			return existing, false, e2
		}
		return Proof{}, false, err
	}
	return out, true, nil
}

func (s *Service) proofByClientID(ctx context.Context, p Principal, clientID string) (Proof, error) {
	var pr Proof
	var orderID string
	err := s.DB.QueryRow(ctx, `SELECT p.id, p.order_id, p.kind, p.content_type, p.size_bytes, p.sha256, p.created_at FROM proof_attachments p
		WHERE p.workspace_id = $1 AND p.client_event_id = $2 AND p.uploaded_by = $3`, p.WorkspaceID, clientID, p.UserID).
		Scan(&pr.ID, &orderID, &pr.Kind, &pr.ContentType, &pr.SizeBytes, &pr.SHA256, &pr.CreatedAt)
	pr.URL = fmt.Sprintf("/api/v1/orders/%s/proofs/%s", orderID, pr.ID)
	return pr, err
}

// OpenProof returns a reader for a proof image after checking workspace scope and role: dispatchers
// and viewers may read any proof in their workspace, drivers only proofs on their own orders.
func (s *Service) OpenProof(ctx context.Context, p Principal, orderID, proofID string) (io.ReadCloser, string, error) {
	if _, err := uuid.Parse(orderID); err != nil {
		return nil, "", apperr.NotFound("proof")
	}
	if _, err := uuid.Parse(proofID); err != nil {
		return nil, "", apperr.NotFound("proof")
	}
	var key, ct string
	var assigned *string
	err := s.DB.QueryRow(ctx, `SELECT p.storage_key, p.content_type, o.assigned_driver_id FROM proof_attachments p JOIN orders o ON o.id = p.order_id
		WHERE p.workspace_id = $1 AND p.order_id = $2 AND p.id = $3`, p.WorkspaceID, orderID, proofID).Scan(&key, &ct, &assigned)
	if err != nil {
		return nil, "", notFound(err, "proof")
	}
	if p.IsDriver() && (assigned == nil || *assigned != p.DriverID) {
		return nil, "", apperr.NotFound("proof")
	}
	if !p.IsDriver() && !p.CanRead() {
		return nil, "", apperr.Forbidden("Not allowed.")
	}
	r, err := s.Store.Get(ctx, key)
	if err != nil {
		return nil, "", fmt.Errorf("open proof object: %w", err)
	}
	return r, ct, nil
}
