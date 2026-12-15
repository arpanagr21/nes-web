package ratelimit

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/arpanagr21/nes-web/pkg/response"
)

type bucket struct {
	tokens     float64
	lastUpdate time.Time
}

// IPRateLimiter enforces a memory-bounded per-IP token bucket.
type IPRateLimiter struct {
	mu         sync.Mutex
	buckets    map[string]*bucket
	ratePerSec float64
	burst      float64
	maxEntries int
	lastSweep  time.Time
}

func NewIPRateLimiter(ratePerSec, burst float64, maxEntries int) *IPRateLimiter {
	if maxEntries <= 0 {
		maxEntries = 10000
	}
	return &IPRateLimiter{
		buckets:    make(map[string]*bucket),
		ratePerSec: ratePerSec,
		burst:      burst,
		maxEntries: maxEntries,
		lastSweep:  time.Now(),
	}
}

func (l *IPRateLimiter) Allow(ip string) (bool, time.Duration) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()

	if now.Sub(l.lastSweep) > 2*time.Minute || len(l.buckets) >= l.maxEntries {
		cutoff := now.Add(-5 * time.Minute)
		for k, b := range l.buckets {
			if b.lastUpdate.Before(cutoff) {
				delete(l.buckets, k)
			}
		}
		if len(l.buckets) >= l.maxEntries {
			for k := range l.buckets {
				delete(l.buckets, k)
				if len(l.buckets) <= l.maxEntries/2 {
					break
				}
			}
		}
		l.lastSweep = now
	}

	b, ok := l.buckets[ip]
	if !ok {
		l.buckets[ip] = &bucket{
			tokens:     l.burst - 1,
			lastUpdate: now,
		}
		return true, 0
	}

	elapsed := now.Sub(b.lastUpdate).Seconds()
	b.tokens += elapsed * l.ratePerSec
	if b.tokens > l.burst {
		b.tokens = l.burst
	}
	b.lastUpdate = now

	if b.tokens < 1 {
		wait := time.Duration(((1 - b.tokens) / l.ratePerSec) * float64(time.Second))
		if wait < time.Second {
			wait = time.Second
		}
		return false, wait
	}
	b.tokens -= 1
	return true, 0
}

// Middleware wraps an http.HandlerFunc with per-IP rate limiting.
func (l *IPRateLimiter) Middleware(trustProxy bool, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ip := ExtractClientIP(r, trustProxy)
		if ok, wait := l.Allow(ip); !ok {
			response.Error(w, r, response.TooManyRequests(wait))
			return
		}
		next(w, r)
	}
}

// ExtractClientIP resolves the visitor IP without trusting spoofable headers unless trustProxy is enabled.
func ExtractClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if cf := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cf != "" {
			if parsed := net.ParseIP(cf); parsed != nil {
				return parsed.String()
			}
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.Split(xff, ",")[0])
			if parsed := net.ParseIP(first); parsed != nil {
				return parsed.String()
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
