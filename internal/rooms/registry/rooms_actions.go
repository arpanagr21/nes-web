package registry

import (
	"github.com/arpanagr21/nes-web/internal/rooms/actions"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
)

// RoomsActions holds every action for the netplay rooms module.
type RoomsActions struct {
	Create *actions.CreateRoomAction
	Join   *actions.JoinRoomAction
	Health *actions.HealthAction
}

func NewRoomsActions(store *repository.RoomStore, allowedOrigins []string) *RoomsActions {
	return &RoomsActions{
		Create: actions.NewCreateRoomAction(store),
		Join:   actions.NewJoinRoomAction(store, allowedOrigins),
		Health: actions.NewHealthAction(store),
	}
}
