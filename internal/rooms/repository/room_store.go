package repository

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/pkg/ws"
)

const (
	MaxRooms           = 250
	MaxPlayersPerRoom  = 4
	MaxWSFrameBytes    = 32768
	MaxMsgsPerSec      = 2000 // Supports 120Hz+ displays + rollback catch-up bursts
	SendQueueSize      = 512  // ~8.5s buffer at 60fps so brief tab pauses never drop
	ReadTimeout        = 45 * time.Second
	PingInterval       = 10 * time.Second
	SlotGracePeriod    = 5 * time.Second
	IdleRoomExpiration = 120 * time.Second
)

const (
	MsgInput      byte = 0x01
	MsgHash       byte = 0x02
	MsgStateSync  byte = 0x03
	MsgRoomInfo   byte = 0x04
	MsgPing       byte = 0x05
	MsgPong       byte = 0x06
	MsgFourScore  byte = 0x07
	MsgReset      byte = 0x08
	MsgResyncReq  byte = 0x09
	MsgCheckpoint byte = 0x0A
	MsgSignal     byte = 0x0B
	MsgJoinReq    byte = 0x0D
	MsgRomReq     byte = 0x0E
	MsgRomMeta    byte = 0x0F
	MsgRomChunk   byte = 0x10
	MsgPadInput   byte = 0x11
	MsgHostMode   byte = 0x12
	MsgLeave      byte = 0x13
	MsgHostDiag   byte = 0x14
)

const (
	codeAlphabet           = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	MaxJoinRequestsPerRoom = 8
	JoinRequestTTL         = 30 * time.Second
)

var (
	ErrRoomLimit       = errors.New("server room limit reached")
	ErrRoomTaken       = errors.New("room code already in use")
	ErrRoomNotFound    = errors.New("room not found")
	ErrBadToken        = errors.New("invalid room token")
	ErrBadHostToken    = errors.New("invalid host token")
	ErrCrcMismatch     = errors.New("rom crc32 mismatch")
	ErrRoomFull        = errors.New("room is full")
	ErrWrongNetwork    = errors.New("room is not on your network")
	ErrJoinReqNotFound = errors.New("join request not found")
	ErrJoinReqLimit    = errors.New("too many pending join requests")
)

type JoinRequest struct {
	ID         string
	Secret     string
	PlayerName string
	Crc32      string
	Status     string // "pending" | "approved" | "denied"
	CreatedAt  time.Time
	ExpiresAt  time.Time
}

type Client struct {
	store          *RoomStore
	room           *Room
	slot           int
	playerKey      string
	ws             *ws.Conn
	send           chan []byte
	closeOnce      sync.Once
	lastLoggedMask byte
	hasLoggedPad   bool
}

func (c *Client) enqueue(msg []byte) bool {
	select {
	case c.send <- msg:
		return true
	default:
		slog.Warn("ws send queue full, closing", "room", c.room.Code, "slot", c.slot, "queueLen", len(c.send))
		c.close()
		return false
	}
}

func (c *Client) close() {
	c.closeOnce.Do(func() {
		_ = c.ws.Close()
		close(c.send)
	})
}

type Room struct {
	mu            sync.Mutex
	Code          string
	Token         string
	HostToken     string
	Crc32         string
	FourScore     bool
	TvOnly        bool
	NetworkKey    string
	NetworkKeys   map[string]bool
	HostName      string
	GameName      string
	Discoverable  bool
	CreatedAt     time.Time
	LastActiveAt  time.Time
	AuthoritySlot int
	players       [MaxPlayersPerRoom]*Client
	reservedKeys  [MaxPlayersPerRoom]string
	reservedUntil [MaxPlayersPerRoom]time.Time
	checkpoint    []byte
	joinRequests  map[string]*JoinRequest
}

func (r *Room) playerMaskLocked() byte {
	var mask byte
	for i := 0; i < MaxPlayersPerRoom; i++ {
		if r.players[i] != nil {
			mask |= 1 << i
		}
	}
	return mask
}

func (r *Room) updateAuthorityLocked() {
	for i := 0; i < MaxPlayersPerRoom; i++ {
		if r.players[i] != nil {
			r.AuthoritySlot = i
			return
		}
	}
	r.AuthoritySlot = 0
}

func (r *Room) SetTvOnly(v bool) {
	r.mu.Lock()
	r.TvOnly = v
	r.mu.Unlock()
}

func (r *Room) lockedPadPortLocked(slot int) int {
	if slot <= 0 {
		return 0
	}
	if r.TvOnly {
		return (slot - 1) & 0x03
	}
	return slot & 0x03
}

func (r *Room) broadcastRoomInfoLocked() {
	mask := r.playerMaskLocked()
	var fs byte
	if r.FourScore {
		fs |= 1
	}
	if r.TvOnly {
		fs |= 2
	}
	auth := byte(r.AuthoritySlot)
	pkt := make([]byte, 5+len(r.Crc32))
	pkt[0] = MsgRoomInfo
	pkt[2] = mask
	pkt[3] = fs
	pkt[4] = auth
	copy(pkt[5:], r.Crc32)
	for i := 0; i < MaxPlayersPerRoom; i++ {
		cl := r.players[i]
		if cl == nil {
			continue
		}
		out := make([]byte, len(pkt))
		copy(out, pkt)
		out[1] = byte(i)
		cl.enqueue(out)
	}
}

type RoomStore struct {
	mu    sync.RWMutex
	rooms map[string]*Room
}

func NewRoomStore() *RoomStore {
	s := &RoomStore{
		rooms: make(map[string]*Room),
	}
	go s.reapIdleRooms()
	return s
}

func (s *RoomStore) Count() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.rooms)
}

func (s *RoomStore) Create(crc string, customCode string, fourScore bool) (*Room, error) {
	return s.CreateWithNetwork(crc, customCode, fourScore, "", nil, "", "", false)
}

func (s *RoomStore) CreateWithNetwork(crc, customCode string, fourScore bool, networkKey string, altKeys []string, hostName, gameName string, discoverable bool) (*Room, error) {
	token, err := randomTokenHex(16)
	if err != nil {
		return nil, err
	}
	hostToken, err := randomTokenHex(16)
	if err != nil {
		return nil, err
	}
	now := time.Now()

	netKeys := make(map[string]bool, 4)
	if networkKey != "" {
		netKeys[networkKey] = true
	}
	for _, ak := range altKeys {
		if ak != "" && ak != "lan" {
			netKeys[ak] = true
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if len(s.rooms) >= MaxRooms {
		return nil, ErrRoomLimit
	}

	code := strings.ToUpper(strings.TrimSpace(customCode))
	if code != "" {
		if _, exists := s.rooms[code]; exists {
			return nil, ErrRoomTaken
		}
	} else {
		for tries := 0; tries < 8; tries++ {
			candidate, err := randomCode(4)
			if err != nil {
				return nil, err
			}
			if _, exists := s.rooms[candidate]; !exists {
				code = candidate
				break
			}
		}
	}
	if code == "" {
		return nil, ErrRoomLimit
	}

	room := &Room{
		Code:         code,
		Token:        token,
		HostToken:    hostToken,
		Crc32:        crc,
		FourScore:    fourScore,
		NetworkKey:   networkKey,
		NetworkKeys:  netKeys,
		HostName:     sanitizeLabel(hostName, "Player 1", 24),
		GameName:     sanitizeLabel(gameName, "NES ROM", 36),
		Discoverable: discoverable && len(netKeys) > 0,
		CreatedAt:    now,
		LastActiveAt: now,
		joinRequests: make(map[string]*JoinRequest),
	}
	s.rooms[code] = room
	return room, nil
}

// NetworkKey maps same-WiFi / local-LAN peers to "lan", or groups public WAN peers by IPv4 or IPv6 /64.
func NetworkKey(ipStr string) string {
	ip := net.ParseIP(strings.TrimSpace(ipStr))
	if ip == nil {
		return ""
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() {
		return "lan"
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return ip.Mask(net.CIDRMask(64, 128)).String()
}

func (s *RoomStore) ListNearby(networkKey string, altKeys ...string) []dto.NearbyRoomItem {
	lookup := make([]string, 0, 1+len(altKeys))
	if networkKey != "" {
		lookup = append(lookup, networkKey)
	}
	for _, ak := range altKeys {
		if ak != "" && ak != "lan" {
			lookup = append(lookup, ak)
		}
	}
	if len(lookup) == 0 {
		return []dto.NearbyRoomItem{}
	}

	s.mu.RLock()
	candidates := make([]*Room, 0, len(s.rooms))
	for _, r := range s.rooms {
		candidates = append(candidates, r)
	}
	s.mu.RUnlock()

	out := make([]dto.NearbyRoomItem, 0)
	for _, r := range candidates {
		r.mu.Lock()
		matched := false
		if r.Discoverable {
			for _, k := range lookup {
				if r.NetworkKeys[k] || r.NetworkKey == k {
					matched = true
					break
				}
			}
		}
		if matched {
			count := 0
			for i := 0; i < MaxPlayersPerRoom; i++ {
				if r.players[i] != nil {
					count++
				}
			}
			if count > 0 {
				out = append(out, dto.NearbyRoomItem{
					Code:       r.Code,
					HostName:   r.HostName,
					GameName:   r.GameName,
					Crc32:      r.Crc32,
					Players:    count,
					MaxPlayers: MaxPlayersPerRoom,
					FourScore:  r.FourScore,
				})
			}
		}
		r.mu.Unlock()
	}
	return out
}

func (s *RoomStore) RequestJoin(code, playerName, crc, networkKey string) (*JoinRequest, error) {
	s.mu.RLock()
	room, exists := s.rooms[strings.ToUpper(strings.TrimSpace(code))]
	s.mu.RUnlock()
	if !exists {
		return nil, ErrRoomNotFound
	}

	reqID, err := randomTokenHex(6)
	if err != nil {
		return nil, err
	}
	secret, err := randomTokenHex(16)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	cleanName := sanitizeLabel(playerName, "Guest", 24)
	cleanCrc := strings.ToLower(strings.TrimSpace(crc))

	room.mu.Lock()
	if !room.Discoverable {
		room.mu.Unlock()
		return nil, ErrWrongNetwork
	}
	count := 0
	for i := 0; i < MaxPlayersPerRoom; i++ {
		if room.players[i] != nil {
			count++
		}
	}
	if count >= MaxPlayersPerRoom {
		room.mu.Unlock()
		return nil, ErrRoomFull
	}
	if room.joinRequests == nil {
		room.joinRequests = make(map[string]*JoinRequest)
	}
	pendingCount := 0
	for k, existing := range room.joinRequests {
		if now.After(existing.ExpiresAt) {
			delete(room.joinRequests, k)
			continue
		}
		if existing.Status == "pending" {
			pendingCount++
		}
	}
	if pendingCount >= MaxJoinRequestsPerRoom {
		room.mu.Unlock()
		return nil, ErrJoinReqLimit
	}

	req := &JoinRequest{
		ID:         reqID,
		Secret:     secret,
		PlayerName: cleanName,
		Crc32:      cleanCrc,
		Status:     "pending",
		CreatedAt:  now,
		ExpiresAt:  now.Add(JoinRequestTTL),
	}
	room.joinRequests[reqID] = req
	auth := room.players[room.AuthoritySlot]
	room.mu.Unlock()

	if auth != nil {
		payload, err := json.Marshal(dto.JoinRequestNotice{
			ID:         req.ID,
			PlayerName: req.PlayerName,
			Crc32:      req.Crc32,
		})
		if err == nil {
			pkt := make([]byte, 1+len(payload))
			pkt[0] = MsgJoinReq
			copy(pkt[1:], payload)
			auth.enqueue(pkt)
		}
	}
	return req, nil
}

func (s *RoomStore) RespondJoin(code, reqID, hostToken string, accept bool) error {
	s.mu.RLock()
	room, exists := s.rooms[strings.ToUpper(strings.TrimSpace(code))]
	s.mu.RUnlock()
	if !exists {
		return ErrRoomNotFound
	}
	if subtle.ConstantTimeCompare([]byte(hostToken), []byte(room.HostToken)) != 1 {
		return ErrBadHostToken
	}

	now := time.Now()
	room.mu.Lock()
	defer room.mu.Unlock()
	req, ok := room.joinRequests[strings.TrimSpace(reqID)]
	if !ok || now.After(req.ExpiresAt) {
		delete(room.joinRequests, reqID)
		return ErrJoinReqNotFound
	}
	if accept {
		req.Status = "approved"
	} else {
		req.Status = "denied"
	}
	return nil
}

func (s *RoomStore) CheckJoinStatus(code, reqID, secret string) (*dto.JoinStatusResponse, error) {
	s.mu.RLock()
	room, exists := s.rooms[strings.ToUpper(strings.TrimSpace(code))]
	s.mu.RUnlock()
	if !exists {
		return nil, ErrRoomNotFound
	}

	now := time.Now()
	room.mu.Lock()
	defer room.mu.Unlock()
	req, ok := room.joinRequests[strings.TrimSpace(reqID)]
	if !ok {
		return nil, ErrJoinReqNotFound
	}
	if subtle.ConstantTimeCompare([]byte(secret), []byte(req.Secret)) != 1 {
		return nil, ErrBadToken
	}
	if now.After(req.ExpiresAt) {
		delete(room.joinRequests, reqID)
		return &dto.JoinStatusResponse{Status: "expired"}, nil
	}
	resp := &dto.JoinStatusResponse{
		Status: req.Status,
		Code:   room.Code,
		Crc32:  room.Crc32,
	}
	if req.Status == "approved" {
		resp.Token = room.Token
	}
	return resp, nil
}

func (s *RoomStore) ValidateJoin(code, token, _ string) (*Room, error) {
	s.mu.RLock()
	room, exists := s.rooms[strings.ToUpper(strings.TrimSpace(code))]
	s.mu.RUnlock()
	if !exists {
		return nil, ErrRoomNotFound
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(room.Token)) != 1 {
		return nil, ErrBadToken
	}
	// Clients whose local/default ROM differs from room.Crc32 connect and auto-stream the Host ROM over P2P/WS.
	return room, nil
}

func (s *RoomStore) ServeClient(room *Room, conn *ws.Conn, rawPlayerKey, hostToken string, hasMatchingRom bool) {
	playerKey := sanitizePlayerKey(rawPlayerKey)
	isHost := hostToken != "" && subtle.ConstantTimeCompare([]byte(hostToken), []byte(room.HostToken)) == 1
	client := &Client{
		store:     s,
		room:      room,
		playerKey: playerKey,
		ws:        conn,
		send:      make(chan []byte, SendQueueSize),
	}

	now := time.Now()
	var staleOld *Client
	var authClient *Client
	var escrowCheckpoint []byte

	room.mu.Lock()
	assigned := -1

	if isHost {
		// Host ALWAYS owns Slot 0 (P1)
		assigned = 0
		if room.players[0] != nil {
			staleOld = room.players[0]
		}
	} else {
		// If no guests/pads are currently connected at all, clear stale guest reservations so first joining pad always gets P1
		anyGuestOnline := false
		for i := 1; i < MaxPlayersPerRoom; i++ {
			if room.players[i] != nil {
				anyGuestOnline = true
				break
			}
		}
		if !anyGuestOnline {
			for i := 1; i < MaxPlayersPerRoom; i++ {
				room.reservedKeys[i] = ""
				room.reservedUntil[i] = time.Time{}
			}
		}

		// Guests ONLY use Slots 1..3 (P2..P4), never Slot 0 (P1)
		if playerKey != "" {
			for i := 1; i < MaxPlayersPerRoom; i++ {
				if room.reservedKeys[i] == playerKey && (room.players[i] != nil || now.Before(room.reservedUntil[i])) {
					assigned = i
					if room.players[i] != nil {
						staleOld = room.players[i]
					}
					break
				}
			}
		}
		if assigned == -1 {
			for i := 1; i < MaxPlayersPerRoom; i++ {
				if room.players[i] == nil && (room.reservedKeys[i] == "" || now.After(room.reservedUntil[i])) {
					assigned = i
					break
				}
			}
		}
	}
	if assigned == -1 {
		room.mu.Unlock()
		_ = conn.Close()
		return
	}

	client.slot = assigned
	room.players[assigned] = client
	if playerKey != "" {
		room.reservedKeys[assigned] = playerKey
		room.reservedUntil[assigned] = now.Add(SlotGracePeriod)
	}
	room.LastActiveAt = now
	room.updateAuthorityLocked()
	room.broadcastRoomInfoLocked()

	if hasMatchingRom {
		if room.AuthoritySlot != assigned && room.players[room.AuthoritySlot] != nil {
			authClient = room.players[room.AuthoritySlot]
		} else if len(room.checkpoint) > 0 {
			escrowCheckpoint = make([]byte, len(room.checkpoint))
			copy(escrowCheckpoint, room.checkpoint)
		}
	}
	room.mu.Unlock()

	slog.Info("ws client joined", "room", room.Code, "slot", assigned, "pk", playerKey, "isHost", isHost, "tvOnly", room.TvOnly, "lockedPort", room.lockedPadPortLocked(assigned), "replacedOld", staleOld != nil)

	if staleOld != nil {
		slog.Info("ws closing superseded connection", "room", room.Code, "slot", assigned, "pk", playerKey)
		staleOld.close()
	}
	if authClient != nil {
		authClient.enqueue([]byte{MsgResyncReq})
	} else if len(escrowCheckpoint) > 0 {
		client.enqueue(escrowCheckpoint)
	}

	go client.writePump()
	client.readPump()
}

func (s *RoomStore) reapIdleRooms() {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		now := time.Now()
		s.mu.Lock()
		for code, room := range s.rooms {
			room.mu.Lock()
			empty := room.playerMaskLocked() == 0
			stale := empty && now.Sub(room.LastActiveAt) > IdleRoomExpiration
			room.mu.Unlock()
			if stale {
				delete(s.rooms, code)
			}
		}
		s.mu.Unlock()
	}
}

func (c *Client) writePump() {
	ticker := time.NewTicker(PingInterval)
	defer func() {
		ticker.Stop()
		c.close()
	}()
	for {
		select {
		case msg, ok := <-c.send:
			if !ok {
				return
			}
			if err := c.ws.WriteBinary(msg); err != nil {
				slog.Warn("ws writeBinary error", "room", c.room.Code, "slot", c.slot, "bytes", len(msg), "err", err)
				return
			}
		case <-ticker.C:
			if err := c.ws.WritePing(); err != nil {
				slog.Warn("ws writePing error", "room", c.room.Code, "slot", c.slot, "err", err)
				return
			}
		}
	}
}

func (c *Client) readPump() {
	defer func() {
		c.remove()
		c.close()
	}()

	secStart := time.Now()
	msgCount := 0

	for {
		msg, err := c.ws.ReadBinary(MaxWSFrameBytes, ReadTimeout)
		if err != nil {
			slog.Info("ws read closed", "room", c.room.Code, "slot", c.slot, "err", err)
			return
		}
		now := time.Now()
		if now.Sub(secStart) >= time.Second {
			secStart = now
			msgCount = 0
		}
		msgCount++
		if msgCount > MaxMsgsPerSec {
			slog.Warn("ws rate limit exceeded", "room", c.room.Code, "slot", c.slot, "msgsPerSec", msgCount)
			return
		}
		if len(msg) > 0 {
			c.handleMessage(msg)
		}
	}
}

func (c *Client) handleMessage(msg []byte) {
	switch msg[0] {
	case MsgInput:
		if len(msg) != 7 && len(msg) != 10 {
			return
		}
		out := make([]byte, len(msg))
		copy(out, msg)
		out[1] = byte(c.slot)
		c.broadcastOthers(out)

	case MsgPing:
		if len(msg) != 9 {
			return
		}
		pong := make([]byte, 9)
		copy(pong, msg)
		pong[0] = MsgPong
		c.enqueue(pong)

	case MsgHash:
		if len(msg) != 9 {
			return
		}
		c.room.mu.Lock()
		isAuth := c.slot == c.room.AuthoritySlot
		c.room.mu.Unlock()
		if isAuth {
			c.broadcastOthers(msg)
		}

	case MsgStateSync:
		if len(msg) < 6 || len(msg) > MaxWSFrameBytes {
			return
		}
		c.room.mu.Lock()
		isAuth := c.slot == c.room.AuthoritySlot
		if isAuth {
			c.room.checkpoint = append(c.room.checkpoint[:0], msg...)
		}
		c.room.mu.Unlock()
		if isAuth {
			c.broadcastOthers(msg)
		}

	case MsgCheckpoint:
		if len(msg) < 6 || len(msg) > MaxWSFrameBytes {
			return
		}
		c.room.mu.Lock()
		if c.slot == c.room.AuthoritySlot {
			c.room.checkpoint = append(c.room.checkpoint[:0], msg...)
			c.room.checkpoint[0] = MsgStateSync
			c.room.LastActiveAt = time.Now()
		}
		c.room.mu.Unlock()

	case MsgFourScore:
		if len(msg) != 2 {
			return
		}
		c.room.mu.Lock()
		if c.slot == c.room.AuthoritySlot {
			c.room.FourScore = msg[1] != 0
			c.room.broadcastRoomInfoLocked()
		}
		c.room.mu.Unlock()

	case MsgHostMode:
		if len(msg) != 2 {
			return
		}
		c.room.mu.Lock()
		if c.slot == c.room.AuthoritySlot {
			c.room.TvOnly = msg[1] != 0
			c.room.broadcastRoomInfoLocked()
		}
		c.room.mu.Unlock()

	case MsgReset:
		if len(msg) != 1 {
			return
		}
		c.room.mu.Lock()
		isAuth := c.slot == c.room.AuthoritySlot
		if isAuth {
			c.room.checkpoint = nil
		}
		c.room.mu.Unlock()
		if isAuth {
			c.broadcastOthers(msg)
		}

	case MsgResyncReq:
		if len(msg) != 1 {
			return
		}
		c.room.mu.Lock()
		auth := c.room.players[c.room.AuthoritySlot]
		c.room.mu.Unlock()
		if auth != nil && auth != c {
			auth.enqueue([]byte{MsgResyncReq})
		}

	case MsgSignal:
		// [0x0B][fromSlot][toSlot][json SDP/ICE <= 8KB]
		if len(msg) < 4 || len(msg) > 8192 {
			return
		}
		toSlot := int(msg[2])
		if toSlot < 0 || toSlot >= MaxPlayersPerRoom || toSlot == c.slot {
			return
		}
		out := make([]byte, len(msg))
		copy(out, msg)
		out[1] = byte(c.slot)
		c.room.mu.Lock()
		target := c.room.players[toSlot]
		c.room.mu.Unlock()
		if target != nil {
			target.enqueue(out)
		}

	case MsgRomReq:
		// [0x0E][fromSlot] -> forwarded to room authority
		if len(msg) < 1 || len(msg) > 2 {
			return
		}
		c.room.mu.Lock()
		auth := c.room.players[c.room.AuthoritySlot]
		c.room.mu.Unlock()
		if auth != nil && auth != c {
			auth.enqueue([]byte{MsgRomReq, byte(c.slot)})
		}

	case MsgRomMeta, MsgRomChunk:
		// [0x0F/0x10][toSlot][...] -> ephemeral P2P fallback relay from authority only (never persisted)
		if len(msg) < 6 || len(msg) > MaxWSFrameBytes {
			return
		}
		toSlot := int(msg[1])
		if toSlot < 0 || toSlot >= MaxPlayersPerRoom || toSlot == c.slot {
			return
		}
		c.room.mu.Lock()
		isAuth := c.slot == c.room.AuthoritySlot
		target := c.room.players[toSlot]
		c.room.mu.Unlock()
		if isAuth && target != nil {
			out := make([]byte, len(msg))
			copy(out, msg)
			target.enqueue(out)
		}

	case MsgPadInput:
		// [0x11][(lockedPort<<2)|senderSlot][mask] -> server enforces locked port per slot so no client can switch/hijack another player
		if len(msg) != 3 {
			return
		}
		c.room.mu.Lock()
		lockedPort := c.room.lockedPadPortLocked(c.slot)
		tvOnly := c.room.TvOnly
		auth := c.room.players[c.room.AuthoritySlot]
		c.room.mu.Unlock()
		if !c.hasLoggedPad || c.lastLoggedMask != msg[2] {
			c.hasLoggedPad = true
			c.lastLoggedMask = msg[2]
			slog.Info("ws pad input", "room", c.room.Code, "slot", c.slot, "lockedPort", lockedPort, "tvOnly", tvOnly, "mask", msg[2], "hasAuth", auth != nil && auth != c)
		}
		if auth != nil && auth != c {
			auth.enqueue([]byte{MsgPadInput, byte((lockedPort&0x03)<<2) | byte(c.slot&0x03), msg[2]})
		}

	case MsgLeave:
		// Client explicitly clicked Leave / X: release its slot reservation immediately so next player can take P1
		c.room.mu.Lock()
		if c.slot >= 0 && c.slot < MaxPlayersPerRoom {
			c.room.reservedKeys[c.slot] = ""
			c.room.reservedUntil[c.slot] = time.Time{}
		}
		c.playerKey = ""
		c.room.mu.Unlock()
		c.close()

	case MsgHostDiag:
		// [0x14][frame u32][hash u32][c1][c2][flags: bit0=running, bit1=paused, bit2=tvMode]
		if len(msg) != 12 {
			return
		}
		frame := uint32(msg[1]) | uint32(msg[2])<<8 | uint32(msg[3])<<16 | uint32(msg[4])<<24
		hash := uint32(msg[5]) | uint32(msg[6])<<8 | uint32(msg[7])<<16 | uint32(msg[8])<<24
		slog.Info("ws host diag", "room", c.room.Code, "slot", c.slot, "frame", frame, "hash", hash, "c1", msg[9], "c2", msg[10], "running", (msg[11]&1) != 0, "paused", (msg[11]&2) != 0, "tvMode", (msg[11]&4) != 0)
	}
}

func (c *Client) broadcastOthers(msg []byte) {
	c.room.mu.Lock()
	c.room.LastActiveAt = time.Now()
	for i := 0; i < MaxPlayersPerRoom; i++ {
		peer := c.room.players[i]
		if peer != nil && peer != c {
			peer.enqueue(msg)
		}
	}
	c.room.mu.Unlock()
}

func (c *Client) remove() {
	now := time.Now()
	c.room.mu.Lock()
	if c.slot >= 0 && c.slot < MaxPlayersPerRoom && c.room.players[c.slot] == c {
		c.room.players[c.slot] = nil
		if c.playerKey != "" {
			c.room.reservedKeys[c.slot] = c.playerKey
			c.room.reservedUntil[c.slot] = now.Add(SlotGracePeriod)
		}
		c.room.LastActiveAt = now
		c.room.updateAuthorityLocked()
	}
	mask := c.room.playerMaskLocked()
	if mask != 0 {
		c.room.broadcastRoomInfoLocked()
	}
	c.room.mu.Unlock()
}

func randomCode(length int) (string, error) {
	b := make([]byte, length)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	out := make([]byte, length)
	for i := range out {
		out[i] = codeAlphabet[int(b[i])%len(codeAlphabet)]
	}
	return string(out), nil
}

func randomTokenHex(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func sanitizePlayerKey(s string) string {
	s = strings.TrimSpace(s)
	if len(s) < 8 || len(s) > 64 {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_'
		if !ok {
			return ""
		}
	}
	return s
}

func sanitizeLabel(s, fallback string, maxLen int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return fallback
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s) && len(out) < maxLen; i++ {
		c := s[i]
		if c >= 0x20 && c <= 0x7e {
			out = append(out, c)
		}
	}
	res := strings.TrimSpace(string(out))
	if res == "" {
		return fallback
	}
	return res
}
