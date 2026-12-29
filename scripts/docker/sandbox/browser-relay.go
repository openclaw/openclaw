package main

import (
	"bufio"
	"bytes"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
)

const headerTimeout = 5 * time.Second
const maxCDPHeaderBytes = 64 << 10

func sourceNetwork(value string) (netip.Prefix, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return netip.Prefix{}, nil
	}
	addr, mask, masked := strings.Cut(value, "/")
	ip, err := netip.ParseAddr(addr)
	if err != nil {
		return netip.Prefix{}, err
	}
	if !masked {
		return netip.PrefixFrom(ip, ip.BitLen()), nil
	}
	if bits, err := strconv.ParseUint(mask, 10, 8); err == nil && int(bits) <= ip.BitLen() {
		return netip.PrefixFrom(ip, int(bits)).Masked(), nil
	}
	dotted, maskErr := netip.ParseAddr(mask)
	if maskErr != nil || !ip.Is4() || !dotted.Is4() {
		return netip.Prefix{}, errors.New("invalid IPv4 address or mask")
	}
	// The original image accepted both dotted IPv4 netmasks and hostmasks.
	// An all-zero mask is the /0 netmask. A nonzero leading-zero mask is a hostmask.
	octets := dotted.As4()
	if octets[0] == 0 && octets != [4]byte{} {
		for i := range octets {
			octets[i] = ^octets[i]
		}
	}
	ones, bits := net.IPMask(octets[:]).Size()
	if bits != 32 {
		return netip.Prefix{}, errors.New("non-contiguous IPv4 mask")
	}
	return netip.PrefixFrom(ip, ones).Masked(), nil
}

type cdpRelay struct {
	upstream, basic, bearer string
	source                  netip.Prefix
}

func (relay cdpRelay) handle(client net.Conn) {
	defer client.Close()
	if relay.source.IsValid() && !relay.source.Contains(client.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()) {
		return
	}

	client.SetReadDeadline(time.Now().Add(headerTimeout))
	var prefix bytes.Buffer
	headers := io.TeeReader(io.LimitReader(client, maxCDPHeaderBytes), &prefix)
	req, err := http.ReadRequest(bufio.NewReader(headers))
	if err != nil {
		return
	}
	auth := []byte(req.Header.Get("Authorization"))
	basic := subtle.ConstantTimeCompare(auth, []byte(relay.basic))
	bearer := subtle.ConstantTimeCompare(auth, []byte(relay.bearer))
	if basic|bearer != 1 {
		io.WriteString(client, "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"OpenClaw CDP\"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
		return
	}

	client.SetReadDeadline(time.Time{})
	bridge(client, relay.upstream, io.MultiReader(&prefix, client))
}

func upstreamConnectTimeout() time.Duration {
	ms, err := strconv.ParseUint(os.Getenv("OPENCLAW_BROWSER_UPSTREAM_CONNECT_MS"), 10, 32)
	if err != nil || ms == 0 || ms > 2_147_000_000 {
		return 5 * time.Second
	}
	return time.Duration(ms) * time.Millisecond
}

func bridge(client net.Conn, address string, fromClient io.Reader) (connected bool, err error) {
	upstream, err := net.DialTimeout("tcp4", address, upstreamConnectTimeout())
	if err != nil {
		return false, err
	}
	defer upstream.Close()
	done := make(chan error, 1)
	go func() {
		_, err := io.Copy(client, upstream)
		done <- err
	}()
	go func() {
		_, err := io.Copy(upstream, fromClient)
		done <- err
	}()
	return true, <-done
}

func serveCDP(listener net.Listener, upstream string) error {
	token := os.Getenv("OPENCLAW_BROWSER_CDP_AUTH_TOKEN")
	if token == "" {
		return errors.New("missing CDP auth token")
	}
	source, err := sourceNetwork(os.Getenv("OPENCLAW_BROWSER_CDP_SOURCE_RANGE"))
	if err != nil {
		return errors.New("invalid CDP source range")
	}
	relay := cdpRelay{
		upstream: upstream, source: source,
		basic:  "Basic " + base64.StdEncoding.EncodeToString([]byte("openclaw:"+token)),
		bearer: "Bearer " + token,
	}
	for {
		conn, err := listener.Accept()
		if err != nil {
			return err
		}
		go relay.handle(conn)
	}
}

func newViewerServer(upstream string) *http.Server {
	assets := http.FileServer(http.Dir("/usr/share/novnc"))
	options := websocket.AcceptOptions{
		Subprotocols: []string{"binary"},
		// Match websockify's origin policy. The viewer ticket gates the bootstrap;
		// x11vnc authenticates the RFB session for every client.
		InsecureSkipVerify: true,
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			assets.ServeHTTP(w, r)
			return
		}
		socket, err := websocket.Accept(w, r, &options)
		if err != nil {
			return
		}
		client := websocket.NetConn(r.Context(), socket, websocket.MessageBinary)
		defer client.Close()
		connected, err := bridge(client, upstream, client)
		switch {
		case !connected:
			socket.Close(websocket.StatusInternalError, "Failed to connect to downstream server")
		case err != nil:
			socket.CloseNow()
		default:
			// NetConn.Close cancels pending reads. Finish the WebSocket handshake
			// first so an idle viewer sees a normal close when x11vnc disconnects.
			socket.Close(websocket.StatusNormalClosure, "")
		}
	})
	// websockify allowed three seconds for the viewer's first bytes. Bound the
	// HTTP handshake here without timing out the established VNC stream.
	return &http.Server{Handler: handler, ReadHeaderTimeout: 3 * time.Second}
}

func run(args []string) error {
	if len(args) != 3 {
		return errors.New("usage: openclaw-sandbox-browser-relay cdp|viewer LISTEN_PORT UPSTREAM_PORT")
	}
	listener, err := net.Listen("tcp4", net.JoinHostPort("0.0.0.0", args[1]))
	if err != nil {
		return err
	}
	defer listener.Close()
	upstream := net.JoinHostPort("127.0.0.1", args[2])
	switch args[0] {
	case "cdp":
		return serveCDP(listener, upstream)
	case "viewer":
		return newViewerServer(upstream).Serve(listener)
	default:
		return fmt.Errorf("unknown relay mode %q", args[0])
	}
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}
