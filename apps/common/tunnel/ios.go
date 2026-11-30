//go:build ios

package main

// The iPhone app's way in (it can't start programs): built with -buildmode=c-archive and linked
// into the app. One tunnel at a time.

/*
#include <stdlib.h>
*/
import "C"

import (
	"sync"
	"unsafe"
)

var (
	mu      sync.Mutex
	running func()
	// lastPort: the proxy's port last time. Started again, it takes the same one when it's free, so
	// the page's proxy and the player's addresses stay as they were.
	lastPort int
)

func reason(err error) *C.char {
	if err == nil {
		return nil
	}
	return C.CString(err.Error())
}

// NetfishTunnelCheck: nil if the configuration is usable, else what's wrong (free it).
//
//export NetfishTunnelCheck
func NetfishTunnelCheck(text *C.char) *C.char {
	_, err := parse(C.GoString(text))
	return reason(err)
}

// NetfishTunnelStart: the proxy's port (a tunnel already running is stopped first; the same port as
// before when it's free), or 0 and what went wrong in *problem (free it).
//
//export NetfishTunnelStart
func NetfishTunnelStart(text *C.char, problem **C.char) C.int {
	mu.Lock()
	defer mu.Unlock()
	if running != nil {
		running()
		running = nil
	}
	c, err := parse(C.GoString(text))
	if err != nil {
		*problem = reason(err)
		return 0
	}
	listenPort = lastPort
	port, stop, err := start(c)
	if err != nil {
		*problem = reason(err)
		return 0
	}
	running = stop
	lastPort = port
	return C.int(port)
}

//export NetfishTunnelStop
func NetfishTunnelStop() {
	mu.Lock()
	defer mu.Unlock()
	if running != nil {
		running()
		running = nil
	}
}

// NetfishTunnelWake: back from sleep, the tunnel's connections made again where iOS closed them (the
// proxy keeps its port, so nothing reloads): 1 if it's up again, 0 if it should be started afresh.
//
//export NetfishTunnelWake
func NetfishTunnelWake() C.int {
	mu.Lock()
	defer mu.Unlock()
	if wake == nil || wake() != nil {
		return 0
	}
	return 1
}

//export NetfishTunnelFree
func NetfishTunnelFree(s *C.char) { C.free(unsafe.Pointer(s)) }
