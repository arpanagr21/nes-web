package actions

import (
	"context"
	"errors"
	"net/http"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/response"
)

// JoinStatusAction lets the requester check whether their join request was approved and retrieve the room token.
type JoinStatusAction struct {
	store *repository.RoomStore
}

func NewJoinStatusAction(store *repository.RoomStore) *JoinStatusAction {
	return &JoinStatusAction{store: store}
}

func (a *JoinStatusAction) Run(_ context.Context, in dto.JoinStatusRequest) (*dto.JoinStatusResponse, error) {
	if in.Room == "" || in.ID == "" || in.Secret == "" {
		return nil, response.BadRequest("MISSING_PARAMS", "Missing room, id, or s")
	}
	out, err := a.store.CheckJoinStatus(in.Room, in.ID, in.Secret)
	if err != nil {
		switch {
		case errors.Is(err, repository.ErrRoomNotFound):
			return nil, response.NotFound("Room does not exist")
		case errors.Is(err, repository.ErrBadToken):
			return nil, response.Forbidden("Invalid request secret")
		case errors.Is(err, repository.ErrJoinReqNotFound):
			return nil, response.NotFound("Join request not found")
		default:
			return nil, err
		}
	}
	return out, nil
}

func (a *JoinStatusAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			response.Error(w, r, response.BadRequest("METHOD_NOT_ALLOWED", "Use GET"))
			return
		}
		q := r.URL.Query()
		out, err := a.Run(r.Context(), dto.JoinStatusRequest{
			Room:   q.Get("room"),
			ID:     q.Get("id"),
			Secret: q.Get("s"),
		})
		response.Respond(w, r, out, err)
	}
}
