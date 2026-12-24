"""Debug Adapter Protocol framing, on private copies of stdin/stdout."""
import codecs
import json
import os
import sys
import threading


class Channel:
    def __init__(self):
        # Keep the real pipes private. Tests, libraries and child processes that
        # touch fd 0/1/2 then cannot corrupt the protocol stream.
        self._in = os.fdopen(os.dup(0), "rb")
        self._out = os.fdopen(os.dup(1), "wb")
        self._lock = threading.Lock()
        self._seq = 0
        self._mid_line = False
        devnull = os.open(os.devnull, os.O_RDONLY)
        os.dup2(devnull, 0)
        os.close(devnull)
        self._pumps = [self._redirect(1, "stdout"), self._redirect(2, "stderr")]
        for stream in (sys.stdout, sys.stderr):
            stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)

    def _redirect(self, fd, category):
        read_end, write_end = os.pipe()
        os.dup2(write_end, fd)
        os.close(write_end)
        thread = threading.Thread(target=self._pump, args=(read_end, category), daemon=True)
        thread.start()
        return thread

    def _pump(self, fd, category):
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        while True:
            data = os.read(fd, 65536)
            text = decoder.decode(data, final=not data)
            if text:
                self.event("output", category=category, output=text)
            if not data:
                return

    def finish_output(self):
        """Close the redirected streams and wait for buffered output to be sent."""
        sys.stdout.flush()
        sys.stderr.flush()
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, 1)
        os.dup2(devnull, 2)
        for pump in self._pumps:
            pump.join(1)  # A leftover child process may still hold the pipe open.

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
            self._mid_line = not body["output"].endswith("\n")
        self._send({"type": "event", "event": name, "body": body})

    def print(self, text, category="console", **extra):
        """Show a line of our own, without appending it to Robot's unfinished line."""
        start = "\n" if self._mid_line else ""
        self.event("output", category=category, output=start + text + "\n", **extra)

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
