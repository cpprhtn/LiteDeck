package app

import (
	"context"
	"errors"
	"net"
	"strings"
	"testing"

	"github.com/cpprhtn/LiteDeck/internal/config"
	"github.com/cpprhtn/LiteDeck/internal/secret"
	"github.com/cpprhtn/LiteDeck/internal/sshcore"
)

// The unattended asker answers from the keychain and nothing else. Each
// refusal is recorded once, so the error can say what to fix.
func TestUnattendedAnswersOnlyFromTheKeychain(t *testing.T) {
	store := newMemSecrets()
	_ = store.Set("h1", secret.KindPassword, "saved")
	u := newUnattended(store)

	if v, err := u.secretFunc("h1", secret.KindPassword, "")(); err != nil || v != "saved" {
		t.Fatalf("saved password: %q %v", v, err)
	}
	if len(u.Needs()) != 0 {
		t.Fatalf("a saved password was recorded as missing: %v", u.Needs())
	}

	if _, err := u.secretFunc("h2", secret.KindPassword, "")(); !errors.Is(err, errNeedsPerson) {
		t.Fatalf("missing password: err = %v", err)
	}
	if _, err := u.secretFunc("h2", secret.KindPassword, "")(); !errors.Is(err, errNeedsPerson) {
		t.Fatalf("missing password, again: err = %v", err)
	}
	if _, err := u.secretFunc("h2", secret.KindPassphrase, "")(); !errors.Is(err, errNeedsPerson) {
		t.Fatalf("missing passphrase: err = %v", err)
	}

	// A 2FA question is never answered; an empty exchange is.
	if _, err := u.challengeFunc("h2")("", "", []sshcore.Prompt{{Question: "Code: "}}); !errors.Is(err, errNeedsPerson) {
		t.Fatalf("2FA question: err = %v", err)
	}
	if ans, err := u.challengeFunc("h2")("", "", nil); err != nil || len(ans) != 0 {
		t.Fatalf("empty keyboard-interactive: %v %v", ans, err)
	}

	d, err := u.hostKeyPrompter("h2").ConfirmNewHost(sshcore.KeyInfo{
		Address: "10.0.0.9:22", Type: "ssh-ed25519", Fingerprint: "SHA256:abc",
	})
	if d != sshcore.TrustReject || !errors.Is(err, errNeedsPerson) {
		t.Fatalf("new host key: decision %v err %v", d, err)
	}

	needs := u.Needs()
	if len(needs) != 4 {
		t.Fatalf("needs = %q, want password, passphrase, 2FA and host key once each", needs)
	}
	if !strings.Contains(needs[3], "SHA256:abc") {
		t.Errorf("the host key need does not carry the fingerprint: %q", needs[3])
	}
}

// host_connect reaches only servers the user shared, like every other tool.
func TestHostConnectRefusesUnsharedServers(t *testing.T) {
	a := appWithSettings(t)
	if err := a.hosts.Upsert(config.Host{
		ID: "h1", Name: "prod", Hostname: "10.0.0.5", Port: 22, User: "junwon",
		Auth: []config.AuthMethod{config.AuthAgent},
	}); err != nil {
		t.Fatal(err)
	}
	_, err := toolNamed(t, a, "host_connect").Handler(context.Background(), map[string]any{"hostId": "h1"})
	if err == nil || !strings.Contains(err.Error(), "has not been shared") {
		t.Fatalf("unshared host: err = %v", err)
	}
}

// A dial that fails says so, and asks nobody on the way.
func TestHostConnectAsksNobody(t *testing.T) {
	a := appWithSettings(t)
	rec := newRecorder()
	a.emit = rec.emit
	a.secrets = newMemSecrets()

	// A port that refuses: listened on, then closed.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	if err := a.hosts.Upsert(config.Host{
		ID: "h1", Name: "nowhere", Hostname: "127.0.0.1", Port: port, User: "junwon",
		Auth: []config.AuthMethod{config.AuthPassword},
	}); err != nil {
		t.Fatal(err)
	}
	a.SetMCPHost("h1", true)

	_, err = toolNamed(t, a, "host_connect").Handler(context.Background(), map[string]any{"hostId": "h1"})
	if err == nil || !strings.Contains(err.Error(), "could not connect to nowhere") {
		t.Fatalf("refused dial: err = %v", err)
	}
	select {
	case p := <-rec.hostKeys:
		t.Errorf("a host key dialog was raised: %+v", p)
	case p := <-rec.secrets:
		t.Errorf("a secret dialog was raised: %+v", p)
	default:
	}
}

// An agent that meets a disconnected server is told how to fix it, and the
// original error survives for anyone matching on it.
func TestNotConnectedPointsAtHostConnect(t *testing.T) {
	err := explainNotConnected("svc_list", sshcore.ErrNotConnected)
	if err == nil || !strings.Contains(err.Error(), "host_connect") ||
		!errors.Is(err, sshcore.ErrNotConnected) {
		t.Fatalf("explained: %v", err)
	}
	// Wrapped with %v somewhere on the way, so only the text is left.
	flat := errors.New("list units: " + sshcore.ErrNotConnected.Error())
	if err := explainNotConnected("svc_list", flat); !strings.Contains(err.Error(), "host_connect") {
		t.Errorf("flattened error not explained: %v", err)
	}
	// host_connect itself does not point at itself, and other errors pass.
	if err := explainNotConnected("host_connect", sshcore.ErrNotConnected); strings.Contains(err.Error(), "call host_connect") {
		t.Errorf("host_connect told to call itself: %v", err)
	}
	other := errors.New("permission denied")
	if err := explainNotConnected("fs_read", other); err != other {
		t.Errorf("an unrelated error was rewritten: %v", err)
	}
	if explainNotConnected("fs_read", nil) != nil {
		t.Error("nil became an error")
	}
}
