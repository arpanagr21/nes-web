package actions

import (
	"context"
	"net/http"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/response"
)

// HealthAction reports server status and active room count.
type HealthAction struct {
	store *repository.RoomStore
}

func NewHealthAction(store *repository.RoomStore) *HealthAction {
	return &HealthAction{store: store}
}

func (a *HealthAction) Run(_ context.Context) (*dto.HealthResponse, error) {
	return &dto.HealthResponse{
		Status:      "ok",
		ActiveRooms: a.store.Count(),
		MaxRooms:    repository.MaxRooms,
	}, nil
}

func (a *HealthAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		out, err := a.Run(r.Context())
		response.Respond(w, r, out, err)
	}
}
