package netplay

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	MaxRooms           = 250
	MaxPlayersPerRoom  = 4
	MaxWSFrameBytes    = 32768 // 32 KB hard limit
	MaxMsgsPerSec      = 240   // 60 Hz + rollback burst headroom
	SendQueueSize      = 48
	ReadTimeout        = 25 * time.Second
	PingInterval       = 10 * time.Second
	SlotGracePeriod    = 25 * time.Second
	IdleRoomExpiration = 90 * time.Second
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
)

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

type Client struct {
	hub       *Hub
	room      *Room
	slot      int
	playerKey string
	ws        *WSConn
	send      chan []byte
	closeOnce sync.Once
}

func (c *Client) enqueue(msg []byte) bool {
	select {
	case c.send <- msg:
		return true
	default:
		// Slow consumer: drop client immediately to prevent RAM growth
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
	code          string
	token         string
	crc32         string
	fourScore     bool
	createdAt     time.Time
	lastActiveAt  time.Time
	authoritySlot int
	players       [MaxPlayersPerRoom]*Client
	reservedKeys  [MaxPlayersPerRoom]string
	reservedUntil [MaxPlayersPerRoom]time.Time
	checkpoint    []byte // Bounded <= 32 KB last state snapshot for full disconnect auto-heal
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
			r.authoritySlot = i
			return
		}
	}
	r.authoritySlot = 0
}

func (r *Room) broadcastRoomInfoLocked() {
	mask := r.playerMaskLocked()
	var fs byte
	if r.fourScore {
		fs = 1
	}
	auth := byte(r.authoritySlot)
	for i := 0; i < MaxPlayersPerRoom; i++ {
		cl := r.players[i]
		if cl == nil {
			continue
		}
		pkt := []byte{MsgRoomInfo, byte(i), mask, fs, auth}
		cl.enqueue(pkt)
	}
}

type Hub struct {
	mu             sync.RWMutex
	rooms          map[string]*Room
	createLimiter  *IPRateLimiter
	wsLimiter      *IPRateLimiter
	allowedOrigins map[string]struct{}
	trustProxy     bool
}

func NewHub(allowedOrigins []string, trustProxy bool) *Hub {
	origins := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		trimmed := strings.ToLower(strings.TrimSpace(o))
		if trimmed != "" {
			origins[trimmed] = struct{}{}
		}
	}
	h := &Hub{
		rooms:          make(map[string]*Room),
		createLimiter:  NewIPRateLimiter(5.0/60.0, 5, 10000),   // 5 rooms/min per IP
		wsLimiter:      NewIPRateLimiter(20.0/60.0, 12, 10000), // 20 reconnects/joins per min per IP
		allowedOrigins: origins,
		trustProxy:     trustProxy,
	}
	go h.reapIdleRooms()
	return h
}

func (h *Hub) reapIdleRooms() {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		now := time.Now()
		h.mu.Lock()
		for code, room := range h.rooms {
			room.mu.Lock()
			empty := room.playerMaskLocked() == 0
			stale := empty && now.Sub(room.lastActiveAt) > IdleRoomExpiration
			room.mu.Unlock()
			if stale {
				delete(h.rooms, code)
			}
		}
		h.mu.Unlock()
	}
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

func (h *Hub) HandleCreateRoom(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ip := ExtractClientIP(r, h.trustProxy)
	if !h.createLimiter.Allow(ip) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 512)
	var req struct {
		Crc32     string `json:"crc32"`
		FourScore bool   `json:"fourScore"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	crc := strings.ToLower(strings.TrimSpace(req.Crc32))
	if !isValidCrc32Hex(crc) {
		http.Error(w, "invalid crc32", http.StatusBadRequest)
		return
	}

	token, err := randomTokenHex(16)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	now := time.Now()
	h.mu.Lock()
	if len(h.rooms) >= MaxRooms {
		h.mu.Unlock()
		http.Error(w, "server room limit reached", http.StatusServiceUnavailable)
		return
	}

	var code string
	for tries := 0; tries < 8; tries++ {
		candidate, err := randomCode(4)
		if err != nil {
			h.mu.Unlock()
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		if _, exists := h.rooms[candidate]; !exists {
			code = candidate
			break
		}
	}
	if code == "" {
		h.mu.Unlock()
		http.Error(w, "unable to allocate room code", http.StatusServiceUnavailable)
		return
	}

	h.rooms[code] = &Room{
		code:         code,
		token:        token,
		crc32:        crc,
		fourScore:    req.FourScore,
		createdAt:    now,
		lastActiveAt: now,
	}
	h.mu.Unlock()

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code":       code,
		"token":      token,
		"crc32":      crc,
		"maxPlayers": MaxPlayersPerRoom,
	})
}

func (h *Hub) HandleWebSocket(w http.ResponseWriter, r *http.Request) {
	ip := ExtractClientIP(r, h.trustProxy)
	if !h.wsLimiter.Allow(ip) {
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	q := r.URL.Query()
	code := strings.ToUpper(strings.TrimSpace(q.Get("room")))
	token := strings.TrimSpace(q.Get("t"))
	crc := strings.ToLower(strings.TrimSpace(q.Get("crc")))
	playerKey := sanitizePlayerKey(q.Get("pk"))

	h.mu.RLock()
	room, exists := h.rooms[code]
	h.mu.RUnlock()
	if !exists {
		http.Error(w, "room not found", http.StatusNotFound)
		return
	}

	if subtle.ConstantTimeCompare([]byte(token), []byte(room.token)) != 1 {
		http.Error(w, "invalid room token", http.StatusForbidden)
		return
	}
	if crc != "" && crc != room.crc32 {
		http.Error(w, "rom crc32 mismatch", http.StatusConflict)
		return
	}

	ws, err := UpgradeWebSocket(w, r, h.allowedOrigins)
	if err != nil {
		return
	}

	client := &Client{
		hub:       h,
		room:      room,
		playerKey: playerKey,
		ws:        ws,
		send:      make(chan []byte, SendQueueSize),
	}

	now := time.Now()
	var staleOld *Client
	var authClient *Client
	var escrowCheckpoint []byte

	room.mu.Lock()
	assigned := -1

	// 1. Reclaim reserved/existing slot if reconnecting with matching playerKey
	if playerKey != "" {
		for i := 0; i < MaxPlayersPerRoom; i++ {
			if room.reservedKeys[i] == playerKey && (room.players[i] != nil || now.Before(room.reservedUntil[i])) {
				assigned = i
				if room.players[i] != nil {
					staleOld = room.players[i]
				}
				break
			}
		}
	}

	// 2. Otherwise take first free non-reserved slot
	if assigned == -1 {
		for i := 0; i < MaxPlayersPerRoom; i++ {
			if room.players[i] == nil && (room.reservedKeys[i] == "" || now.After(room.reservedUntil[i])) {
				assigned = i
				break
			}
		}
	}

	if assigned == -1 {
		room.mu.Unlock()
		_ = ws.Close()
		return
	}

	client.slot = assigned
	room.players[assigned] = client
	if playerKey != "" {
		room.reservedKeys[assigned] = playerKey
		room.reservedUntil[assigned] = now.Add(SlotGracePeriod)
	}
	room.lastActiveAt = now
	room.updateAuthorityLocked()
	room.broadcastRoomInfoLocked()

	if room.authoritySlot != assigned && room.players[room.authoritySlot] != nil {
		authClient = room.players[room.authoritySlot]
	} else if len(room.checkpoint) > 0 {
		escrowCheckpoint = make([]byte, len(room.checkpoint))
		copy(escrowCheckpoint, room.checkpoint)
	}
	room.mu.Unlock()

	if staleOld != nil {
		staleOld.close()
	}

	// Auto-heal: request live state from current authority, or restore from server checkpoint escrow
	if authClient != nil {
		authClient.enqueue([]byte{MsgResyncReq})
	} else if len(escrowCheckpoint) > 0 {
		client.enqueue(escrowCheckpoint)
	}

	go client.writePump()
	client.readPump()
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
				return
			}
		case <-ticker.C:
			if err := c.ws.WritePing(); err != nil {
				return
			}
		}
	}
}

func (c *Client) readPump() {
	defer func() {
		c.hub.removeClient(c)
		c.close()
	}()

	secStart := time.Now()
	msgCount := 0

	for {
		msg, err := c.ws.ReadBinary(MaxWSFrameBytes, ReadTimeout)
		if err != nil {
			return
		}

		now := time.Now()
		if now.Sub(secStart) >= time.Second {
			secStart = now
			msgCount = 0
		}
		msgCount++
		if msgCount > MaxMsgsPerSec {
			return
		}

		if len(msg) == 0 {
			continue
		}
		c.handleMessage(msg)
	}
}

func (c *Client) handleMessage(msg []byte) {
	msgType := msg[0]

	switch msgType {
	case MsgInput:
		if len(msg) != 7 {
			return
		}
		out := make([]byte, 7)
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
		isAuth := c.slot == c.room.authoritySlot
		c.room.mu.Unlock()
		if !isAuth {
			return
		}
		c.broadcastOthers(msg)

	case MsgStateSync:
		if len(msg) < 6 || len(msg) > MaxWSFrameBytes {
			return
		}
		c.room.mu.Lock()
		isAuth := c.slot == c.room.authoritySlot
		if isAuth {
			// Also update server checkpoint escrow in-place
			c.room.checkpoint = append(c.room.checkpoint[:0], msg...)
		}
		c.room.mu.Unlock()
		if !isAuth {
			return
		}
		c.broadcastOthers(msg)

	case MsgCheckpoint:
		if len(msg) < 6 || len(msg) > MaxWSFrameBytes {
			return
		}
		c.room.mu.Lock()
		if c.slot == c.room.authoritySlot {
			c.room.checkpoint = append(c.room.checkpoint[:0], msg...)
			c.room.checkpoint[0] = MsgStateSync
			c.room.lastActiveAt = time.Now()
		}
		c.room.mu.Unlock()

	case MsgFourScore:
		if len(msg) != 2 {
			return
		}
		c.room.mu.Lock()
		if c.slot == c.room.authoritySlot {
			c.room.fourScore = msg[1] != 0
			c.room.broadcastRoomInfoLocked()
		}
		c.room.mu.Unlock()

	case MsgReset:
		if len(msg) != 1 {
			return
		}
		c.room.mu.Lock()
		isAuth := c.slot == c.room.authoritySlot
		if isAuth {
			c.room.checkpoint = nil
		}
		c.room.mu.Unlock()
		if !isAuth {
			return
		}
		c.broadcastOthers(msg)

	case MsgResyncReq:
		if len(msg) != 1 {
			return
		}
		c.room.mu.Lock()
		auth := c.room.players[c.room.authoritySlot]
		c.room.mu.Unlock()
		if auth != nil && auth != c {
			auth.enqueue([]byte{MsgResyncReq})
		}
	}
}

func (c *Client) broadcastOthers(msg []byte) {
	c.room.mu.Lock()
	c.room.lastActiveAt = time.Now()
	for i := 0; i < MaxPlayersPerRoom; i++ {
		peer := c.room.players[i]
		if peer != nil && peer != c {
			peer.enqueue(msg)
		}
	}
	c.room.mu.Unlock()
}

func (h *Hub) removeClient(c *Client) {
	now := time.Now()
	c.room.mu.Lock()
	if c.slot >= 0 && c.slot < MaxPlayersPerRoom && c.room.players[c.slot] == c {
		c.room.players[c.slot] = nil
		if c.playerKey != "" {
			c.room.reservedKeys[c.slot] = c.playerKey
			c.room.reservedUntil[c.slot] = now.Add(SlotGracePeriod)
		}
		c.room.lastActiveAt = now
		c.room.updateAuthorityLocked()
	}
	mask := c.room.playerMaskLocked()
	if mask != 0 {
		c.room.broadcastRoomInfoLocked()
	}
	c.room.mu.Unlock()
}
