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

// CreateRoomAction allocates a new 4-player netplay room with a random code and 128-bit secret token.
type CreateRoomAction struct {
	store      *repository.RoomStore
	trustProxy bool
}

func NewCreateRoomAction(store *repository.RoomStore, trustProxy bool) *CreateRoomAction {
	return &CreateRoomAction{store: store, trustProxy: trustProxy}
}

func (a *CreateRoomAction) Run(_ context.Context, in dto.CreateRoomRequest) (*dto.CreateRoomResponse, error) {
	crc := strings.ToLower(strings.TrimSpace(in.Crc32))
	if !isValidCrc32Hex(crc) {
		return nil, response.BadRequest("INVALID_CRC32", "crc32 must be 8 hex characters")
	}
	customCode := strings.ToUpper(strings.TrimSpace(in.Code))
	if customCode != "" && !isValidRoomCode(customCode) {
		return nil, response.BadRequest("INVALID_ROOM_CODE", "Room name must be 3-12 letters, digits, - or _")
	}
	discoverable := true
	if in.Discoverable != nil {
		discoverable = *in.Discoverable
	}
	var altKeys []string
	for i := 0; i < len(in.AltIPs) && i < 4; i++ {
		if k := repository.NetworkKey(in.AltIPs[i]); k != "" && k != "lan" {
			altKeys = append(altKeys, k)
		}
	}
	room, err := a.store.CreateWithNetwork(
		crc,
		customCode,
		in.FourScore,
		in.NetworkKey,
		altKeys,
		in.HostName,
		in.GameName,
		discoverable,
	)
	if err != nil {
		if errors.Is(err, repository.ErrRoomLimit) {
			return nil, response.ServiceUnavailable("ROOM_LIMIT", "Server room limit reached")
		}
		if errors.Is(err, repository.ErrRoomTaken) {
			return nil, response.Conflict("ROOM_TAKEN", "That room name is already active")
		}
		return nil, err
	}
	if in.TvOnly {
		room.SetTvOnly(true)
	}
	return &dto.CreateRoomResponse{
		Code:         room.Code,
		Token:        room.Token,
		HostToken:    room.HostToken,
		Crc32:        room.Crc32,
		MaxPlayers:   repository.MaxPlayersPerRoom,
		Discoverable: room.Discoverable,
		TvOnly:       in.TvOnly,
	}, nil
}

func (a *CreateRoomAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			response.Error(w, r, response.BadRequest("METHOD_NOT_ALLOWED", "Use POST"))
			return
		}
		var in dto.CreateRoomRequest
		if !response.BindJSON(w, r, &in, 1024) {
			return
		}
		in.NetworkKey = repository.NetworkKey(ratelimit.ExtractClientIP(r, a.trustProxy))
		out, err := a.Run(r.Context(), in)
		response.Respond(w, r, out, err)
	}
}

func isValidRoomCode(s string) bool {
	if len(s) < 3 || len(s) > 12 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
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
