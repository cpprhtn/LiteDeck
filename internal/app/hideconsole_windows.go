package app

import (
	"os/exec"
	"syscall"
)

// hideConsole keeps a console program started from the GUI from flashing a
// console window. LiteDeck is a windowsgui binary with no console of its own,
// so Windows would otherwise make one for the child.
func hideConsole(cmd *exec.Cmd) {
	const createNoWindow = 0x08000000
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
}
