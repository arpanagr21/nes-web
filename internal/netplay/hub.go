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
	IdleRoomExpiration = 90 * time.Second
)

const (
	MsgInput     byte = 0x01
	MsgHash      byte = 0x02
	MsgStateSync byte = 0x03
	MsgRoomInfo  byte = 0x04
	MsgPing      byte = 0x05
	MsgPong      byte = 0x06
	MsgFourScore byte = 0x07
	MsgReset     byte = 0x08
	MsgResyncReq byte = 0x09
)

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

type Client struct {
	hub       *Hub
	room      *Room
	slot      int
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
	mu        sync.Mutex
	code      string
	token     string
	crc32     string
	fourScore bool
	createdAt time.Time
	players   [MaxPlayersPerRoom]*Client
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

func (r *Room) broadcastRoomInfoLocked() {
	mask := r.playerMaskLocked()
	var fs byte
	if r.fourScore {
		fs = 1
	}
	for i := 0; i < MaxPlayersPerRoom; i++ {
		cl := r.players[i]
		if cl == nil {
			continue
		}
		pkt := []byte{MsgRoomInfo, byte(i), mask, fs}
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
		createLimiter:  NewIPRateLimiter(5.0/60.0, 5, 10000),  // 5 rooms/min per IP
		wsLimiter:      NewIPRateLimiter(12.0/60.0, 8, 10000), // 12 joins/min per IP
		allowedOrigins: origins,
		trustProxy:     trustProxy,
	}
	go h.reapIdleRooms()
	return h
}

func (h *Hub) reapIdleRooms() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		now := time.Now()
		h.mu.Lock()
		for code, room := range h.rooms {
			room.mu.Lock()
			empty := room.playerMaskLocked() == 0
			stale := empty && now.Sub(room.createdAt) > IdleRoomExpiration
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
		code:      code,
		token:     token,
		crc32:     crc,
		fourScore: req.FourScore,
		createdAt: time.Now(),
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
		hub:  h,
		room: room,
		ws:   ws,
		send: make(chan []byte, SendQueueSize),
	}

	room.mu.Lock()
	assigned := -1
	for i := 0; i < MaxPlayersPerRoom; i++ {
		if room.players[i] == nil {
			assigned = i
			room.players[i] = client
			break
		}
	}
	if assigned == -1 {
		room.mu.Unlock()
		_ = ws.Close()
		return
	}
	client.slot = assigned
	room.broadcastRoomInfoLocked()
	host := room.players[0]
	room.mu.Unlock()

	// Ask host to sync state if a guest joins mid-session
	if assigned > 0 && host != nil {
		host.enqueue([]byte{MsgResyncReq})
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
			// Flooding client: disconnect immediately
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
		// Never trust client-claimed slot; enforce authenticated slot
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
		if c.slot != 0 || len(msg) != 9 {
			return
		}
		c.broadcastOthers(msg)

	case MsgStateSync:
		if c.slot != 0 || len(msg) < 6 || len(msg) > MaxWSFrameBytes {
			return
		}
		c.broadcastOthers(msg)

	case MsgFourScore:
		if c.slot != 0 || len(msg) != 2 {
			return
		}
		c.room.mu.Lock()
		c.room.fourScore = msg[1] != 0
		c.room.broadcastRoomInfoLocked()
		c.room.mu.Unlock()

	case MsgReset:
		if c.slot != 0 || len(msg) != 1 {
			return
		}
		c.broadcastOthers(msg)

	case MsgResyncReq:
		if c.slot == 0 || len(msg) != 1 {
			return
		}
		c.room.mu.Lock()
		host := c.room.players[0]
		c.room.mu.Unlock()
		if host != nil {
			host.enqueue([]byte{MsgResyncReq})
		}
	}
}

func (c *Client) broadcastOthers(msg []byte) {
	c.room.mu.Lock()
	for i := 0; i < MaxPlayersPerRoom; i++ {
		peer := c.room.players[i]
		if peer != nil && peer != c {
			peer.enqueue(msg)
		}
	}
	c.room.mu.Unlock()
}

func (h *Hub) removeClient(c *Client) {
	c.room.mu.Lock()
	if c.slot >= 0 && c.slot < MaxPlayersPerRoom && c.room.players[c.slot] == c {
		c.room.players[c.slot] = nil
	}
	mask := c.room.playerMaskLocked()
	if mask != 0 {
		c.room.broadcastRoomInfoLocked()
	}
	c.room.mu.Unlock()

	if mask == 0 {
		h.mu.Lock()
		if cur, ok := h.rooms[c.room.code]; ok && cur == c.room {
			cur.mu.Lock()
			stillEmpty := cur.playerMaskLocked() == 0
			cur.mu.Unlock()
			if stillEmpty {
				delete(h.rooms, c.room.code)
			}
		}
		h.mu.Unlock()
	}
}
