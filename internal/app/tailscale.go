package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/cpprhtn/LiteDeck/internal/config"
)

// Servers on this computer's tailnet, for registering without typing.
//
// docs/remote-access.md walks through adding a tailnet server by hand: run
// `tailscale ip -4` on it, copy the address, fill in the host editor. With an
// agent on this computer the natural request is "add the servers on my tailnet
// to LiteDeck", and everything the editor needs except the login user is
// already in `tailscale status` here.
//
// What this does and does not hand an AI client:
//
//   - It reads this computer's own Tailscale state, through the tailscale
//     CLI the user installed. Nothing reaches a server, and nothing here
//     talks to Tailscale's control plane on its own.
//   - It only registers peers of that tailnet. There is no argument for an
//     arbitrary address, so a client cannot plant an entry named "prod" that
//     points somewhere else and wait for the user to type a password into it.
//   - A registered server is not shared with AI clients. That stays a switch
//     only the user flips, so registering widens nothing an AI can reach.
//   - The host key is not trusted on Tailscale's word. The first connection
//     still asks a person to confirm it, the same as a host added by hand.

// tailscaleSource is config.Host.Source for an entry made from a tailnet peer.
const tailscaleSource = "tailscale"

// tailscaleGroup is the sidebar folder those entries land in, so a dozen of
// them arrive together instead of scattered through the user's own list.
const tailscaleGroup = "Tailscale"

// tsStatus is the part of `tailscale status --json` this reads. The CLI's
// format is Tailscale's, not ours; every field is optional here so a version
// that drops one degrades to less information rather than to an error.
type tsStatus struct {
	BackendState   string             `json:"BackendState"`
	MagicDNSSuffix string             `json:"MagicDNSSuffix"`
	Self           *tsPeer            `json:"Self"`
	Peer           map[string]*tsPeer `json:"Peer"`
}

type tsPeer struct {
	HostName     string   `json:"HostName"`
	DNSName      string   `json:"DNSName"`
	OS           string   `json:"OS"`
	TailscaleIPs []string `json:"TailscaleIPs"`
	Online       bool     `json:"Online"`
	// ShareeNode is a machine shared in from someone else's tailnet.
	ShareeNode bool `json:"ShareeNode"`
}

// ipv4 is the peer's 100.x address — what docs/remote-access.md registers.
func (p *tsPeer) ipv4() string {
	for _, ip := range p.TailscaleIPs {
		if !strings.Contains(ip, ":") {
			return ip
		}
	}
	return ""
}

func (p *tsPeer) dnsName() string { return strings.TrimSuffix(p.DNSName, ".") }

// matches reports whether name is how a client referred to this peer: its
// machine name, its MagicDNS name (full or short), or one of its addresses.
func (p *tsPeer) matches(name string) bool {
	name = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
	if name == "" {
		return false
	}
	dns := strings.ToLower(p.dnsName())
	short, _, _ := strings.Cut(dns, ".")
	if name == strings.ToLower(p.HostName) || name == dns || (short != "" && name == short) {
		return true
	}
	for _, ip := range p.TailscaleIPs {
		if name == strings.ToLower(ip) {
			return true
		}
	}
	return false
}

// runTailscaleStatus runs `tailscale status --json`. A variable so tests can
// hand it a fixture instead of a tailnet.
var runTailscaleStatus = func(ctx context.Context) ([]byte, error) {
	bin, err := findTailscale()
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, bin, "status", "--json")
	hideConsole(cmd)
	out, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return nil, fmt.Errorf("tailscale status: %s", strings.TrimSpace(string(exit.Stderr)))
		}
		return nil, fmt.Errorf("tailscale status: %w", err)
	}
	return out, nil
}

// errNoTailscale is what a computer without the CLI gets.
var errNoTailscale = errors.New("the tailscale command was not found on this computer. " +
	"Install Tailscale from tailscale.com/download and sign in, then try again")

// findTailscale finds the CLI. PATH first; then where the installers put it,
// because an app started from the Dock or the Start menu does not inherit the
// PATH a terminal has.
func findTailscale() (string, error) {
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p, nil
	}
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)"} {
			if dir := os.Getenv(env); dir != "" {
				candidates = append(candidates, filepath.Join(dir, "Tailscale", "tailscale.exe"))
			}
		}
	case "darwin":
		candidates = []string{
			// The Mac App Store and standalone apps both carry the CLI inside.
			"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
			"/opt/homebrew/bin/tailscale",
			"/usr/local/bin/tailscale",
		}
	default:
		candidates = []string{"/usr/bin/tailscale", "/usr/local/bin/tailscale", "/usr/sbin/tailscale"}
	}
	for _, c := range candidates {
		if fi, err := os.Stat(c); err == nil && !fi.IsDir() {
			return c, nil
		}
	}
	return "", errNoTailscale
}

// tailnet reads this computer's tailnet.
func (a *App) tailnet(ctx context.Context) (tsStatus, error) {
	if a.headless {
		// Server mode would read the tailnet of the machine LiteDeck runs on,
		// not of the person at the browser — the same reason ImportSSHConfig
		// refuses there.
		return tsStatus{}, errors.New("in server mode LiteDeck does not read the server's own " +
			"Tailscale state; add tailnet servers from the desktop app")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	raw, err := runTailscaleStatus(ctx)
	if err != nil {
		return tsStatus{}, err
	}
	var st tsStatus
	if err := json.Unmarshal(raw, &st); err != nil {
		return tsStatus{}, fmt.Errorf("tailscale status: unexpected output: %w", err)
	}
	if st.BackendState != "" && st.BackendState != "Running" {
		return tsStatus{}, fmt.Errorf("tailscale on this computer is not connected (state %q). "+
			"Ask the user to sign in to Tailscale or turn it on, then try again", st.BackendState)
	}
	return st, nil
}

// peers returns the tailnet's other machines, sorted by name.
func (st tsStatus) peers() []*tsPeer {
	out := make([]*tsPeer, 0, len(st.Peer))
	for _, p := range st.Peer {
		if p != nil {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return strings.ToLower(out[i].HostName) < strings.ToLower(out[j].HostName)
	})
	return out
}

// registeredAs finds a host already pointing at this peer, by any of its names.
func registeredAs(hosts []config.Host, p *tsPeer) (config.Host, bool) {
	for _, h := range hosts {
		if p.matches(h.Hostname) {
			return h, true
		}
	}
	return config.Host{}, false
}

// phoneOS are platforms that do not run an SSH server anyone would manage.
// Listed rather than hidden: a model asked "what is on my tailnet" should
// still see the phone, just not be invited to register it.
var phoneOS = map[string]bool{"ios": true, "android": true, "tvos": true}

func peerView(p *tsPeer, hosts []config.Host) map[string]any {
	v := map[string]any{
		"name":     p.HostName,
		"dnsName":  p.dnsName(),
		"address":  p.ipv4(),
		"os":       p.OS,
		"online":   p.Online,
		"canAdd":   !phoneOS[strings.ToLower(p.OS)] && p.ipv4() != "",
		"sharedIn": p.ShareeNode,
	}
	if h, ok := registeredAs(hosts, p); ok {
		v["registered"] = map[string]any{"hostId": h.ID, "label": h.Label()}
	}
	return v
}

// addTailnetPeers registers the named peers. One result per name, in order.
func (a *App) addTailnetPeers(ctx context.Context, names []string, user string, port int, useDNS bool) ([]map[string]any, error) {
	st, err := a.tailnet(ctx)
	if err != nil {
		return nil, err
	}
	peers := st.peers()
	out := make([]map[string]any, 0, len(names))
	for _, name := range names {
		var peer *tsPeer
		for _, p := range peers {
			if p.matches(name) {
				peer = p
				break
			}
		}
		switch {
		case peer == nil:
			out = append(out, map[string]any{"name": name, "result": "not on this tailnet"})
			continue
		case phoneOS[strings.ToLower(peer.OS)]:
			out = append(out, map[string]any{"name": name,
				"result": "skipped: " + peer.OS + " devices do not run an SSH server to manage"})
			continue
		}
		if h, ok := registeredAs(a.hosts.List(), peer); ok {
			out = append(out, map[string]any{"name": peer.HostName, "result": "already registered",
				"hostId": h.ID, "label": h.Label()})
			continue
		}

		address := peer.ipv4()
		if useDNS && peer.dnsName() != "" {
			address = peer.dnsName()
		}
		if address == "" {
			out = append(out, map[string]any{"name": peer.HostName, "result": "skipped: no IPv4 address"})
			continue
		}
		h := config.Host{
			Name:     peer.HostName,
			Group:    tailscaleGroup,
			Hostname: address,
			Port:     port,
			User:     user,
			// What the host editor starts with (HostEditor.tsx emptyHost). A
			// server reached through Tailscale SSH needs neither and gets in
			// on the tailnet's say-so; the rest use whatever the user has.
			Auth:   []config.AuthMethod{config.AuthAgent, config.AuthPassword},
			Source: tailscaleSource,
		}
		if err := a.SaveHost(h); err != nil {
			out = append(out, map[string]any{"name": peer.HostName, "result": "failed: " + err.Error()})
			continue
		}
		saved, _ := registeredAs(a.hosts.List(), peer)
		out = append(out, map[string]any{"name": peer.HostName, "result": "added",
			"hostId": saved.ID, "address": address})
	}
	a.emit("hosts:changed", nil)
	return out, nil
}
