// Package apperr defines the error type that handlers translate into the consistent
// JSON error envelope: {"error": {"code", "message", "details", "request_id"}}.
package apperr

import (
	"errors"
	"fmt"
	"net/http"
)

type Error struct {
	Status  int            `json:"-"`
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Details map[string]any `json:"details,omitempty"`
}

func (e *Error) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }

func (e *Error) With(key string, value any) *Error {
	cp := *e
	cp.Details = map[string]any{}
	for k, v := range e.Details {
		cp.Details[k] = v
	}
	cp.Details[key] = value
	return &cp
}

func New(status int, code, msg string) *Error {
	return &Error{Status: status, Code: code, Message: msg}
}

func Validation(msg string, fields map[string]string) *Error {
	e := New(http.StatusUnprocessableEntity, "validation_failed", msg)
	if len(fields) > 0 {
		d := map[string]any{}
		for k, v := range fields {
			d[k] = v
		}
		e.Details = map[string]any{"fields": d}
	}
	return e
}

func NotFound(what string) *Error {
	return New(http.StatusNotFound, "not_found", what+" not found")
}

func Forbidden(msg string) *Error { return New(http.StatusForbidden, "forbidden", msg) }

func Conflict(code, msg string) *Error { return New(http.StatusConflict, code, msg) }

func BadRequest(code, msg string) *Error { return New(http.StatusBadRequest, code, msg) }

var (
	ErrUnauthenticated = New(http.StatusUnauthorized, "unauthenticated", "Sign in to continue.")
	ErrCSRF            = New(http.StatusForbidden, "csrf_failed", "Missing or invalid CSRF token.")
	ErrRateLimited     = New(http.StatusTooManyRequests, "rate_limited", "Too many requests. Slow down and retry shortly.")
)

// As extracts an *Error, or nil.
func As(err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return nil
}
