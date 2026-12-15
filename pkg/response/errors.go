package response

import (
	"errors"
	"net/http"
	"time"
)

// AppError is an error an action returns to control the HTTP response.
// Any other error becomes a 500 with a generic message (details are logged, not leaked).
type AppError struct {
	Status      int           `json:"-"`
	Code        string        `json:"code"`
	Message     string        `json:"message"`
	RetryAfter  time.Duration `json:"-"`
	RetryAfterS int           `json:"retryAfter,omitempty"`
}

func (e *AppError) Error() string { return e.Code + ": " + e.Message }

func BadRequest(code, msg string) *AppError {
	return &AppError{Status: http.StatusBadRequest, Code: code, Message: msg}
}

func Forbidden(msg string) *AppError {
	return &AppError{Status: http.StatusForbidden, Code: "FORBIDDEN", Message: msg}
}

func NotFound(msg string) *AppError {
	return &AppError{Status: http.StatusNotFound, Code: "NOT_FOUND", Message: msg}
}

func Conflict(code, msg string) *AppError {
	return &AppError{Status: http.StatusConflict, Code: code, Message: msg}
}

func ServiceUnavailable(code, msg string) *AppError {
	return &AppError{Status: http.StatusServiceUnavailable, Code: code, Message: msg}
}

func TooManyRequests(wait time.Duration) *AppError {
	return &AppError{
		Status:     http.StatusTooManyRequests,
		Code:       "RATE_LIMITED",
		Message:    "Too many requests, please slow down",
		RetryAfter: wait,
	}
}

func AsAppError(err error) (*AppError, bool) {
	var e *AppError
	ok := errors.As(err, &e)
	return e, ok
}
