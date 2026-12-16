package actions

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/response"
	"github.com/arpanagr21/nes-web/pkg/ws"
)

// JoinRoomAction validates room code, secret token, and ROM CRC32, then upgrades to binary WebSocket.
type JoinRoomAction struct {
	store          *repository.RoomStore
	allowedOrigins map[string]struct{}
}

func NewJoinRoomAction(store *repository.RoomStore, allowedOrigins []string) *JoinRoomAction {
	origins := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		trimmed := strings.ToLower(strings.TrimSpace(o))
		if trimmed != "" {
			origins[trimmed] = struct{}{}
		}
	}
	return &JoinRoomAction{
		store:          store,
		allowedOrigins: origins,
	}
}

func (a *JoinRoomAction) Run(_ context.Context, in dto.JoinRoomRequest) (*repository.Room, error) {
	room, err := a.store.ValidateJoin(in.Room, in.Token, strings.ToLower(strings.TrimSpace(in.Crc32)))
	if err != nil {
		switch {
		case errors.Is(err, repository.ErrRoomNotFound):
			return nil, response.NotFound("Room not found")
		case errors.Is(err, repository.ErrBadToken):
			return nil, response.Forbidden("Invalid room token")
		case errors.Is(err, repository.ErrCrcMismatch):
			return nil, response.Conflict("CRC_MISMATCH", "Loaded ROM does not match room ROM")
		default:
			return nil, err
		}
	}
	return room, nil
}

func (a *JoinRoomAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		in := dto.JoinRoomRequest{
			Room:      q.Get("room"),
			Token:     q.Get("t"),
			HostToken: q.Get("ht"),
			Crc32:     q.Get("crc"),
			PlayerKey: q.Get("pk"),
		}
		room, err := a.Run(r.Context(), in)
		if err != nil {
			response.Error(w, r, err)
			return
		}
		conn, err := ws.Upgrade(w, r, a.allowedOrigins)
		if err != nil {
			return
		}
		hasRom := strings.EqualFold(strings.TrimSpace(in.Crc32), room.Crc32)
		a.store.ServeClient(room, conn, in.PlayerKey, in.HostToken, hasRom)
	}
}
