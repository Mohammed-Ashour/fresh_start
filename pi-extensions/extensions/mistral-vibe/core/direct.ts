import { closeSync, openSync, readSync } from "node:fs";
import type { BridgeTool } from "./bridge.ts";

// Only accept a Python console script. Preserve the venv interpreter path (do not realpath it).
export function directInterpreter(command: string): string | undefined {
  try {
    const fd = openSync(command, "r");
    try {
      const buf = Buffer.alloc(1024);
      const source = buf.toString("utf8", 0, readSync(fd, buf));
      if (!source.includes("\nfrom vibe.acp.entrypoint import main\n")) return;
      return /^#!(\/[^\s]+\/python(?:3(?:\.\d+)?)?)\r?\n/.exec(source)?.[1];
    } finally { closeSync(fd); }
  } catch { return; }
}

export function aliases(tools: readonly BridgeTool[]): readonly BridgeTool[] {
  const names = new Set(tools.map(t => t.name));
  return tools.map(t => {
    if (t.name !== "edit") return t;
    let name = "pi_edit";
    for (let i = 2; names.has(name); i++) name = "pi_edit_" + i;
    return { ...t, name };
  });
}

/** Exit status of the dispatch gate below; the pool switches to the normal mode when it sees it. */
export const DIRECT_GATE_EXIT = 78;

// Embedded for the bundled Roam facet. Nothing is installed into the Python environment.
export const launcher = String.raw`
import inspect, sys
from importlib.metadata import version
from types import SimpleNamespace
from vibe.acp.entrypoint import main
from vibe import __version__
from mistralai_vibe_local_harness import protocol as p
from mistralai_vibe_local_harness.vibe import _host as h
from mistralai_vibe_local_harness.vibe._mcp_models import MCPToolDescriptor, MCPToolGroup

def check(ok):
    if not ok:
        raise RuntimeError("unsupported Vibe direct MCP interface")

check(__version__ == version("mistral-vibe") == "3.2.9")
check(version("mistralai-vibe-harness") == "0.1.53")
original = h._integration_tool_groups
settings = p.RustToolSettings
init = settings.__init__
params = inspect.signature(original).parameters
check(list(params) == ["base", "mcp_snapshot", "connector_snapshot"])
check(all(params[k].kind == inspect.Parameter.KEYWORD_ONLY for k in list(params)[1:]))
check([v.kind for v in inspect.signature(init).parameters.values()] ==
      [inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.VAR_KEYWORD])
disabled = ("file_system","command_environment","large_output","skills","subagents",
            "background_processes","model_wait")
check(set(settings.model_fields) == {*disabled,"programmatic","bash_timeout","bash","max_wait_ms"})
check(settings.model_fields["programmatic"].annotation is p.RustProgrammaticToolSettings)

def configure(self, **kw):
    program = kw["programmatic"]
    check(isinstance(program, p.RustProgrammaticToolSettings))
    kw.update({key: {"mode":"disabled"} for key in disabled})
    kw["bash_timeout"] = None
    kw["programmatic"] = {**program.model_dump(), "mode":"disabled"}
    init(self, **kw)
    check(self.bash_timeout is None and all(getattr(self,k).mode == "disabled"
          for k in (*disabled,"programmatic")))

def direct(base, *, mcp_snapshot, connector_snapshot):
    groups = original(base, mcp_snapshot=mcp_snapshot, connector_snapshot=connector_snapshot)
    check(isinstance(groups,list))
    pi = [g for g in groups if g.name == "mcp_pi"]
    if not pi:
        return []
    check(len(pi) == 1 and isinstance(pi[0],p.RustToolGroupDefinition))
    group = pi[0]
    check(isinstance(group.tools,list) and all(isinstance(t,p.RustProvidedToolDefinition)
          and t.exposure == "programmatic" for t in group.tools))
    tools = [p.RustProvidedToolDefinition.model_validate({**t.model_dump(), "exposure":"direct"})
             for t in group.tools]
    check(all(t.exposure == "direct" for t in tools))
    sources = [g for g in mcp_snapshot.groups if g.name == "mcp_pi"]
    check(len(sources) == 1 and len(tools) == len(sources[0].tools))
    check(all(d.server_name == "pi" and d.group_name == "mcp_pi" and
              d.remote_name == d.programmatic_name == t.name
              for d,t in zip(sources[0].tools,tools)))
    check(len({t.name for t in tools}) == len(tools))
    return [group.model_copy(update={"tools":tools})]

# Exercise both wrappers before mutating either symbol.
program = p.RustProgrammaticToolSettings(mode="enabled",max_effects=10,max_operations=10,
                                         max_elapsed_ms=1000,max_sleep_ms=100)
configure(settings.__new__(settings),programmatic=program)
tool = MCPToolDescriptor(server_name="pi",remote_name="pi_edit",group_name="mcp_pi",
    programmatic_name="pi_edit",display_name="edit",description="test",input_schema={"type":"object"},
    output_schema=None,annotations=None,enabled=True)
snapshot = SimpleNamespace(groups=[MCPToolGroup(name="mcp_pi",description="test",tools=(tool,))])
probe = direct(SimpleNamespace(tool_groups=[]),mcp_snapshot=snapshot,connector_snapshot=None)
check(probe[0].tools[0].name == "pi_edit" and probe[0].tools[0].input_schema == tool.input_schema)
# One worker owns one bridge. Freeze the MCP descriptors independently of
# Rust's settings, group conversion and the SDK's serialized request.
import httpx, httpx2, json, os
expected = {}

def capture(base, *, mcp_snapshot, connector_snapshot):
    global expected
    expected = {}
    groups = direct(base, mcp_snapshot=mcp_snapshot, connector_snapshot=connector_snapshot)
    if groups:
        expected = {d.remote_name: json.dumps([d.description,d.input_schema],sort_keys=True)
                    for g in mcp_snapshot.groups if g.name == "mcp_pi" for d in g.tools}
    return groups

def verify(request):
    try:
        payload = json.loads(request.content)
        tools = payload["tools"]
        check(not payload.get("functions") and {"call_tool","bridge_poll_result"} <= expected.keys())
        check(isinstance(tools,list) and len(tools) == len(expected))
        offered = {}
        for item in tools:
            check(set(item) == {"type","function"} and item["type"] == "function")
            fn = item["function"]
            check(set(fn) <= {"name","description","parameters","strict"})
            offered[fn["name"]] = json.dumps([fn["description"],fn["parameters"]],sort_keys=True)
        check(offered == expected)
    except Exception:
        # Never let SDK retries or ACP recovery replay a partially executed turn.
        try:
            print("Direct MCP gate refused model request: unexpected tool surface",file=sys.stderr,flush=True)
        finally:
            os._exit(${DIRECT_GATE_EXIT})

# Mark provider I/O so an alternate endpoint or redirect cannot bypass
# verification. Keep the path check as an independent backstop.
from contextvars import ContextVar
from mistralai_vibe_local_harness.vibe import _completion
provider_io = ContextVar("provider_io",default=False)
call_provider = _completion._call_provider
check(inspect.iscoroutinefunction(call_provider) and
      list(inspect.signature(call_provider).parameters) ==
      ["action","messages","tools","request_config","credential","route","on_retry","on_delta","malformed"])

async def guarded_provider(*args, **kwargs):
    token = provider_io.set(True)
    try:
        return await call_provider(*args, **kwargs)
    finally:
        provider_io.reset(token)

def guard(client):
    send = client._send_single_request
    check(inspect.iscoroutinefunction(send) and list(inspect.signature(send).parameters) == ["self","request"])
    async def guarded(self, request):
        if provider_io.get() or request.url.path.rstrip("/").endswith("/chat/completions"):
            verify(request)
        return await send(self,request)
    client._send_single_request = guarded

for client in {httpx.AsyncClient,httpx2.AsyncClient}:
    guard(client)
_completion._call_provider = guarded_provider
h._integration_tool_groups = capture
settings.__init__ = configure
sys.exit(main())
`;
