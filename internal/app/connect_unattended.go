package app

import (
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/cpprhtn/LiteDeck/internal/secret"
	"github.com/cpprhtn/LiteDeck/internal/sshcore"
)

// Connecting without anybody there.
//
// An MCP client can ask LiteDeck to connect a shared server (host_connect).
// The case it exists for is somebody working from another device through an
// agent on this computer: the agent starts LiteDeck, and until now every
// server stayed disconnected until a person clicked Connect at this screen —
// which, from the other device, nobody can.
//
// So the dial uses only what the user already put in place — ssh-agent, a key
// file, a password or passphrase saved in the keychain, a host key already in
// known_hosts — and asks nobody for anything else. Where the GUI would raise a
// dialog, this refuses instead and says what was missing. Three reasons not to
// raise the dialog and wait:
//
//   - The person who would answer it is, by construction, not at this screen.
//     The dial would sit for two minutes and fail with nothing explained.
//   - A host key nobody looked at must not be trusted (§7.1). Refusing on
//     timeout already holds that; refusing at once holds it without the wait.
//   - Passwords are never something a model supplies. There is no argument
//     for one, and an agent driving the screen to type one into the dialog is
//     a flow this should not invite.
//
// What it does not change: which servers an AI can reach. host_connect goes
// through mcpHost like every other tool, so only a server the user shared can
// be connected, and sharing is still only set in LiteDeck.

// credAsker is where a dial gets what the saved configuration does not answer.
// The GUI's is the prompt bridge; the unattended one never asks.
type credAsker interface {
	secretFunc(hostID string, kind secret.Kind, label string) func() (string, error)
	challengeFunc(hostID string) sshcore.Challenge
	hostKeyPrompter(hostID string) sshcore.Prompter
}

// errNeedsPerson is what every unattended callback returns in place of asking.
var errNeedsPerson = errors.New("app: this connection needs a person at LiteDeck")

// unattended answers from the keychain and known_hosts, and records anything
// it had to refuse.
type unattended struct {
	secrets secret.Store

	mu    sync.Mutex
	needs []string
}

func newUnattended(store secret.Store) *unattended {
	return &unattended{secrets: store}
}

// need records what a person would have had to do, and refuses.
func (u *unattended) need(what string) error {
	u.mu.Lock()
	defer u.mu.Unlock()
	for _, n := range u.needs {
		if n == what {
			return errNeedsPerson
		}
	}
	u.needs = append(u.needs, what)
	return errNeedsPerson
}

// Needs is everything refused, in the order the dial reached it.
func (u *unattended) Needs() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]string(nil), u.needs...)
}

func (u *unattended) secretFunc(hostID string, kind secret.Kind, _ string) func() (string, error) {
	return func() (string, error) {
		// The same keychain read the GUI does first. Only the fallback differs.
		if v, err := u.secrets.Get(hostID, kind); err == nil {
			return v, nil
		}
		switch kind {
		case secret.KindPassphrase:
			return "", u.need("the passphrase for its key file, which is not saved in LiteDeck")
		default:
			return "", u.need("its login password, which is not saved in LiteDeck")
		}
	}
}

// challengeFunc refuses keyboard-interactive outright. That exchange is how
// OTP and 2FA arrive, and their answers are never stored (prompt.go), so
// there is nothing here that could answer one.
//
// A server can also send keyboard-interactive with no questions at all — some
// PAM stacks do, as a formality before a key is accepted. That has nothing to
// ask, so it is answered rather than refused.
func (u *unattended) challengeFunc(string) sshcore.Challenge {
	return func(_, _ string, prompts []sshcore.Prompt) ([]string, error) {
		if len(prompts) == 0 {
			return nil, nil
		}
		return nil, u.need("an answer to the server's own question, such as a one-time 2FA code")
	}
}

func (u *unattended) hostKeyPrompter(string) sshcore.Prompter { return refuseNewHosts{u} }

// refuseNewHosts is the unattended answer to a key known_hosts does not have.
// A key that differs from the one on record never reaches a prompter at all —
// sshcore reports that as a mismatch on its own — so this is only ever a
// server this computer has not connected to before.
type refuseNewHosts struct{ u *unattended }

func (r refuseNewHosts) ConfirmNewHost(k sshcore.KeyInfo) (sshcore.TrustDecision, error) {
	return sshcore.TrustReject, r.u.need(fmt.Sprintf(
		"its host key (%s %s) to be confirmed, because this computer has not connected to it before",
		k.Type, k.Fingerprint))
}

// connectUnattended dials hostID with nobody to ask. needs is non-empty when
// the dial stopped for something only a person can give.
func (a *App) connectUnattended(hostID string) (needs []string, err error) {
	u := newUnattended(a.secrets)
	err = a.connectHost(hostID, u)
	return u.Needs(), err
}

// needsPersonError is what host_connect says when it had to stop. It names
// what was missing, and what the user can do once so that it is not missing
// next time — which is the whole point of the tool.
func needsPersonError(label string, needs []string) error {
	return fmt.Errorf("could not connect to %s without a person: it needs %s. "+
		"Ask the user to connect it once from LiteDeck on this computer (accepting the "+
		"host key with \"always\" and ticking \"remember\" for the password); after that, "+
		"host_connect can connect it with nobody there. Do not ask the user for the "+
		"password yourself — there is nowhere here to put it",
		label, strings.Join(needs, ", and "))
}

// explainNotConnected adds the way forward to an error that only says the
// server is not connected. Without it an agent reads "sshcore: host is not
// connected", has no tool that changes that, and stops.
func explainNotConnected(tool string, err error) error {
	if err == nil || tool == "host_connect" {
		return err
	}
	if !errors.Is(err, sshcore.ErrNotConnected) &&
		!strings.Contains(err.Error(), sshcore.ErrNotConnected.Error()) {
		return err
	}
	return fmt.Errorf("%w. LiteDeck is not connected to this server right now: call "+
		"host_connect with the same hostId, then try again", err)
}
