package ws

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	opCont   = 0x0
	opText   = 0x1
	opBinary = 0x2
	opClose  = 0x8
	opPing   = 0x9
	opPong   = 0xA
)

var (
	ErrFrameTooLarge = errors.New("websocket frame exceeds read limit")
	ErrUnmasked      = errors.New("client websocket frame must be masked")
)

type Conn struct {
	conn    net.Conn
	br      *bufio.Reader
	writeMu sync.Mutex
	closed  bool
}

// CheckSameOrigin prevents Cross-Site WebSocket Hijacking (CSWSH).
func CheckSameOrigin(r *http.Request, allowedOrigins map[string]struct{}) bool {
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	_, ok := allowedOrigins[strings.ToLower(origin)]
	return ok
}

func Upgrade(w http.ResponseWriter, r *http.Request, allowedOrigins map[string]struct{}) (*Conn, error) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return nil, errors.New("method not allowed")
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") ||
		!headerContainsToken(r.Header.Get("Connection"), "upgrade") ||
		r.Header.Get("Sec-WebSocket-Version") != "13" {
		http.Error(w, "bad websocket upgrade", http.StatusBadRequest)
		return nil, errors.New("bad websocket upgrade")
	}
	if !CheckSameOrigin(r, allowedOrigins) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return nil, errors.New("forbidden origin")
	}

	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing websocket key", http.StatusBadRequest)
		return nil, errors.New("missing websocket key")
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return nil, errors.New("hijacking unsupported")
	}

	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.SetNoDelay(true)
	}

	sum := sha1.Sum([]byte(key + wsGUID))
	accept := base64.StdEncoding.EncodeToString(sum[:])

	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"

	_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if _, err := rw.WriteString(resp); err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := rw.Flush(); err != nil {
		_ = conn.Close()
		return nil, err
	}

	return &Conn{
		conn: conn,
		br:   rw.Reader,
	}, nil
}

func headerContainsToken(headerVal, token string) bool {
	for _, part := range strings.Split(headerVal, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

func (c *Conn) Close() error {
	c.writeMu.Lock()
	if !c.closed {
		c.closed = true
		_ = c.writeFrameLocked(opClose, nil)
	}
	c.writeMu.Unlock()
	return c.conn.Close()
}

func (c *Conn) WriteBinary(payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return net.ErrClosed
	}
	return c.writeFrameLocked(opBinary, payload)
}

func (c *Conn) WritePing() error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed {
		return net.ErrClosed
	}
	return c.writeFrameLocked(opPing, nil)
}

func (c *Conn) writeFrameLocked(opcode byte, payload []byte) error {
	_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	n := len(payload)
	if n <= 125 {
		var frame [127]byte
		frame[0] = 0x80 | (opcode & 0x0f)
		frame[1] = byte(n)
		if n > 0 {
			copy(frame[2:], payload)
		}
		_, err := c.conn.Write(frame[:2+n])
		return err
	}

	var header [10]byte
	header[0] = 0x80 | (opcode & 0x0f)
	hLen := 2
	if n <= 65535 {
		header[1] = 126
		binary.BigEndian.PutUint16(header[2:4], uint16(n))
		hLen = 4
	} else {
		header[1] = 127
		binary.BigEndian.PutUint64(header[2:10], uint64(n))
		hLen = 10
	}
	if _, err := c.conn.Write(header[:hLen]); err != nil {
		return err
	}
	if _, err := c.conn.Write(payload); err != nil {
		return err
	}
	return nil
}

// ReadBinary reads the next binary message, enforcing maxBytes and client masking.
func (c *Conn) ReadBinary(maxBytes int, readTimeout time.Duration) ([]byte, error) {
	var assembled []byte

	for {
		_ = c.conn.SetReadDeadline(time.Now().Add(readTimeout))
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return nil, err
		}

		fin := (hdr[0] & 0x80) != 0
		opcode := hdr[0] & 0x0f
		masked := (hdr[1] & 0x80) != 0
		if !masked {
			return nil, ErrUnmasked
		}

		payloadLen := uint64(hdr[1] & 0x7f)
		if payloadLen == 126 {
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			payloadLen = uint64(binary.BigEndian.Uint16(ext[:]))
		} else if payloadLen == 127 {
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return nil, err
			}
			payloadLen = binary.BigEndian.Uint64(ext[:])
		}

		if payloadLen > uint64(maxBytes) || uint64(len(assembled))+payloadLen > uint64(maxBytes) {
			return nil, ErrFrameTooLarge
		}

		var maskKey [4]byte
		if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
			return nil, err
		}

		buf := make([]byte, payloadLen)
		if payloadLen > 0 {
			if _, err := io.ReadFull(c.br, buf); err != nil {
				return nil, err
			}
			for i := range buf {
				buf[i] ^= maskKey[i&3]
			}
		}

		switch opcode {
		case opClose:
			return nil, io.EOF
		case opPing:
			c.writeMu.Lock()
			if !c.closed {
				_ = c.writeFrameLocked(opPong, buf)
			}
			c.writeMu.Unlock()
			continue
		case opPong:
			continue
		case opText:
			if fin {
				continue
			}
			return nil, errors.New("unexpected text frame")
		case opBinary, opCont:
			if assembled == nil && fin {
				return buf, nil
			}
			assembled = append(assembled, buf...)
			if fin {
				return assembled, nil
			}
		default:
			return nil, errors.New("unsupported websocket opcode")
		}
	}
}
