"""Command line entry point: python3 -m glyphboard

SPDX-License-Identifier: GPL-2.0-or-later
"""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import threading
from pathlib import Path

from . import __version__
from .engine import Engine
from .power import PowerMonitor
from .session import SessionMonitor
from .server import DEFAULT_PORT, Server
from .state import Schema, Store, load_layout

log = logging.getLogger("glyphboard")

STOP_SIGNALS = {signal.SIGTERM, signal.SIGINT, signal.SIGHUP}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="glyphboard", description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--fake", action="store_true",
                        help="use fake devices, never touch the hardware")
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--version", action="version", version=__version__)
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(levelname)s %(name)s: %(message)s")

    # Blocked here, before any thread exists, so only sigwait() below receives them.
    signal.pthread_sigmask(signal.SIG_BLOCK, STOP_SIGNALS)

    from . import hw
    schema = Schema(load_layout(), hw.EFFECTS)
    engine = Engine(schema, Store(schema),
                    hw.FakeKeyboard if args.fake else hw.Keyboard,
                    hw.FakeLightbar if args.fake else hw.Lightbar)
    web_root = Path(__file__).resolve().parent.parent / "web"
    try:
        server = Server(engine, web_root, args.port)
    except (OSError, OverflowError) as exc:
        log.error("cannot listen on port %s: %s", args.port, exc)
        return 1

    # The first power reading arrives before the engine's first write, so that starting
    # on battery with power saver does not flash the lights.
    monitor = PowerMonitor(engine.set_power, engine.set_suspended)
    if not monitor.start():
        log.warning("power services are slow to answer, starting without them")
    # Not waited for: it only pauses animations.
    session = SessionMonitor(engine.set_presence)
    session.start(timeout=0)
    engine.start()
    threading.Thread(target=server.serve_forever, name="accept", daemon=True).start()
    log.info("ready on http://127.0.0.1:%d%s", server.server_port,
             " (fake devices)" if args.fake else "")

    received = signal.sigwait(STOP_SIGNALS)
    log.info("%s: stopping", signal.Signals(received).name)
    server.shutdown()
    monitor.stop()
    session.stop()
    engine.stop()
    server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
