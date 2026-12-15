package dto

type CreateRoomRequest struct {
	Crc32     string `json:"crc32"`
	Code      string `json:"code,omitempty"`
	FourScore bool   `json:"fourScore"`
}

type CreateRoomResponse struct {
	Code       string `json:"code"`
	Token      string `json:"token"`
	HostToken  string `json:"hostToken"`
	Crc32      string `json:"crc32"`
	MaxPlayers int    `json:"maxPlayers"`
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
