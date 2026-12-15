package netplay

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func dialTestWS(t *testing.T, urlStr string) (*net.TCPConn, *bufio.Reader) {
	t.Helper()
	stripped := strings.TrimPrefix(urlStr, "http://")
	slash := strings.Index(stripped, "/")
	host := stripped[:slash]
	path := stripped[slash:]

	addr, err := net.ResolveTCPAddr("tcp", host)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.DialTCP("tcp", nil, addr)
	if err != nil {
		t.Fatal(err)
	}

	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	key := base64.StdEncoding.EncodeToString(keyBytes[:])

	req := "GET " + path + " HTTP/1.1\r\n" +
		"Host: " + host + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Version: 13\r\n" +
		"Sec-WebSocket-Key: " + key + "\r\n\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}

	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("expected 101 switching protocols, got %q (err=%v)", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	return conn, br
}

func writeClientMaskedBinary(t *testing.T, conn net.Conn, payload []byte) {
	t.Helper()
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	var hdr [2]byte
	hdr[0] = 0x82
	hdr[1] = 0x80 | byte(len(payload))
	if len(payload) >= 126 {
		t.Fatalf("helper only supports <126 bytes")
	}
	if _, err := conn.Write(hdr[:]); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write(mask[:]); err != nil {
		t.Fatal(err)
	}
	masked := make([]byte, len(payload))
	for i := range payload {
		masked[i] = payload[i] ^ mask[i&3]
	}
	if _, err := conn.Write(masked); err != nil {
		t.Fatal(err)
	}
}

func readServerBinary(t *testing.T, br *bufio.Reader) []byte {
	t.Helper()
	var hdr [2]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		t.Fatal(err)
	}
	ln := int(hdr[1] & 0x7f)
	if ln == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(br, ext[:]); err != nil {
			t.Fatal(err)
		}
		ln = int(binary.BigEndian.Uint16(ext[:]))
	}
	buf := make([]byte, ln)
	if _, err := io.ReadFull(br, buf); err != nil {
		t.Fatal(err)
	}
	return buf
}

func TestHub4PlayerRoomSecurityAndSlotEnforcement(t *testing.T) {
	hub := NewHub(nil, false)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/rooms", hub.HandleCreateRoom)
	mux.HandleFunc("/ws", hub.HandleWebSocket)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	resp, err := http.Post(srv.URL+"/api/rooms", "application/json", bytes.NewBufferString(`{"crc32":"deadbeef","fourScore":true}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var created struct {
		Code  string `json:"code"`
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}

	// Reject wrong token
	badResp, err := http.Get(srv.URL + "/ws?room=" + created.Code + "&t=wrong&crc=deadbeef")
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for bad token, got %d", badResp.StatusCode)
	}

	// Connect P1 and P2 with player keys
	wsBase := srv.URL + "/ws?room=" + created.Code + "&t=" + created.Token + "&crc=deadbeef"
	c1, br1 := dialTestWS(t, wsBase+"&pk=playeronekey1")
	defer c1.Close()
	info1 := readServerBinary(t, br1)
	if info1[0] != MsgRoomInfo || info1[1] != 0 || info1[3] != 1 || info1[4] != 0 {
		t.Fatalf("unexpected P1 room info: %v", info1)
	}

	c2, br2 := dialTestWS(t, wsBase+"&pk=playertwokey2")
	defer c2.Close()
	_ = readServerBinary(t, br2)

	// P2 tries to spoof slot 0 in MsgInput; server must overwrite byte 1 with slot 1
	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))
	writeClientMaskedBinary(t, c2, []byte{MsgInput, 0, 10, 0, 0, 0, 0x81})

	gotInput := false
	for tries := 0; tries < 5; tries++ {
		pkt := readServerBinary(t, br1)
		if pkt[0] == MsgInput {
			if pkt[1] != 1 || pkt[6] != 0x81 {
				t.Fatalf("expected server-enforced slot 1 and buttons 0x81, got %v", pkt)
			}
			gotInput = true
			break
		}
	}
	if !gotInput {
		t.Fatal("P1 never received P2 input packet")
	}

	// P1 uploads a checkpoint, then disconnects -> P2 becomes authority, and P1 reclaims slot 0!
	writeClientMaskedBinary(t, c1, []byte{MsgCheckpoint, 5, 0, 0, 0, 0x4e, 0x53, 0x01, 0x99})
	time.Sleep(30 * time.Millisecond)
	_ = c1.Close()

	// P2 should receive RoomInfo promoting authoritySlot to 1
	_ = c2.SetReadDeadline(time.Now().Add(2 * time.Second))
	promoted := false
	for tries := 0; tries < 5; tries++ {
		pkt := readServerBinary(t, br2)
		if pkt[0] == MsgRoomInfo && pkt[4] == 1 {
			promoted = true
			break
		}
	}
	if !promoted {
		t.Fatal("P2 was not promoted to authoritySlot=1 after P1 disconnect")
	}

	// P1 reconnects with pk=playeronekey1 -> reclaims slot 0 and receives MsgResyncReq at P2
	c1b, br1b := dialTestWS(t, wsBase+"&pk=playeronekey1")
	defer c1b.Close()
	_ = c1b.SetReadDeadline(time.Now().Add(2 * time.Second))
	info1b := readServerBinary(t, br1b)
	if info1b[0] != MsgRoomInfo || info1b[1] != 0 {
		t.Fatalf("expected P1 to reclaim slot 0, got %v", info1b)
	}
}
