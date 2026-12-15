package response

import (
	"encoding/json"
	"log/slog"
	"math"
	"net/http"
	"strconv"
)

// BindJSON decodes a bounded JSON request body. On failure it writes a 400 and returns false.
func BindJSON(w http.ResponseWriter, r *http.Request, dst any, maxBytes int64) bool {
	if maxBytes <= 0 {
		maxBytes = 4096
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		Error(w, r, BadRequest("INVALID_JSON", "Request body is not valid JSON"))
		return false
	}
	return true
}

// Respond writes out as JSON, or the error if err != nil. Used at the end of every action Handler.
func Respond(w http.ResponseWriter, r *http.Request, out any, err error) {
	if err != nil {
		Error(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(out)
}

func Error(w http.ResponseWriter, r *http.Request, err error) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if e, ok := AsAppError(err); ok {
		if e.Status >= 500 {
			slog.Error("request failed", "path", r.URL.Path, "err", err)
		}
		if e.RetryAfter > 0 {
			s := int(math.Ceil(e.RetryAfter.Seconds()))
			if s < 1 {
				s = 1
			}
			w.Header().Set("Retry-After", strconv.Itoa(s))
			cp := *e
			cp.RetryAfterS = s
			e = &cp
		}
		w.WriteHeader(e.Status)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": e})
		return
	}
	slog.Error("unhandled error", "method", r.Method, "path", r.URL.Path, "err", err)
	w.WriteHeader(http.StatusInternalServerError)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": &AppError{Code: "INTERNAL", Message: "Something went wrong, please try again"},
	})
}
