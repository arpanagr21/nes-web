package main

import (
	"context"
	"embed"
	"flag"
	"log/slog"
	"net"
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
	lanMode := flag.Bool("lan", false, "bind 0.0.0.0 and print local Wi-Fi URLs for offline LAN play")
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
		if *lanMode {
			bindAddr = "0.0.0.0"
		} else {
			bindAddr = "127.0.0.1"
		}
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
		if *lanMode || bindAddr == "0.0.0.0" {
			for _, u := range lanURLs(port) {
				slog.Info("LAN Wi-Fi URL (share with devices on same network)", "url", u)
			}
		}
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

func lanURLs(port string) []string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var urls []string
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() {
			continue
		}
		if v4 := ipNet.IP.To4(); v4 != nil {
			urls = append(urls, "http://"+v4.String()+":"+port)
		}
	}
	return urls
}
