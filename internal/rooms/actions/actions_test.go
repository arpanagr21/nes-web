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

func TestSameNetworkDiscoveryAndJoinApprovalFlow(t *testing.T) {
	if repository.NetworkKey("192.168.1.42") != "lan" || repository.NetworkKey("127.0.0.1") != "lan" {
		t.Fatal("expected private/loopback IPs to normalize to lan scope")
	}
	if repository.NetworkKey("2401:4900:1c2a:9100::10") != repository.NetworkKey("2401:4900:1c2a:9100::99") {
		t.Fatal("expected IPv6 devices on same /64 prefix to share network key")
	}

	application := app.New(app.Config{})
	srv := httptest.NewServer(application.Handler)
	defer srv.Close()

	// 1. Host creates discoverable room via HTTP (same loopback -> "lan")
	createResp, err := http.Post(
		srv.URL+"/api/rooms",
		"application/json",
		bytes.NewBufferString(`{"crc32":"cafe1234","code":"LAN1","hostName":"ArpanMac","gameName":"Mario"}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer createResp.Body.Close()
	var created dto.CreateRoomResponse
	_ = json.NewDecoder(createResp.Body).Decode(&created)
	if !created.Discoverable {
		t.Fatal("expected created room to be discoverable on network")
	}

	// Host connects to WS so it appears active and receives MsgJoinReq
	wsURL := srv.URL + "/ws?room=" + created.Code + "&t=" + created.Token + "&crc=cafe1234&ht=" + created.HostToken + "&pk=hostkeylan111"
	c1, br1 := dialTestWS(t, wsURL)
	defer c1.Close()
	_ = readServerBinary(t, br1)

	// 2. Guest on same network scans GET /api/rooms/nearby
	nearResp, err := http.Get(srv.URL + "/api/rooms/nearby")
	if err != nil {
		t.Fatal(err)
	}
	defer nearResp.Body.Close()
	var near dto.NearbyRoomsResponse
	_ = json.NewDecoder(nearResp.Body).Decode(&near)
	if near.NetworkScope != "lan" || near.CallerHint != "lan" || len(near.Rooms) != 1 || near.Rooms[0].Code != "LAN1" {
		t.Fatalf("unexpected nearby response: %+v", near)
	}

	// Verify another public WAN IP does NOT see the room in Nearby list (privacy),
	// while still returning a masked caller hint
	wanResp, err := application.Rooms.Nearby.Run(context.Background(), "203.0.113.55")
	if err != nil || len(wanResp.Rooms) != 0 || wanResp.CallerHint != "203.0.*.*" {
		t.Fatalf("expected 0 rooms and masked hint for different network, got %+v", wanResp)
	}

	// Cross-IP friend (e.g. IPv6 or mobile data) requesting directly by 4-letter room code still works and still needs Host approval
	crossReq, err := application.Rooms.RequestJoin.Run(context.Background(), dto.RequestJoinRequest{
		Room:       "LAN1",
		PlayerName: "MobileFriend",
		Crc32:      "cafe1234",
		NetworkKey: "203.0.113.55",
	})
	if err != nil || crossReq.ID == "" {
		t.Fatalf("expected room-code join request from another network to queue for host approval, got err=%v", err)
	}
	_ = readServerBinary(t, br1) // drain MobileFriend notice from c1

	// Dual-stack IPv4 <-> IPv6 STUN altIP matching: IPv6 host + IPv4 altIP matches IPv4 scanner
	dualRoom, err := application.Rooms.Create.Run(context.Background(), dto.CreateRoomRequest{
		Crc32:      "cafe1234",
		Code:       "DUAL",
		NetworkKey: "2406:7400:12:34::",
		AltIPs:     []string{"49.204.10.22"},
	})
	if err != nil {
		t.Fatal(err)
	}
	cDual, brDual := dialTestWS(t, srv.URL+"/ws?room="+dualRoom.Code+"&t="+dualRoom.Token+"&crc=cafe1234&ht="+dualRoom.HostToken+"&pk=dualhost11111")
	defer cDual.Close()
	_ = readServerBinary(t, brDual)

	v4Scan, err := application.Rooms.Nearby.Run(context.Background(), "49.204.10.22")
	if err != nil || len(v4Scan.Rooms) != 1 || v4Scan.Rooms[0].Code != "DUAL" {
		t.Fatalf("expected IPv4 scanner to see IPv6 dual-stack host via AltIPs, got %+v", v4Scan)
	}
	v6ScanAlt, err := application.Rooms.Nearby.Run(context.Background(), "2001:db8:99::", "49.204.10.22")
	if err != nil || len(v6ScanAlt.Rooms) != 1 || v6ScanAlt.Rooms[0].Code != "DUAL" {
		t.Fatalf("expected altKey scanner to see DUAL room, got %+v", v6ScanAlt)
	}

	// 3. Guest sends join request -> Host receives MsgJoinReq immediately over WS
	reqResp, err := http.Post(
		srv.URL+"/api/rooms/request",
		"application/json",
		bytes.NewBufferString(`{"room":"LAN1","playerName":"PhoneGuest","crc32":"cafe1234"}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer reqResp.Body.Close()
	var reqOut dto.RequestJoinResponse
	_ = json.NewDecoder(reqResp.Body).Decode(&reqOut)

	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))
	noticePkt := readServerBinary(t, br1)
	if noticePkt[0] != repository.MsgJoinReq {
		t.Fatalf("expected MsgJoinReq (0x0d), got %x", noticePkt[0])
	}
	var notice dto.JoinRequestNotice
	_ = json.Unmarshal(noticePkt[1:], &notice)
	if notice.ID != reqOut.ID || notice.PlayerName != "PhoneGuest" {
		t.Fatalf("unexpected join notice: %+v", notice)
	}

	// Wrong secret cannot poll status
	badStatResp, _ := http.Get(srv.URL + "/api/rooms/request/status?room=LAN1&id=" + reqOut.ID + "&s=wrongsecret")
	_ = badStatResp.Body.Close()
	if badStatResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for bad secret, got %d", badStatResp.StatusCode)
	}

	// 4. Host accepts request -> Guest status returns approved + valid room token
	respBody, _ := json.Marshal(dto.RespondJoinRequest{
		Room:      "LAN1",
		ID:        reqOut.ID,
		HostToken: created.HostToken,
		Accept:    true,
	})
	actResp, err := http.Post(srv.URL+"/api/rooms/respond", "application/json", bytes.NewReader(respBody))
	if err != nil || actResp.StatusCode != http.StatusOK {
		t.Fatalf("expected respond 200, err=%v resp=%v", err, actResp)
	}
	_ = actResp.Body.Close()

	okStatResp, err := http.Get(srv.URL + "/api/rooms/request/status?room=LAN1&id=" + reqOut.ID + "&s=" + reqOut.Secret)
	if err != nil {
		t.Fatal(err)
	}
	defer okStatResp.Body.Close()
	var stat dto.JoinStatusResponse
	_ = json.NewDecoder(okStatResp.Body).Decode(&stat)
	if stat.Status != "approved" || stat.Token != created.Token {
		t.Fatalf("expected approved with token, got %+v", stat)
	}

	// 5. Guest with pending ROM requests ROM via MsgRomReq first, then receives MsgRomMeta before state sync
	cGuest, brGuest := dialTestWS(t, srv.URL+"/ws?room="+created.Code+"&t="+created.Token+"&crc=pending&pk=romguest11111")
	defer cGuest.Close()
	_ = readServerBinary(t, brGuest) // ROOM_INFO
	_ = c1.SetReadDeadline(time.Now().Add(2 * time.Second))

	writeClientMaskedBinary(t, cGuest, []byte{repository.MsgRomReq, 0})
	var gotReq []byte
	for tries := 0; tries < 5; tries++ {
		p := readServerBinary(t, br1)
		if p[0] == repository.MsgRomReq {
			gotReq = p
			break
		}
	}
	if len(gotReq) != 2 || gotReq[1] != 1 {
		t.Fatalf("expected MsgRomReq with slot=1 at host, got %v", gotReq)
	}

	meta := append([]byte{repository.MsgRomMeta, 1, 16, 0, 0, 0}, []byte("cafe1234Mario")...)
	writeClientMaskedBinary(t, c1, meta)
	_ = cGuest.SetReadDeadline(time.Now().Add(2 * time.Second))
	var gotMeta []byte
	for tries := 0; tries < 5; tries++ {
		p := readServerBinary(t, brGuest)
		if p[0] == repository.MsgRomMeta {
			gotMeta = p
			break
		}
	}
	if gotMeta == nil || string(gotMeta[6:]) != "cafe1234Mario" {
		t.Fatalf("guest did not receive MsgRomMeta: %v", gotMeta)
	}

	// 6. Guest who already had a different ROM loaded (e.g. MOJ MAZE) still upgrades WS cleanly so P2P/WS ROM streaming can swap ROMs
	cWrongRom, brWrongRom := dialTestWS(t, srv.URL+"/ws?room="+created.Code+"&t="+created.Token+"&crc=4958a683&pk=wrongromguest1")
	defer cWrongRom.Close()
	wrongInfo := readServerBinary(t, brWrongRom)
	if wrongInfo[0] != repository.MsgRoomInfo || string(wrongInfo[5:13]) != "cafe1234" {
		t.Fatalf("expected ROOM_INFO with host crc cafe1234 for guest with mismatched local ROM, got %v", wrongInfo)
	}

	// 7. Phone Controller mode stamps server-locked port (in host-playing mode: slot 1 -> P2 = port 1) even if client tries to spoof port 0
	writeClientMaskedBinary(t, cGuest, []byte{repository.MsgPadInput, (0 << 2) | 3, 0x81})
	var gotPad []byte
	for tries := 0; tries < 5; tries++ {
		p := readServerBinary(t, br1)
		if p[0] == repository.MsgPadInput {
			gotPad = p
			break
		}
	}
	if len(gotPad) != 3 || (gotPad[1]&0x03) != 1 || ((gotPad[1]>>2)&0x03) != 1 || gotPad[2] != 0x81 {
		t.Fatalf("expected MsgPadInput server-locked to slot=1 port=1 (P2) mask=0x81, got %v", gotPad)
	}

	// 8. Host can toggle Screen-Only TV mode (bit 1 of ROOM_INFO flags) live via MsgHostMode, locking Pad 1 -> P1 (port 0) & Pad 2 -> P2 (port 1)
	writeClientMaskedBinary(t, c1, []byte{repository.MsgHostMode, 1})
	var gotMode []byte
	for tries := 0; tries < 5; tries++ {
		p := readServerBinary(t, brGuest)
		if p[0] == repository.MsgRoomInfo && (p[3]&2) != 0 {
			gotMode = p
			break
		}
	}
	if gotMode == nil {
		t.Fatal("guest did not receive ROOM_INFO with tvOnly flag after MsgHostMode")
	}

	// Verify Pad 1 (slot 1) is now server-locked to P1 (port 0) even if spoofing port 2, and Pad 2 (slot 2) is locked to P2 (port 1) even if spoofing port 0
	writeClientMaskedBinary(t, cGuest, []byte{repository.MsgPadInput, (2 << 2) | 1, 0x08})
	writeClientMaskedBinary(t, cWrongRom, []byte{repository.MsgPadInput, (0 << 2) | 2, 0x80})
	var pad1, pad2 []byte
	for tries := 0; tries < 8 && (pad1 == nil || pad2 == nil); tries++ {
		p := readServerBinary(t, br1)
		if p[0] == repository.MsgPadInput {
			if (p[1] & 0x03) == 1 {
				pad1 = p
			} else if (p[1] & 0x03) == 2 {
				pad2 = p
			}
		}
	}
	if len(pad1) != 3 || ((pad1[1]>>2)&0x03) != 0 || pad1[2] != 0x08 {
		t.Fatalf("expected TV mode Pad 1 locked to port=0 (P1) mask=0x08, got %v", pad1)
	}
	if len(pad2) != 3 || ((pad2[1]>>2)&0x03) != 1 || pad2[2] != 0x80 {
		t.Fatalf("expected TV mode Pad 2 locked to port=1 (P2) mask=0x80, got %v", pad2)
	}

	// 9. Explicit MsgLeave from Pad 1 immediately releases slot 1 so a new Phone gets P1 (slot 1), not P2 (slot 2)
	writeClientMaskedBinary(t, cGuest, []byte{repository.MsgLeave})
	for tries := 0; tries < 5; tries++ {
		p := readServerBinary(t, br1)
		if p[0] == repository.MsgRoomInfo && (p[2]&2) == 0 {
			break
		}
	}
	cNewPad, brNewPad := dialTestWS(t, srv.URL+"/ws?room="+created.Code+"&t="+created.Token+"&crc=pending&pk=brandnewphone1")
	defer cNewPad.Close()
	newInfo := readServerBinary(t, brNewPad)
	if newInfo[0] != repository.MsgRoomInfo || newInfo[1] != 1 {
		t.Fatalf("expected brand new phone after Pad 1 left to get slot=1 (P1 in TV mode), got %v", newInfo)
	}
}
