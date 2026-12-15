package routes

import (
	"net/http"

	"github.com/arpanagr21/nes-web/internal/rooms/registry"
)

// RegisterRoomsRoutes wires room creation, WebSocket join, and health endpoints.
func RegisterRoomsRoutes(
	mux *http.ServeMux,
	a *registry.RoomsActions,
	createLimit func(http.HandlerFunc) http.HandlerFunc,
	wsLimit func(http.HandlerFunc) http.HandlerFunc,
) {
	mux.HandleFunc("/healthz", a.Health.Handler())
	mux.HandleFunc("/api/rooms", createLimit(a.Create.Handler()))
	mux.HandleFunc("/ws", wsLimit(a.Join.Handler()))
}
