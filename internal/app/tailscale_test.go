package app

import (
	"context"
	"strings"
	"testing"

	"github.com/cpprhtn/LiteDeck/internal/config"
)

// A trimmed `tailscale status --json`, in the shape the CLI prints it.
const tailnetFixture = `{
  "BackendState": "Running",
  "MagicDNSSuffix": "tail1234.ts.net",
  "Self": {"HostName": "laptop", "DNSName": "laptop.tail1234.ts.net.", "OS": "macOS",
           "TailscaleIPs": ["100.64.0.1", "fd7a:115c:a1e0::1"], "Online": true},
  "Peer": {
    "nodekey:aaa": {"HostName": "homeserver", "DNSName": "homeserver.tail1234.ts.net.", "OS": "linux",
                    "TailscaleIPs": ["100.101.102.103", "fd7a:115c:a1e0::2"], "Online": true},
    "nodekey:bbb": {"HostName": "nas", "DNSName": "nas.tail1234.ts.net.", "OS": "linux",
                    "TailscaleIPs": ["100.90.1.2"], "Online": false},
    "nodekey:ccc": {"HostName": "Junwon-iPhone", "DNSName": "junwon-iphone.tail1234.ts.net.", "OS": "iOS",
                    "TailscaleIPs": ["100.80.0.9"], "Online": true},
    "nodekey:ddd": {"HostName": "gaming-pc", "DNSName": "gaming-pc.tail1234.ts.net.", "OS": "windows",
                    "TailscaleIPs": ["100.70.0.4"], "Online": true}
  }
}`

func fakeTailnet(t *testing.T, raw string, err error) {
	t.Helper()
	prev := runTailscaleStatus
	runTailscaleStatus = func(context.Context) ([]byte, error) { return []byte(raw), err }
	t.Cleanup(func() { runTailscaleStatus = prev })
}

func TestTailscalePeersListsTheTailnet(t *testing.T) {
	a := appWithSettings(t)
	fakeTailnet(t, tailnetFixture, nil)
	if err := a.hosts.Upsert(config.Host{
		ID: "h1", Name: "home", Hostname: "100.101.102.103", Port: 22, User: "junwon",
		Auth: []config.AuthMethod{config.AuthAgent},
	}); err != nil {
		t.Fatal(err)
	}

	v, err := toolNamed(t, a, "tailscale_peers").Handler(context.Background(), map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	out := v.(map[string]any)
	if out["self"] != "laptop" {
		t.Errorf("self = %v", out["self"])
	}
	peers := out["peers"].([]map[string]any)
	if len(peers) != 4 {
		t.Fatalf("peers = %d, want 4 (self is not a peer)", len(peers))
	}
	byName := map[string]map[string]any{}
	for _, p := range peers {
		byName[p["name"].(string)] = p
	}

	home := byName["homeserver"]
	if home["address"] != "100.101.102.103" || home["dnsName"] != "homeserver.tail1234.ts.net" {
		t.Errorf("homeserver = %v", home)
	}
	if reg, ok := home["registered"].(map[string]any); !ok || reg["hostId"] != "h1" {
		t.Errorf("homeserver should show as registered as h1: %v", home["registered"])
	}
	if _, ok := byName["nas"]["registered"]; ok {
		t.Errorf("nas is not registered: %v", byName["nas"])
	}
	if byName["nas"]["online"] != false {
		t.Errorf("nas online = %v", byName["nas"]["online"])
	}
	if byName["Junwon-iPhone"]["canAdd"] != false || byName["gaming-pc"]["canAdd"] != true {
		t.Errorf("canAdd: phone %v, pc %v", byName["Junwon-iPhone"]["canAdd"], byName["gaming-pc"]["canAdd"])
	}
}

// Registering adds tailnet peers only, unshared, in their own folder, and
// leaves what is already there alone.
func TestTailscaleAddHostsRegistersOnlyTailnetPeers(t *testing.T) {
	a := appWithSettings(t)
	fakeTailnet(t, tailnetFixture, nil)
	var events []string
	a.emit = func(e string, _ any) { events = append(events, e) }
	if err := a.hosts.Upsert(config.Host{
		ID: "h1", Name: "home", Hostname: "homeserver.tail1234.ts.net", Port: 22, User: "junwon",
		Auth: []config.AuthMethod{config.AuthAgent},
	}); err != nil {
		t.Fatal(err)
	}

	v, err := toolNamed(t, a, "tailscale_add_hosts").Handler(context.Background(), map[string]any{
		"peers": []any{"nas", "100.70.0.4", "homeserver", "Junwon-iPhone", "10.0.0.5", "evil.example.com"},
		"user":  "junwon",
	})
	if err != nil {
		t.Fatal(err)
	}
	results := v.(map[string]any)["results"].([]map[string]any)
	want := []string{"added", "added", "already registered", "skipped", "not on this tailnet", "not on this tailnet"}
	if len(results) != len(want) {
		t.Fatalf("results = %v", results)
	}
	for i, w := range want {
		if got, _ := results[i]["result"].(string); !strings.HasPrefix(got, w) {
			t.Errorf("result %d (%v) = %q, want %q", i, results[i]["name"], got, w)
		}
	}
	if results[2]["hostId"] != "h1" {
		t.Errorf("homeserver matched by MagicDNS name should point at h1: %v", results[2])
	}

	var added []config.Host
	for _, h := range a.hosts.List() {
		if h.Source == tailscaleSource {
			added = append(added, h)
		}
	}
	if len(added) != 2 {
		t.Fatalf("added %d hosts, want 2: %+v", len(added), added)
	}
	for _, h := range added {
		if h.Group != tailscaleGroup || h.User != "junwon" || h.Port != 22 ||
			!strings.HasPrefix(h.Hostname, "100.") || h.ID == "" {
			t.Errorf("added host: %+v", h)
		}
		// Registering hands an AI client nothing: sharing is the user's.
		if a.mcpAllowed(h.ID) {
			t.Errorf("%s was shared with AI clients by being registered", h.Label())
		}
		if _, err := a.mcpHost(map[string]any{"hostId": h.ID}); err == nil {
			t.Errorf("%s is reachable by the other tools without being shared", h.Label())
		}
	}

	// The sidebar is told.
	found := false
	for _, e := range events {
		found = found || e == "hosts:changed"
	}
	if !found {
		t.Errorf("no hosts:changed event; events = %v", events)
	}

	// Again: nothing new.
	v, err = toolNamed(t, a, "tailscale_add_hosts").Handler(context.Background(), map[string]any{
		"peers": []any{"nas"}, "user": "junwon",
	})
	if err != nil {
		t.Fatal(err)
	}
	if r := v.(map[string]any)["results"].([]map[string]any)[0]["result"]; r != "already registered" {
		t.Errorf("second add of nas: %v", r)
	}
}

func TestTailscaleAddHostsCanUseTheDNSName(t *testing.T) {
	a := appWithSettings(t)
	fakeTailnet(t, tailnetFixture, nil)
	if _, err := toolNamed(t, a, "tailscale_add_hosts").Handler(context.Background(), map[string]any{
		"peers": []any{"nas"}, "user": "root", "port": float64(2222), "useDNSName": true,
	}); err != nil {
		t.Fatal(err)
	}
	hosts := a.hosts.List()
	if len(hosts) != 1 || hosts[0].Hostname != "nas.tail1234.ts.net" || hosts[0].Port != 2222 {
		t.Fatalf("hosts = %+v", hosts)
	}
}

func TestTailscaleAddHostsNeedsAUser(t *testing.T) {
	a := appWithSettings(t)
	fakeTailnet(t, tailnetFixture, nil)
	_, err := toolNamed(t, a, "tailscale_add_hosts").Handler(context.Background(), map[string]any{
		"peers": []any{"nas"},
	})
	if err == nil || !strings.Contains(err.Error(), "user is required") {
		t.Fatalf("err = %v", err)
	}
	if len(a.hosts.List()) != 0 {
		t.Error("a host was added without a user")
	}
}

// The ways the local tailnet can be unusable each say what to do.
func TestTailnetUnavailable(t *testing.T) {
	a := appWithSettings(t)
	tool := toolNamed(t, a, "tailscale_peers")

	fakeTailnet(t, "", errNoTailscale)
	if _, err := tool.Handler(context.Background(), map[string]any{}); err == nil ||
		!strings.Contains(err.Error(), "tailscale.com/download") {
		t.Errorf("not installed: %v", err)
	}

	fakeTailnet(t, `{"BackendState": "NeedsLogin"}`, nil)
	if _, err := tool.Handler(context.Background(), map[string]any{}); err == nil ||
		!strings.Contains(err.Error(), "NeedsLogin") {
		t.Errorf("logged out: %v", err)
	}

	fakeTailnet(t, `not json`, nil)
	if _, err := tool.Handler(context.Background(), map[string]any{}); err == nil {
		t.Error("garbage output was accepted")
	}

	a.headless = true
	fakeTailnet(t, tailnetFixture, nil)
	if _, err := tool.Handler(context.Background(), map[string]any{}); err == nil ||
		!strings.Contains(err.Error(), "server mode") {
		t.Errorf("headless: %v", err)
	}
}

func TestPeerMatching(t *testing.T) {
	p := &tsPeer{HostName: "HomeServer", DNSName: "homeserver.tail1234.ts.net.",
		TailscaleIPs: []string{"100.101.102.103", "fd7a::2"}}
	for _, name := range []string{"homeserver", "HomeServer", "homeserver.tail1234.ts.net",
		"homeserver.tail1234.ts.net.", "100.101.102.103", "fd7a::2"} {
		if !p.matches(name) {
			t.Errorf("%q should match", name)
		}
	}
	for _, name := range []string{"", "home", "nas", "100.101.102.10", "homeserver.evil.com"} {
		if p.matches(name) {
			t.Errorf("%q should not match", name)
		}
	}
}
