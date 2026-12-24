"""Debug Adapter Protocol framing, on private copies of stdin/stdout."""
import codecs
import json
import os
import sys
import threading

SYNC = b"\0robot-debug-sync\0"  # Written to a pipe to learn when all before it has been sent


class _Stream:
    """A redirected stdout or stderr. Its output is sent by a thread of its own."""

    def __init__(self, channel, fd, category):
        self._channel = channel
        self._category = category
        self._synced = threading.Event()
        self._read_end, self._write_end = os.pipe()
        os.dup2(self._write_end, fd)
        self._thread = threading.Thread(target=self._pump, daemon=True)
        self._thread.start()

    def sync(self):
        """Wait until everything written so far has been sent."""
        self._synced.clear()
        os.write(self._write_end, SYNC)
        self._synced.wait(1)

    def finish(self):
        os.close(self._write_end)
        self._thread.join(1)  # A leftover child process may still hold the pipe open.

    def _pump(self):
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        pending = b""
        while True:
            data = os.read(self._read_end, 65536)
            *before, pending = (pending + data).split(SYNC)
            for part in before:
                self._send(decoder.decode(part))
                self._synced.set()
            # The rest may end with the first bytes of a marker.
            keep = next((n for n in range(min(len(SYNC) - 1, len(pending)), 0, -1)
                         if pending.endswith(SYNC[:n])), 0) if data else 0
            ready, pending = pending[:len(pending) - keep], pending[len(pending) - keep:]
            self._send(decoder.decode(ready, final=not data))
            if not data:
                return

    def _send(self, text):
        if text:
            self._channel.event("output", category=self._category, output=text)


class Channel:
    def __init__(self):
        # Keep the real pipes private. Tests, libraries and child processes that
        # touch fd 0/1/2 then cannot corrupt the protocol stream.
        self._in = os.fdopen(os.dup(0), "rb")
        self._out = os.fdopen(os.dup(1), "wb")
        self._lock = threading.Lock()
        self._seq = 0
        self._unfinished = None  # Category of the last output, if it did not end its line
        devnull = os.open(os.devnull, os.O_RDONLY)
        os.dup2(devnull, 0)
        os.close(devnull)
        self._sync_lock = threading.Lock()
        self._streams = [_Stream(self, 1, "stdout"), _Stream(self, 2, "stderr")]
        for stream in (sys.stdout, sys.stderr):
            stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)

    def finish_output(self):
        """Close the redirected streams and wait for buffered output to be sent."""
        sys.stdout.flush()
        sys.stderr.flush()
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, 1)
        os.dup2(devnull, 2)
        with self._sync_lock:
            streams, self._streams = self._streams, []
        for stream in streams:
            stream.finish()

    def sync_output(self):
        """Send what was printed so far, so that what we send next comes after it."""
        for stream in (sys.__stdout__, sys.__stderr__):
            try:
                stream.flush()
            except (AttributeError, ValueError):
                pass  # Closed by a library
        with self._sync_lock:
            for stream in self._streams:
                stream.sync()

    def read(self):
        """Return the next message, or None when the client has gone away."""
        length = None
        while True:
            line = self._in.readline()
            if not line:
                return None
            line = line.strip()
            if not line:
                break
            name, _, value = line.partition(b":")
            if name.lower() == b"content-length":
                length = int(value)
        body = self._in.read(length or 0)
        return json.loads(body.decode("utf-8")) if body else None

    def _send(self, message):
        with self._lock:
            self._seq += 1
            message["seq"] = self._seq
            data = json.dumps(message).encode("utf-8")
            try:
                self._out.write(b"Content-Length: %d\r\n\r\n" % len(data) + data)
                self._out.flush()
            except OSError:
                pass  # Client is gone; the reader thread handles shutdown.

    def event(self, name, /, **body):
        if name == "output":
            self._unfinished = None if body["output"].endswith("\n") else body["category"]
        self._send({"type": "event", "event": name, "body": body})

    def print(self, text, category="console", **extra):
        """Show a line of our own, after Robot's output and not on its unfinished line."""
        self.sync_output()
        if self._unfinished:
            # Separate and in the same category: the editor adds it to that line.
            self.event("output", category=self._unfinished, output="\n")
        self.event("output", category=category, output=text + "\n", **extra)

    def respond(self, request, body=None):
        self._send({
            "type": "response", "request_seq": request["seq"], "success": True,
            "command": request["command"], "body": body or {},
        })

    def fail(self, request, message, show=False):
        self._send({
            "type": "response", "request_seq": request["seq"], "success": False,
            "command": request["command"], "message": message,
            "body": {"error": {"id": 1, "format": message.replace("{", "(").replace("}", ")")
                               if show else message, "showUser": show}},
        })
