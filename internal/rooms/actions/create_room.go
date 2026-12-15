package actions

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/response"
)

// CreateRoomAction allocates a new 4-player netplay room with a random code and 128-bit secret token.
type CreateRoomAction struct {
	store *repository.RoomStore
}

func NewCreateRoomAction(store *repository.RoomStore) *CreateRoomAction {
	return &CreateRoomAction{store: store}
}

func (a *CreateRoomAction) Run(_ context.Context, in dto.CreateRoomRequest) (*dto.CreateRoomResponse, error) {
	crc := strings.ToLower(strings.TrimSpace(in.Crc32))
	if !isValidCrc32Hex(crc) {
		return nil, response.BadRequest("INVALID_CRC32", "crc32 must be 8 hex characters")
	}
	room, err := a.store.Create(crc, in.FourScore)
	if err != nil {
		if errors.Is(err, repository.ErrRoomLimit) {
			return nil, response.ServiceUnavailable("ROOM_LIMIT", "Server room limit reached")
		}
		return nil, err
	}
	return &dto.CreateRoomResponse{
		Code:       room.Code,
		Token:      room.Token,
		Crc32:      room.Crc32,
		MaxPlayers: repository.MaxPlayersPerRoom,
	}, nil
}

func (a *CreateRoomAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			response.Error(w, r, response.BadRequest("METHOD_NOT_ALLOWED", "Use POST"))
			return
		}
		var in dto.CreateRoomRequest
		if !response.BindJSON(w, r, &in, 512) {
			return
		}
		out, err := a.Run(r.Context(), in)
		response.Respond(w, r, out, err)
	}
}

func isValidCrc32Hex(s string) bool {
	if len(s) != 8 {
		return false
	}
	for i := 0; i < 8; i++ {
		c := s[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return false
		}
	}
	return true
}
