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

	"github.com/arpanagr21/nes-web/internal/app"
	"github.com/arpanagr21/nes-web/internal/install"
)

//go:embed index.html styles.css src
var embeddedAssets embed.FS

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

	application := app.New(app.Config{
		AllowedOrigins: allowedOrigins,
		TrustProxy:     trustProxy,
		Assets:         embeddedAssets,
	})

	srv := &http.Server{
		Addr:              bindAddr + ":" + port,
		Handler:           application.Handler,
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
