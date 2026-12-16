package actions

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/ratelimit"
	"github.com/arpanagr21/nes-web/pkg/response"
)

// RequestJoinAction creates a pending join request for a nearby room and notifies the host over WebSocket.
type RequestJoinAction struct {
	store      *repository.RoomStore
	trustProxy bool
}

func NewRequestJoinAction(store *repository.RoomStore, trustProxy bool) *RequestJoinAction {
	return &RequestJoinAction{store: store, trustProxy: trustProxy}
}

func (a *RequestJoinAction) Run(_ context.Context, in dto.RequestJoinRequest) (*dto.RequestJoinResponse, error) {
	roomCode := strings.ToUpper(strings.TrimSpace(in.Room))
	if roomCode == "" {
		return nil, response.BadRequest("INVALID_ROOM", "Missing room code")
	}
	crc := strings.ToLower(strings.TrimSpace(in.Crc32))
	if crc != "" && !isValidCrc32Hex(crc) {
		return nil, response.BadRequest("INVALID_CRC32", "crc32 must be 8 hex characters")
	}
	req, err := a.store.RequestJoin(roomCode, in.PlayerName, crc, in.NetworkKey)
	if err != nil {
		switch {
		case errors.Is(err, repository.ErrRoomNotFound):
			return nil, response.NotFound("Room does not exist")
		case errors.Is(err, repository.ErrWrongNetwork):
			return nil, response.Forbidden("Room is not discoverable on your network")
		case errors.Is(err, repository.ErrRoomFull):
			return nil, response.Conflict("ROOM_FULL", "Room already has 4 players")
		case errors.Is(err, repository.ErrJoinReqLimit):
			return nil, response.TooManyRequests(0)
		default:
			return nil, err
		}
	}
	return &dto.RequestJoinResponse{
		ID:        req.ID,
		Secret:    req.Secret,
		Room:      roomCode,
		ExpiresIn: int(repository.JoinRequestTTL.Seconds()),
	}, nil
}

func (a *RequestJoinAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			response.Error(w, r, response.BadRequest("METHOD_NOT_ALLOWED", "Use POST"))
			return
		}
		var in dto.RequestJoinRequest
		if !response.BindJSON(w, r, &in, 512) {
			return
		}
		in.NetworkKey = repository.NetworkKey(ratelimit.ExtractClientIP(r, a.trustProxy))
		out, err := a.Run(r.Context(), in)
		response.Respond(w, r, out, err)
	}
}
