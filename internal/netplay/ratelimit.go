package netplay

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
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

func (l *IPRateLimiter) Allow(ip string) bool {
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
		// Hard cap eviction if still full under active spoof flood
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
		return true
	}

	elapsed := now.Sub(b.lastUpdate).Seconds()
	b.tokens += elapsed * l.ratePerSec
	if b.tokens > l.burst {
		b.tokens = l.burst
	}
	b.lastUpdate = now

	if b.tokens < 1 {
		return false
	}
	b.tokens -= 1
	return true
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
