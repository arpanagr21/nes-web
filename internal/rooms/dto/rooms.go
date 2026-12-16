package dto

type CreateRoomRequest struct {
	Crc32        string   `json:"crc32"`
	Code         string   `json:"code,omitempty"`
	FourScore    bool     `json:"fourScore"`
	TvOnly       bool     `json:"tvOnly,omitempty"`
	Discoverable *bool    `json:"discoverable,omitempty"`
	HostName     string   `json:"hostName,omitempty"`
	GameName     string   `json:"gameName,omitempty"`
	AltIPs       []string `json:"altIps,omitempty"`
	NetworkKey   string   `json:"-"`
}

type CreateRoomResponse struct {
	Code         string `json:"code"`
	Token        string `json:"token"`
	HostToken    string `json:"hostToken"`
	Crc32        string `json:"crc32"`
	MaxPlayers   int    `json:"maxPlayers"`
	Discoverable bool   `json:"discoverable"`
	TvOnly       bool   `json:"tvOnly"`
}

type NearbyRoomItem struct {
	Code       string `json:"code"`
	HostName   string `json:"hostName"`
	GameName   string `json:"gameName"`
	Crc32      string `json:"crc32"`
	Players    int    `json:"players"`
	MaxPlayers int    `json:"maxPlayers"`
	FourScore  bool   `json:"fourScore"`
}

type NearbyRoomsResponse struct {
	NetworkScope string           `json:"networkScope"`
	CallerHint   string           `json:"callerHint,omitempty"`
	Rooms        []NearbyRoomItem `json:"rooms"`
}

type RequestJoinRequest struct {
	Room       string `json:"room"`
	PlayerName string `json:"playerName"`
	Crc32      string `json:"crc32"`
	NetworkKey string `json:"-"`
}

type RequestJoinResponse struct {
	ID        string `json:"id"`
	Secret    string `json:"secret"`
	Room      string `json:"room"`
	ExpiresIn int    `json:"expiresIn"`
}

type RespondJoinRequest struct {
	Room      string `json:"room"`
	ID        string `json:"id"`
	HostToken string `json:"hostToken"`
	Accept    bool   `json:"accept"`
}

type RespondJoinResponse struct {
	Status string `json:"status"`
}

type JoinStatusRequest struct {
	Room   string
	ID     string
	Secret string
}

type JoinStatusResponse struct {
	Status string `json:"status"`
	Code   string `json:"code,omitempty"`
	Token  string `json:"token,omitempty"`
	Crc32  string `json:"crc32,omitempty"`
}

type JoinRequestNotice struct {
	ID         string `json:"id"`
	PlayerName string `json:"playerName"`
	Crc32      string `json:"crc32"`
}

type JoinRoomRequest struct {
	Room      string
	Token     string
	HostToken string
	Crc32     string
	PlayerKey string
}

type HealthResponse struct {
	Status      string `json:"status"`
	ActiveRooms int    `json:"activeRooms"`
	MaxRooms    int    `json:"maxRooms"`
}
