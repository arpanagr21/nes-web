package actions

import (
	"context"
	"net/http"
	"strings"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/ratelimit"
	"github.com/arpanagr21/nes-web/pkg/response"
)

// NearbyRoomsAction returns discoverable rooms on the caller's same LAN / WAN network without exposing room tokens.
type NearbyRoomsAction struct {
	store      *repository.RoomStore
	trustProxy bool
}

func NewNearbyRoomsAction(store *repository.RoomStore, trustProxy bool) *NearbyRoomsAction {
	return &NearbyRoomsAction{store: store, trustProxy: trustProxy}
}

func (a *NearbyRoomsAction) Run(_ context.Context, networkKey string, altKeys ...string) (*dto.NearbyRoomsResponse, error) {
	scope := "wan"
	if networkKey == "lan" {
		scope = "lan"
	}
	return &dto.NearbyRoomsResponse{
		NetworkScope: scope,
		CallerHint:   maskNetworkHint(networkKey),
		Rooms:        a.store.ListNearby(networkKey, altKeys...),
	}, nil
}

func maskNetworkHint(key string) string {
	if key == "" || key == "lan" {
		return key
	}
	if i := strings.IndexByte(key, '.'); i > 0 {
		if j := strings.IndexByte(key[i+1:], '.'); j >= 0 {
			return key[:i+1+j] + ".*.*"
		}
	}
	if i := strings.IndexByte(key, ':'); i > 0 {
		return key[:i] + ":*"
	}
	return key
}

func (a *NearbyRoomsAction) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			response.Error(w, r, response.BadRequest("METHOD_NOT_ALLOWED", "Use GET"))
			return
		}
		netKey := repository.NetworkKey(ratelimit.ExtractClientIP(r, a.trustProxy))
		var altKeys []string
		if rawAlt := r.URL.Query().Get("alt"); rawAlt != "" {
			for _, part := range strings.Split(rawAlt, ",") {
				if len(altKeys) >= 4 {
					break
				}
				if k := repository.NetworkKey(part); k != "" && k != "lan" {
					altKeys = append(altKeys, k)
				}
			}
		}
		out, err := a.Run(r.Context(), netKey, altKeys...)
		response.Respond(w, r, out, err)
	}
}
