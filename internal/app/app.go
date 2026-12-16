package app

import (
	"io/fs"
	"net/http"

	"github.com/arpanagr21/nes-web/internal/rooms/registry"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/internal/rooms/routes"
	"github.com/arpanagr21/nes-web/internal/web"
	"github.com/arpanagr21/nes-web/pkg/ratelimit"
)

type Config struct {
	AllowedOrigins []string
	TrustProxy     bool
	Assets         fs.FS
}

// App wires modules via plain constructors (no DI framework), matching course21's action pattern.
type App struct {
	Rooms   *registry.RoomsActions
	Handler http.Handler
}

func New(cfg Config) *App {
	store := repository.NewRoomStore()
	roomsActions := registry.NewRoomsActions(store, cfg.AllowedOrigins, cfg.TrustProxy)

	createLimiter := ratelimit.NewIPRateLimiter(12.0/60.0, 10, 10000)
	wsLimiter := ratelimit.NewIPRateLimiter(20.0/60.0, 12, 10000)
	nearbyLimiter := ratelimit.NewIPRateLimiter(3.0, 20, 10000)

	createLimit := func(next http.HandlerFunc) http.HandlerFunc {
		return createLimiter.Middleware(cfg.TrustProxy, next)
	}
	wsLimit := func(next http.HandlerFunc) http.HandlerFunc {
		return wsLimiter.Middleware(cfg.TrustProxy, next)
	}
	nearbyLimit := func(next http.HandlerFunc) http.HandlerFunc {
		return nearbyLimiter.Middleware(cfg.TrustProxy, next)
	}

	mux := http.NewServeMux()
	routes.RegisterRoomsRoutes(mux, roomsActions, createLimit, wsLimit, nearbyLimit)
	if cfg.Assets != nil {
		mux.Handle("/", web.NewEmbeddedServer(cfg.Assets))
	}

	return &App{
		Rooms:   roomsActions,
		Handler: withSecurityHeaders(mux),
	}
}

func withSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy",
			"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
		next.ServeHTTP(w, r)
	})
}
