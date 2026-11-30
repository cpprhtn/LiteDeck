package app

import (
	"context"
	"strings"
	"testing"

	"github.com/cpprhtn/LiteDeck/internal/config"
)

// The flow host_connect exists for, against a real sshd.
//
// A server this computer has never seen stops at the host key, and asks
// nobody. Once a person has connected it from LiteDeck — key trusted
// "always", password remembered — the same call connects with nobody there.
// In between, a key that is trusted but a password that is not saved stops at
// the password.
func TestHostConnectNeedsNobodyAfterOneConnect(t *testing.T) {
	a, rec := liveApp(t)
	a.settings = config.OpenSettings(a.configDir)
	a.SetMCPHost("fixture", true)

	tool := toolNamed(t, a, "host_connect")
	call := func() error {
		_, err := tool.Handler(context.Background(), map[string]any{"hostId": "fixture"})
		return err
	}
	noPrompts := func(step string) {
		t.Helper()
		select {
		case p := <-rec.hostKeys:
			t.Errorf("%s: a host key dialog was raised: %+v", step, p)
		case p := <-rec.secrets:
			t.Errorf("%s: a secret dialog was raised: %+v", step, p)
		default:
		}
	}
	personConnects := func(remember bool) {
		t.Helper()
		stop := autoAnswer(t, a, rec, "always", remember)
		if err := a.ConnectHost("fixture"); err != nil {
			stop()
			t.Fatalf("ConnectHost: %v", err)
		}
		stop()
		if err := a.DisconnectHost("fixture"); err != nil {
			t.Fatalf("DisconnectHost: %v", err)
		}
	}

	// 1. Never connected from here: the host key is unknown.
	err := call()
	if err == nil || !strings.Contains(err.Error(), "its host key") ||
		!strings.Contains(err.Error(), "without a person") {
		t.Fatalf("unknown host key: err = %v", err)
	}
	noPrompts("unknown host key")
	if got := a.HostState("fixture"); got == "connected" {
		t.Fatal("connected to a server whose key nobody confirmed")
	}

	// 2. Key trusted, password not remembered: stops at the password.
	personConnects(false)
	err = call()
	if err == nil || !strings.Contains(err.Error(), "login password") ||
		strings.Contains(err.Error(), "its host key") {
		t.Fatalf("password not saved: err = %v", err)
	}
	noPrompts("password not saved")

	// 3. Password remembered: nobody needed.
	personConnects(true)
	if err := call(); err != nil {
		t.Fatalf("everything saved: %v", err)
	}
	noPrompts("everything saved")
	if got := a.HostState("fixture"); got != "connected" {
		t.Fatalf("state = %q, want connected", got)
	}

	// 4. And the other tools can now reach it.
	if _, err := toolNamed(t, a, "sys_stats").Handler(context.Background(),
		map[string]any{"hostId": "fixture"}); err != nil {
		t.Fatalf("sys_stats after host_connect: %v", err)
	}

	// 5. Connecting a connected server is a no-op.
	if err := call(); err != nil {
		t.Fatalf("already connected: %v", err)
	}
}
