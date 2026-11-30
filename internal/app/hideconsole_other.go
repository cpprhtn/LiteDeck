//go:build !windows

package app

import "os/exec"

// hideConsole is a no-op outside Windows, where a child process opens no window.
func hideConsole(*exec.Cmd) {}
