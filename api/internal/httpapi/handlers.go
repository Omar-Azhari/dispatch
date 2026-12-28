package httpapi

import (
	_ "embed"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/Omar-Azhari/dispatch/api/internal/app"
	"github.com/Omar-Azhari/dispatch/api/internal/apperr"
)

//go:embed openapi.yaml
var openapiSpec []byte

const (
	smallBody = 16 << 10
	syncBody  = 256 << 10
)

func (s *Server) handleOpenAPI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/yaml")
	_, _ = w.Write(openapiSpec)
}

// ---- auth ----

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var in app.LoginInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	if !s.loginLimiter.allow("email:" + strings.ToLower(strings.TrimSpace(in.Email))) {
		writeError(w, r, apperr.ErrRateLimited)
		return
	}
	sess, err := s.svc.Login(r.Context(), in, r.UserAgent())
	if err != nil {
		writeError(w, r, err)
		return
	}
	resp := map[string]any{"principal": sess.Principal, "workspace": sess.Workspace, "memberships": sess.Memberships, "expires_at": sess.ExpiresAt}
	if sess.Principal.SessionKind == "bearer" {
		resp["token"] = sess.Token
	} else {
		http.SetCookie(w, &http.Cookie{
			Name: sessionCookie, Value: sess.Token, Path: "/", HttpOnly: true, Secure: s.cfg.CookieSecure,
			SameSite: http.SameSiteLaxMode, Expires: sess.ExpiresAt,
		})
		resp["csrf_token"] = sess.Principal.CSRFToken
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.Logout(r.Context(), principal(r)); err != nil {
		writeError(w, r, err)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: "", Path: "/", HttpOnly: true, Secure: s.cfg.CookieSecure, SameSite: http.SameSiteLaxMode, MaxAge: -1})
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	me, err := s.svc.Me(r.Context(), principal(r))
	respond(w, r, me, err)
}

func respond(w http.ResponseWriter, r *http.Request, v any, err error) {
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

// ---- dashboard ----

func (s *Server) handleBoard(w http.ResponseWriter, r *http.Request) {
	b, err := s.svc.Board(r.Context(), principal(r))
	respond(w, r, b, err)
}

func (s *Server) handleListOrders(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := app.OrderFilter{
		Statuses: splitCSV(q.Get("status")), Priorities: splitCSV(q.Get("priority")), DriverID: q.Get("driver_id"),
		Unassigned: q.Get("unassigned") == "true", Query: q.Get("q"), Day: q.Get("day"), Sort: q.Get("sort"),
		Desc: q.Get("dir") == "desc", Page: queryInt(r, "page", 1), PageSize: queryInt(r, "page_size", 50),
	}
	page, err := s.svc.ListOrders(r.Context(), principal(r), f)
	respond(w, r, page, err)
}

func (s *Server) handleOrderDetail(w http.ResponseWriter, r *http.Request) {
	d, err := s.svc.OrderDetail(r.Context(), principal(r), chi.URLParam(r, "id"))
	respond(w, r, d, err)
}

func (s *Server) handleCandidates(w http.ResponseWriter, r *http.Request) {
	c, err := s.svc.Candidates(r.Context(), principal(r), chi.URLParam(r, "id"))
	respond(w, r, c, err)
}

func (s *Server) handleCreateOrder(w http.ResponseWriter, r *http.Request) {
	var in app.OrderInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	o, err := s.svc.CreateOrder(r.Context(), principal(r), in)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, o)
}

func (s *Server) handleUpdateOrder(w http.ResponseWriter, r *http.Request) {
	var in app.OrderInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	o, err := s.svc.UpdateOrder(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	respond(w, r, o, err)
}

func (s *Server) handleAssign(w http.ResponseWriter, r *http.Request) {
	var in app.AssignInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	o, err := s.svc.Assign(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	respond(w, r, o, err)
}

func (s *Server) versioned(fn func(*http.Request, app.VersionedInput) (app.Order, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var in app.VersionedInput
		if err := decode(w, r, smallBody, &in); err != nil {
			writeError(w, r, err)
			return
		}
		o, err := fn(r, in)
		respond(w, r, o, err)
	}
}

func (s *Server) handleUnassign(w http.ResponseWriter, r *http.Request) {
	s.versioned(func(r *http.Request, in app.VersionedInput) (app.Order, error) {
		return s.svc.Unassign(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	})(w, r)
}

func (s *Server) handleCancel(w http.ResponseWriter, r *http.Request) {
	s.versioned(func(r *http.Request, in app.VersionedInput) (app.Order, error) {
		return s.svc.Cancel(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	})(w, r)
}

func (s *Server) handleRequeue(w http.ResponseWriter, r *http.Request) {
	s.versioned(func(r *http.Request, in app.VersionedInput) (app.Order, error) {
		return s.svc.Requeue(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	})(w, r)
}

func (s *Server) handleListDrivers(w http.ResponseWriter, r *http.Request) {
	d, err := s.svc.ListDrivers(r.Context(), principal(r))
	respond(w, r, map[string]any{"items": d}, err)
}

func (s *Server) handleDriverDetail(w http.ResponseWriter, r *http.Request) {
	d, err := s.svc.DriverDetail(r.Context(), principal(r), chi.URLParam(r, "id"))
	respond(w, r, d, err)
}

func (s *Server) handleSetAvailability(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Availability string `json:"availability"`
	}
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	d, err := s.svc.SetAvailability(r.Context(), principal(r), chi.URLParam(r, "id"), in.Availability)
	respond(w, r, d, err)
}

func parseStartAt(r *http.Request) (*time.Time, error) {
	v := r.URL.Query().Get("start_at")
	if v == "" {
		return nil, nil
	}
	t, err := time.Parse(time.RFC3339, v)
	if err != nil {
		return nil, apperr.Validation("start_at must be RFC 3339.", map[string]string{"start_at": v})
	}
	return &t, nil
}

func (s *Server) handleProposeRoute(w http.ResponseWriter, r *http.Request) {
	at, err := parseStartAt(r)
	if err != nil {
		writeError(w, r, err)
		return
	}
	p, err := s.svc.ProposeRoute(r.Context(), principal(r), chi.URLParam(r, "id"), at)
	respond(w, r, p, err)
}

func (s *Server) handleEvaluateRoute(w http.ResponseWriter, r *http.Request) {
	var in app.EvaluateInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	v, err := s.svc.EvaluateRoute(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	respond(w, r, v, err)
}

func (s *Server) handleSaveRoute(w http.ResponseWriter, r *http.Request) {
	var in app.SaveRouteInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	v, err := s.svc.SaveRoute(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	respond(w, r, v, err)
}

func (s *Server) handleRouteHistory(w http.ResponseWriter, r *http.Request) {
	v, err := s.svc.RouteHistory(r.Context(), principal(r), chi.URLParam(r, "id"))
	respond(w, r, map[string]any{"items": v}, err)
}

func (s *Server) handleListConflicts(w http.ResponseWriter, r *http.Request) {
	c, err := s.svc.ListConflicts(r.Context(), principal(r), r.URL.Query().Get("status") != "all")
	respond(w, r, map[string]any{"items": c}, err)
}

func (s *Server) handleResolveConflict(w http.ResponseWriter, r *http.Request) {
	var in app.ResolveInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	c, err := s.svc.ResolveConflict(r.Context(), principal(r), chi.URLParam(r, "id"), in)
	respond(w, r, c, err)
}

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64)
	h, err := s.svc.History(r.Context(), principal(r), r.URL.Query().Get("action"), before, queryInt(r, "limit", 50))
	respond(w, r, h, err)
}

func (s *Server) handleReport(w http.ResponseWriter, r *http.Request) {
	rep, err := s.svc.Report(r.Context(), principal(r), r.URL.Query().Get("from"), r.URL.Query().Get("to"))
	respond(w, r, rep, err)
}

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	from, to := r.URL.Query().Get("from"), r.URL.Query().Get("to")
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="dispatch-orders-%s-to-%s.csv"`, sanitize(from), sanitize(to)))
	if err := s.svc.ExportOrdersCSV(r.Context(), principal(r), from, to, w); err != nil {
		w.Header().Del("Content-Disposition")
		writeError(w, r, err)
	}
}

func sanitize(s string) string {
	out := make([]rune, 0, len(s))
	for _, c := range s {
		if (c >= '0' && c <= '9') || c == '-' {
			out = append(out, c)
		}
	}
	if len(out) == 0 {
		return "range"
	}
	return string(out)
}

func (s *Server) handleNotificationLog(w http.ResponseWriter, r *http.Request) {
	n, err := s.svc.NotificationLog(r.Context(), principal(r))
	respond(w, r, map[string]any{"items": n}, err)
}

func (s *Server) handleUpdateSettings(w http.ResponseWriter, r *http.Request) {
	var in app.SettingsInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	ws, err := s.svc.UpdateSettings(r.Context(), principal(r), in)
	respond(w, r, ws, err)
}

func (s *Server) handleSimStatus(w http.ResponseWriter, r *http.Request) {
	st, err := s.svc.SimStatus(principal(r))
	respond(w, r, st, err)
}

func (s *Server) handleSimStart(w http.ResponseWriter, r *http.Request) {
	var in app.SimConfig
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	st, err := s.svc.StartSim(r.Context(), principal(r), in)
	respond(w, r, st, err)
}

func (s *Server) handleSimStop(w http.ResponseWriter, r *http.Request) {
	st, err := s.svc.StopSim(r.Context(), principal(r))
	respond(w, r, st, err)
}

func (s *Server) handleGetProof(w http.ResponseWriter, r *http.Request) {
	rc, ct, err := s.svc.OpenProof(r.Context(), principal(r), chi.URLParam(r, "id"), chi.URLParam(r, "proofId"))
	if err != nil {
		writeError(w, r, err)
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("Content-Disposition", "inline")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	_, _ = io.Copy(w, rc)
}

// ---- driver ----

func (s *Server) handleDriverToday(w http.ResponseWriter, r *http.Request) {
	t, err := s.svc.DriverToday(r.Context(), principal(r))
	respond(w, r, t, err)
}

func (s *Server) handleStartShift(w http.ResponseWriter, r *http.Request) {
	var in app.StartShiftInput
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	sh, err := s.svc.StartShift(r.Context(), principal(r), in)
	respond(w, r, sh, err)
}

func (s *Server) handleEndShift(w http.ResponseWriter, r *http.Request) {
	sh, err := s.svc.EndShift(r.Context(), principal(r))
	respond(w, r, sh, err)
}

func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	var in app.SyncInput
	if err := decode(w, r, syncBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	res, err := s.svc.Sync(r.Context(), principal(r), in)
	respond(w, r, res, err)
}

func (s *Server) handleLocations(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Events []app.LocationEvent `json:"events"`
	}
	if err := decode(w, r, 64<<10, &in); err != nil {
		writeError(w, r, err)
		return
	}
	res, err := s.svc.IngestLocations(r.Context(), principal(r), in.Events)
	respond(w, r, res, err)
}

func (s *Server) handleUploadProof(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, s.cfg.MaxProofBytes+64<<10)
	if err := r.ParseMultipartForm(s.cfg.MaxProofBytes + 64<<10); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, r, apperr.New(http.StatusRequestEntityTooLarge, "file_too_large", fmt.Sprintf("Proof images can be at most %d KB.", s.cfg.MaxProofBytes/1024)))
		} else {
			writeError(w, r, apperr.BadRequest("invalid_upload", "Send the image as multipart/form-data with a file field."))
		}
		return
	}
	defer r.MultipartForm.RemoveAll()
	f, _, err := r.FormFile("file")
	if err != nil {
		writeError(w, r, apperr.Validation("Attach an image in the 'file' field.", map[string]string{"file": "required"}))
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, s.cfg.MaxProofBytes+1))
	if err != nil {
		writeError(w, r, err)
		return
	}
	proof, created, err := s.svc.UploadProof(r.Context(), principal(r), app.ProofUpload{
		OrderID: chi.URLParam(r, "id"), Kind: r.FormValue("kind"), ClientEventID: r.FormValue("client_event_id"), Data: data,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, map[string]any{"proof": proof, "created": created})
}

func (s *Server) handleAckConflict(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Note string `json:"note"`
	}
	if err := decode(w, r, smallBody, &in); err != nil {
		writeError(w, r, err)
		return
	}
	c, err := s.svc.AckConflict(r.Context(), principal(r), chi.URLParam(r, "id"), in.Note)
	respond(w, r, c, err)
}

func (s *Server) handleDriverNotifications(w http.ResponseWriter, r *http.Request) {
	n, err := s.svc.DriverNotifications(r.Context(), principal(r))
	respond(w, r, map[string]any{"items": n}, err)
}

func (s *Server) handleNotificationsRead(w http.ResponseWriter, r *http.Request) {
	if err := s.svc.MarkNotificationsRead(r.Context(), principal(r)); err != nil {
		writeError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
