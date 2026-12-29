#!/usr/bin/env python3
"""Loopback-only sdk.v1 test peer. All inputs belong to one temporary fixture."""

import json
import os
import secrets
import signal
import struct
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parent
CASE = json.loads((ROOT / "case.json").read_text())
AGENT = CASE["agent"]
OTHER = "agent-01923f95-0ffc-7763-93c6-c63e19a449f9"
RUN = "run-01923f95-0ffc-7763-93c6-c63e19a449fa"
MODE = CASE["mode"]
TOKEN = secrets.token_urlsafe(32)
STOP = threading.Event()
STREAM = "application/connect+json"


def frame(message, flag=0):
    data = json.dumps(message).encode()
    return struct.pack(">BI", flag, len(data)) + data


def stream():
    ids = {"agentId": AGENT, "runId": RUN}
    finished = dict(ids, status="RUN_LIFECYCLE_STATUS_FINISHED")
    result = dict(finished, result=CASE["key"] if MODE == "echo-key" else "checked")
    done = ids.copy()
    end = {}
    if MODE == "wrong-agent":
        finished["agentId"] = result["agentId"] = OTHER
    if MODE == "wrong-run":
        done["runId"] = "run-01923f95-0ffc-7763-93c6-c63e19a449fb"
    if MODE == "failed":
        finished["status"] = result["status"] = "RUN_LIFECYCLE_STATUS_ERROR"
        result["errorMessage"] = "PRIVATE error"
    if MODE == "end-error":
        end = {"error": {"code": "internal", "message": "PRIVATE trailer"}}
    yield frame({"sdkMessage": {"type": "thinking", "message": {"text": "PRIVATE thought"}}})
    yield frame({"step": {"type": "tool", "step": {"result": "PRIVATE tool output"}}})
    if MODE != "no-result":
        yield frame({"result": dict(finished, result=result)})
    if MODE != "no-done":
        yield frame({"done": done})
    if MODE != "no-end":
        yield frame(end, 2)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_POST(self):
        service, method = self.path.rsplit("/", 1)
        control = method in ("Ping", "GetVersion", "Shutdown")
        if method in ("ListModels", "Me"):
            assert service == "/sdk.v1.SdkCursorService"
        else:
            assert service == ("/sdk.v1.SdkBridgeControlService" if control else "/sdk.v1.SdkAgentService")
        assert self.headers["Authorization"] == "Bearer " + TOKEN
        data = self.rfile.read(int(self.headers["Content-Length"]))
        if method == "Send":
            assert self.headers.get_content_type() == STREAM
            assert struct.unpack(">BI", data[:5]) == (0, len(data) - 5)
            data = data[5:]
        else:
            assert self.headers.get_content_type() == "application/json"
        request = json.loads(data)
        reply = {}
        if method in ("ListModels", "Me"):
            assert request.pop("options") == {"apiKey": CASE["key"]}
            param = {"id": "optimize_for", "values": [{"value": "balanced"}]}
            models = [{"id": "auto-smart", "parameters": [param]}] if MODE == "ok" else [{"id": "auto"}]
            reply = {"items": models} if method == "ListModels" else {"user": {"userId": "1"}}
        elif method in ("CreateAgent", "ResumeAgent"):
            options = request["options"]
            assert options.pop("apiKey") == CASE["key"]
            model = {"id": "auto-smart", "params": [{"id": "optimize_for", "value": "balanced"}]}
            assert options["model"] == (model if MODE == "ok" else {"id": "auto"})
            assert sorted(options["disallowedTools"]) == ["mcp", "shell", "task"]
            tools = [] if MODE == "chat-only" else ["glob", "grep", "ls", "read"]
            assert sorted(options["tools"]["names"]) == tools
            assert not any(options.get(k) for k in ("cloud", "agents", "mcpServers"))
            local = options["local"]
            folder = ".veon/grok-discussions/chat-test" if MODE == "chat-only" else "workspace"
            assert [Path(p).resolve() for p in local["cwd"]] == [ROOT / folder]
            assert local["sandboxOptions"]["enabled"] is True
            assert not local.get("customTools") and not local.get("dirs")
            if method == "ResumeAgent":
                assert request["agentId"] == AGENT
            reply = {"agentId": OTHER if MODE == "wrong-resume" else AGENT}
        elif method == "Send":
            assert request["agentId"] == AGENT
            assert request["message"] == {"text": CASE["prompt"]}
            assert not request.get("options", {}).get("mcpServers")
        elif method == "CancelRun":
            assert request == {"agentId": AGENT, "runId": RUN}
        elif method == "CloseAgent":
            assert request == {"agentId": AGENT}
        elif method == "Ping":
            reply = {"message": "pong"}
        elif method == "GetVersion":
            reply = {"bridgeVersion": "1.0.0", "protocolVersion": "sdk.v1"}
        else:
            assert method == "Shutdown"
        assert CASE["key"] not in json.dumps(request)
        with (ROOT / "methods").open("a") as log:
            print(method, file=log)

        is_stream = method == "Send"
        data = b"".join(stream()) if is_stream else json.dumps(reply).encode()
        prefix = b""
        if is_stream and MODE == "cancel":
            payload = {"agent_id": AGENT, "run_id": RUN, "text": "PRIVATE tool arguments"}
            prefix = frame({"sdkMessage": {"type": "tool_call", "message": payload}})
        self.send_response(200)
        self.send_header("Content-Type", STREAM if is_stream else "application/json")
        self.send_header("Content-Length", str(len(prefix) + len(data)))
        self.end_headers()
        if is_stream:
            # The client must handle a frame header split across reads.
            self.wfile.write(prefix + data[:3])
            self.wfile.flush()
            if MODE == "cancel":
                STOP.wait(12)
                return
            data = data[3:]
        self.wfile.write(data)
        if method == "Shutdown":
            STOP.set()


signal.alarm(20)
os.umask(0o077)
assert not any(CASE[k] in " ".join(sys.argv) for k in ("prompt", "key"))
auth = ROOT / ("cursor-sdk-bridge-" + str(os.getpid())) / "auth-token"
auth.parent.mkdir()
auth.write_text(TOKEN + "\n")
with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
    host, port = server.server_address
    ready = dict(schemaVersion=1, serverVersion="1.0.0", pid=os.getpid(),
                 transport="tcp", protocol="connect", host=host, port=port,
                 url=f"http://{host}:{port}", authTokenFile=str(auth),
                 workspaceRef=str(ROOT / "workspace"))
    print("PRIVATE diagnostics", file=sys.stderr, flush=True)
    print("cursor-sdk-bridge ready " + json.dumps(ready), file=sys.stderr, flush=True)
    server.timeout = 0.05
    while not STOP.is_set():
        server.handle_request()
