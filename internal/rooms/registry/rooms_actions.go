package registry

import (
	"github.com/arpanagr21/nes-web/internal/rooms/actions"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
)

// RoomsActions holds every action for the netplay rooms module.
type RoomsActions struct {
	Create      *actions.CreateRoomAction
	Join        *actions.JoinRoomAction
	Health      *actions.HealthAction
	Nearby      *actions.NearbyRoomsAction
	RequestJoin *actions.RequestJoinAction
	JoinStatus  *actions.JoinStatusAction
	RespondJoin *actions.RespondJoinAction
}

func NewRoomsActions(store *repository.RoomStore, allowedOrigins []string, trustProxy bool) *RoomsActions {
	return &RoomsActions{
		Create:      actions.NewCreateRoomAction(store, trustProxy),
		Join:        actions.NewJoinRoomAction(store, allowedOrigins),
		Health:      actions.NewHealthAction(store),
		Nearby:      actions.NewNearbyRoomsAction(store, trustProxy),
		RequestJoin: actions.NewRequestJoinAction(store, trustProxy),
		JoinStatus:  actions.NewJoinStatusAction(store),
		RespondJoin: actions.NewRespondJoinAction(store),
	}
}
