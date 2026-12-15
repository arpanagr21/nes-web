package main

import (
	"context"
	"embed"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/arpanagr21/nes-web/internal/install"
	"github.com/arpanagr21/nes-web/internal/netplay"
	"github.com/arpanagr21/nes-web/internal/web"
)

//go:embed index.html styles.css src
var embeddedAssets embed.FS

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

func main() {
	if err := run(); err != nil {
		slog.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run() error {
	doInstall := flag.Bool("install", false, "install or upgrade as a hardened systemd service on Linux (requires sudo)")
	svcName := flag.String("name", "nes-web", "with --install: systemd service and system user name")
	svcDir := flag.String("dir", "", "with --install: install directory (default /opt/<name>)")
	flag.Parse()

	if *doInstall {
		return install.Run(install.Options{Name: *svcName, Dir: *svcDir})
	}

	// Keep memory tightly bounded on small VPS instances unless GOMEMLIMIT is set.
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(64 << 20)
	}

	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		port = "8090"
	}
	bindAddr := strings.TrimSpace(os.Getenv("BIND_ADDR"))
	if bindAddr == "" {
		bindAddr = "127.0.0.1"
	}

	trustProxy := strings.EqualFold(os.Getenv("TRUST_PROXY"), "true") || os.Getenv("TRUST_PROXY") == "1"
	var allowedOrigins []string
	if raw := os.Getenv("ALLOWED_ORIGINS"); raw != "" {
		allowedOrigins = strings.Split(raw, ",")
	}

	hub := netplay.NewHub(allowedOrigins, trustProxy)
	staticHandler := web.NewEmbeddedServer(embeddedAssets)

	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/api/rooms", hub.HandleCreateRoom)
	mux.HandleFunc("/ws", hub.HandleWebSocket)
	mux.Handle("/", staticHandler)

	srv := &http.Server{
		Addr:              bindAddr + ":" + port,
		Handler:           withSecurityHeaders(mux),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8192,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		slog.Info("nes-web listening", "addr", "http://"+srv.Addr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			slog.Error("server listen failed", "err", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return srv.Shutdown(shutdownCtx)
}
