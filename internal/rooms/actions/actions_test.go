package actions_test

import (
	"bufio"
	"bytes"
	"context"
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

	"github.com/arpanagr21/nes-web/internal/app"
	"github.com/arpanagr21/nes-web/internal/rooms/dto"
	"github.com/arpanagr21/nes-web/internal/rooms/repository"
	"github.com/arpanagr21/nes-web/pkg/response"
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

func TestActionsUnitAndRoomFlow(t *testing.T) {
	application := app.New(app.Config{})
	ctx := context.Background()

	// 1. Direct Action Run() calls (without HTTP)
	if _, err := application.Rooms.Create.Run(ctx, dto.CreateRoomRequest{Crc32: "bad"}); err == nil {
		t.Fatal("expected invalid crc32 error")
	} else if appErr, ok := response.AsAppError(err); !ok || appErr.Code != "INVALID_CRC32" {
		t.Fatalf("expected INVALID_CRC32 AppError, got %v", err)
	}

	created, err := application.Rooms.Create.Run(ctx, dto.CreateRoomRequest{Crc32: "deadbeef", Code: "moj1", FourScore: true})
	if err != nil || created.Code != "MOJ1" {
		t.Fatalf("expected custom room MOJ1, got %+v err=%v", created, err)
	}
	if _, err := application.Rooms.Create.Run(ctx, dto.CreateRoomRequest{Crc32: "deadbeef", Code: "MOJ1"}); err == nil {
		t.Fatal("expected ROOM_TAKEN conflict error")
	} else if appErr, ok := response.AsAppError(err); !ok || appErr.Code != "ROOM_TAKEN" {
		t.Fatalf("expected ROOM_TAKEN, got %v", err)
	}
	health, err := application.Rooms.Health.Run(ctx)
	if err != nil || health.ActiveRooms != 1 {
		t.Fatalf("unexpected health output: %+v err=%v", health, err)
	}

	if _, err := application.Rooms.Join.Run(ctx, dto.JoinRoomRequest{Room: created.Code, Token: "wrong", Crc32: "deadbeef"}); err == nil {
		t.Fatal("expected forbidden error for wrong token")
	}

	// 2. Full HTTP + WebSocket test through app.Handler
	srv := httptest.NewServer(application.Handler)
	defer srv.Close()

	resp, err := http.Post(srv.URL+"/api/rooms", "application/json", bytes.NewBufferString(`{"crc32":"cafe1234","fourScore":true}`))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var httpRoom dto.CreateRoomResponse
	if err := json.NewDecoder(resp.Body).Decode(&httpRoom); err != nil {
		t.Fatal(err)
	}

	wsBase := srv.URL + "/ws?room=" + httpRoom.Code + "&t=" + httpRoom.Token + "&crc=cafe1234"
	c1, br1 := dialTestWS(t, wsBase+"&ht="+httpRoom.HostToken+"&pk=playeronekey1")
	defer c1.Close()
	info1 := readServerBinary(t, br1)
	if info1[0] != repository.MsgRoomInfo || info1[1] != 0 || info1[3] != 1 || info1[4] != 0 {
		t.Fatalf("unexpected P1 room info: %v", info1)
	}

	c2, br2 := dialTestWS(t, wsBase+"&pk=playertwokey2")
	defer c2.Close()
	info2 := readServerBinary(t, br2)
	if info2[0] != repository.MsgRoomInfo || info2[1] != 1 {
		t.Fatalf("expected guest to get slot 1, got %v", info2)
	}

	// Spoof check: P2 sends slot 0, server enforces slot 1
	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))
	writeClientMaskedBinary(t, c2, []byte{repository.MsgInput, 0, 10, 0, 0, 0, 0x81})
	gotInput := false
	for tries := 0; tries < 5; tries++ {
		pkt := readServerBinary(t, br1)
		if pkt[0] == repository.MsgInput {
			if pkt[1] != 1 || pkt[6] != 0x81 {
				t.Fatalf("expected slot 1 and buttons 0x81, got %v", pkt)
			}
			gotInput = true
			break
		}
	}
	if !gotInput {
		t.Fatal("P1 did not receive P2 input")
	}

	// Disconnect P1 -> P2 promoted to authoritySlot 1 -> P1 reclaims slot 0
	_ = c1.Close()
	_ = c2.SetReadDeadline(time.Now().Add(2 * time.Second))
	promoted := false
	for tries := 0; tries < 5; tries++ {
		pkt := readServerBinary(t, br2)
		if pkt[0] == repository.MsgRoomInfo && pkt[4] == 1 {
			promoted = true
			break
		}
	}
	if !promoted {
		t.Fatal("P2 not promoted to authoritySlot 1")
	}

	c1b, br1b := dialTestWS(t, wsBase+"&ht="+httpRoom.HostToken+"&pk=playeronekey1")
	defer c1b.Close()
	_ = c1b.SetReadDeadline(time.Now().Add(2 * time.Second))
	info1b := readServerBinary(t, br1b)
	if info1b[0] != repository.MsgRoomInfo || info1b[1] != 0 {
		t.Fatalf("expected P1 to reclaim slot 0, got %v", info1b)
	}
}

func TestMsgSignalAnd10ByteInputRelay(t *testing.T) {
	application := app.New(app.Config{})
	room, err := application.Rooms.Create.Run(context.Background(), dto.CreateRoomRequest{Crc32: "beef5678"})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(application.Handler)
	defer srv.Close()

	wsBase := srv.URL + "/ws?room=" + room.Code + "&t=" + room.Token + "&crc=beef5678"
	c1, br1 := dialTestWS(t, wsBase+"&ht="+room.HostToken+"&pk=sigone111111")
	defer c1.Close()
	_ = readServerBinary(t, br1)

	c2, br2 := dialTestWS(t, wsBase+"&pk=sigtwo222222")
	defer c2.Close()
	_ = readServerBinary(t, br2)

	// Drain initial peer join broadcast on c1
	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))
	_ = readServerBinary(t, br1)

	// 1. P1 sends MsgSignal targeting slot 1 with spoofed sender byte 3
	sigPayload := append([]byte{repository.MsgSignal, 3, 1}, []byte(`{"sdp":{"type":"offer"}}`)...)
	writeClientMaskedBinary(t, c1, sigPayload)

	_ = c2.SetReadDeadline(time.Now().Add(2 * time.Second))
	got := readServerBinary(t, br2)
	if got[0] != repository.MsgSignal || got[1] != 0 || got[2] != 1 {
		t.Fatalf("expected [MsgSignal, 0, 1, ...], got %v", got)
	}
	if string(got[3:]) != `{"sdp":{"type":"offer"}}` {
		t.Fatalf("unexpected signal payload: %q", string(got[3:]))
	}

	// 2. P1 sends 10B redundant MsgInput; P2 must receive exact 10B packet
	writeClientMaskedBinary(t, c1, []byte{repository.MsgInput, 9, 5, 0, 0, 0, 0x01, 0x02, 0x03, 0x04})
	gotIn := readServerBinary(t, br2)
	if len(gotIn) != 10 || gotIn[0] != repository.MsgInput || gotIn[1] != 0 || gotIn[6] != 0x01 || gotIn[9] != 0x04 {
		t.Fatalf("expected 10B MsgInput from slot 0, got %v", gotIn)
	}
}
