package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestUpstreamConnectTimeout(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"": 5 * time.Second, "250": 250 * time.Millisecond, "8200": 8200 * time.Millisecond,
		"0": 5 * time.Second, "invalid": 5 * time.Second, "2147000001": 5 * time.Second,
	} {
		t.Setenv("OPENCLAW_BROWSER_UPSTREAM_CONNECT_MS", value)
		if got := upstreamConnectTimeout(); got != want {
			t.Errorf("upstream timeout for %q = %v; want %v", value, got, want)
		}
	}
}

func TestSourceNetwork(t *testing.T) {
	for input, want := range map[string]string{
		"192.0.2.33":                 "192.0.2.33/32",
		"192.0.2.33/24":              "192.0.2.0/24",
		"192.0.2.33/024":             "192.0.2.0/24",
		"2001:db8::42/64":            "2001:db8::/64",
		"192.0.2.33/255.255.255.0":   "192.0.2.0/24",
		"192.0.2.33/0.0.0.255":       "192.0.2.0/24",
		"192.0.2.33/0.0.0.0":         "0.0.0.0/0",
		"192.0.2.33/255.255.255.255": "192.0.2.33/32",
	} {
		got, err := sourceNetwork(input)
		if err != nil || got.String() != want {
			t.Errorf("sourceNetwork(%q) = %v, %v; want %s", input, got, err, want)
		}
	}
	if _, err := sourceNetwork("192.0.2.33/255.0.255.0"); err == nil {
		t.Error("accepted a non-contiguous mask")
	}
}

func listenLoopback(t *testing.T) *net.TCPListener {
	t.Helper()
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	return listener
}

func connectViewer(t *testing.T, viewer *net.TCPListener, backend string) (context.Context, *websocket.Conn) {
	t.Helper()
	server := newViewerServer(backend)
	if server.ReadHeaderTimeout != 3*time.Second {
		t.Fatalf("viewer handshake deadline = %v; want 3s", server.ReadHeaderTimeout)
	}
	go server.Serve(viewer)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	client, _, err := websocket.Dial(ctx, "ws://"+viewer.Addr().String()+"/websockify", &websocket.DialOptions{
		HTTPHeader:   http.Header{"Cookie": {"openclaw_observer_fixture=ui-state"}},
		Subprotocols: []string{"binary"},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { client.CloseNow() })
	return ctx, client
}

func openViewerFixture(t *testing.T) (context.Context, *websocket.Conn, net.Conn) {
	t.Helper()
	viewer, backend := listenLoopback(t), listenLoopback(t)
	ctx, client := connectViewer(t, viewer, backend.Addr().String())
	deadline, _ := ctx.Deadline()
	backend.SetDeadline(deadline)
	const payload = "fixture frame"
	if err := client.Write(ctx, websocket.MessageBinary, []byte(payload)); err != nil {
		t.Fatal(err)
	}
	peer, err := backend.Accept()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { peer.Close() })
	peer.SetDeadline(deadline)
	got := make([]byte, len(payload))
	if _, err := io.ReadFull(peer, got); err != nil || string(got) != payload {
		t.Fatalf("first bytes at the VNC backend = %q, %v; want %q", got, err, payload)
	}
	return ctx, client, peer
}

func TestViewerForwardsOnlyBinaryData(t *testing.T) {
	ctx, client, peer := openViewerFixture(t)
	if err := client.Write(ctx, websocket.MessageText, []byte("text fixture")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := client.Read(ctx); websocket.CloseStatus(err) != websocket.StatusUnsupportedData {
		t.Fatalf("text message close = %v; want unsupported data", err)
	}
	if n, err := peer.Read(make([]byte, 1)); n != 0 || err != io.EOF {
		t.Fatalf("VNC backend received %d bytes after the binary message, %v; want EOF", n, err)
	}
}

func TestBackendEOFClosesViewerNormally(t *testing.T) {
	ctx, client, peer := openViewerFixture(t)
	peer.Close()
	if _, _, err := client.Read(ctx); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("VNC backend EOF closed viewer with %v; want normal close", err)
	}
}

func TestBackendResetAbortsViewer(t *testing.T) {
	ctx, client, peer := openViewerFixture(t)
	if err := peer.(*net.TCPConn).SetLinger(0); err != nil {
		t.Fatal(err)
	}
	peer.Close()
	if _, _, err := client.Read(ctx); err == nil || errors.Is(err, context.DeadlineExceeded) || websocket.CloseStatus(err) != -1 {
		t.Fatalf("VNC backend reset closed viewer with %v; want transport failure without close frame", err)
	}
}

func TestViewerReportsUnavailableBackend(t *testing.T) {
	viewer, backend := listenLoopback(t), listenLoopback(t)
	address := backend.Addr().String()
	backend.Close()
	ctx, client := connectViewer(t, viewer, address)
	if _, _, err := client.Read(ctx); websocket.CloseStatus(err) != websocket.StatusInternalError {
		t.Fatalf("unavailable VNC backend closed viewer with %v; want internal error", err)
	}
}
