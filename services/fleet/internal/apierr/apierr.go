// Package apierr maps fleet errors onto the contracts ErrorBody and its nine shared codes.
package apierr

import (
	"encoding/json"
	"errors"
	"net/http"

	c "nexus.local/contracts"
)

// Error is an error with a contract code and an HTTP status.
type Error struct {
	Status    int
	Code      c.ErrorCode
	Message   string
	Retryable bool
	Details   map[string]any
}

func (e *Error) Error() string { return string(e.Code) + ": " + e.Message }

// Invalid is a 400: the request can never succeed as sent.
func Invalid(msg string, details map[string]any) *Error {
	return &Error{Status: http.StatusBadRequest, Code: c.ErrorCodeInvalid, Message: msg, Details: details}
}

// Conflict is a 409 with details.reason set, so callers can branch on the reason.
func Conflict(reason, msg string, details map[string]any) *Error {
	d := map[string]any{"reason": reason}
	for k, v := range details {
		d[k] = v
	}
	return &Error{Status: http.StatusConflict, Code: c.ErrorCodeConflict, Message: msg, Details: d}
}

// RetryableConflict is a 409 the caller should retry later (E7.7).
func RetryableConflict(reason, msg string) *Error {
	e := Conflict(reason, msg, nil)
	e.Retryable = true
	return e
}

// NotFound is a 404.
func NotFound(msg string) *Error {
	return &Error{Status: http.StatusNotFound, Code: c.ErrorCodeNotFound, Message: msg}
}

// Unauthenticated is a 401 with a deliberately vague message.
func Unauthenticated(msg string) *Error {
	return &Error{Status: http.StatusUnauthorized, Code: c.ErrorCodeUnauthenticated, Message: msg}
}

// Forbidden is a 403.
func Forbidden(msg string) *Error {
	return &Error{Status: http.StatusForbidden, Code: c.ErrorCodeForbidden, Message: msg}
}

// RateLimited is a 429.
func RateLimited(msg string) *Error {
	return &Error{Status: http.StatusTooManyRequests, Code: c.ErrorCodeRateLimited, Message: msg, Retryable: true}
}

// Unavailable is a 503 for anything unexpected; the cause is logged, never returned.
func Unavailable(msg string) *Error {
	return &Error{Status: http.StatusServiceUnavailable, Code: c.ErrorCodeUnavailable, Message: msg, Retryable: true}
}

// As returns the *Error inside err, or nil.
func As(err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return nil
}

// Body renders e as the contracts ErrorBody.
func (e *Error) Body() c.ErrorBody {
	return c.ErrorBody{Error: c.ErrorDetail{Code: e.Code, Message: e.Message, Retryable: e.Retryable, Details: e.Details}}
}

// WriteJSON writes v with the given status.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// Write writes err as an ErrorBody. Errors that are not *Error become a generic 503 so
// internal details never reach the caller; the caller logs the cause.
func Write(w http.ResponseWriter, err error) {
	e := As(err)
	if e == nil {
		e = Unavailable("internal error; try again")
	}
	WriteJSON(w, e.Status, e.Body())
}
