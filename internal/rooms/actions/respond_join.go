package actions

import (
	"context"
	"errors"
	"net/http"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/response"
)

// RespondJoinAction lets a room host approve or deny a pending join request using hostToken.
type RespondJoinAction struct {
	store *repository.RoomStore
}

func NewRespondJoinAction(store *repository.RoomStore) *RespondJoinAction {
	return &RespondJoinAction{store: store}
}

func (a *RespondJoinAction) Run(_ context.Context, in dto.RespondJoinRequest) (*dto.RespondJoinResponse, error) {
	if in.Room == "" || in.ID == "" || in.HostToken == "" {
		return nil, response.BadRequest("MISSING_PARAMS", "Missing room, id, or hostToken")
	}
	err := a.store.RespondJoin(in.Room, in.ID, in.HostToken, in.Accept)
	if err != nil {
		switch {
		case errors.Is(err, repository.ErrRoomNotFound):
			return nil, response.NotFound("Room does not exist")
		case errors.Is(err, repository.ErrBadHostToken):
			return nil, response.Forbidden("Only room host can respond to join requests")
		case errors.Is(err, repository.ErrJoinReqNotFound):
			return nil, response.NotFound("Join request expired or not found")
		default:
			return nil, err
		}
	}
	status := "denied"
	if in.Accept {
		status = "approved"
	}
	return &dto.RespondJoinResponse{Status: status}, nil
}

func (a *RespondJoinAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			response.Error(w, r, response.BadRequest("METHOD_NOT_ALLOWED", "Use POST"))
			return
		}
		var in dto.RespondJoinRequest
		if !response.BindJSON(w, r, &in, 512) {
			return
		}
		out, err := a.Run(r.Context(), in)
		response.Respond(w, r, out, err)
	}
}
