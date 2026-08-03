import { afterEach, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import net, { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalPlatform = process.platform;
const originalCreateConnection = net.createConnection;
const originalEnvironment = {
  HERDR_ENV: process.env.HERDR_ENV,
  HERDR_OMP_IDLE_DEBOUNCE_MS: process.env.HERDR_OMP_IDLE_DEBOUNCE_MS,
  HERDR_PANE_ID: process.env.HERDR_PANE_ID,
  HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
};

let server: Server | undefined;
let socketPath: string | undefined;
let importCounter = 0;

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    if (!server) {
      resolve();
      return;
    }
    server.close((error) => (error ? reject(error) : resolve()));
  });
  server = undefined;

  if (socketPath) {
    await rm(socketPath, { force: true });
    socketPath = undefined;
  }

  Object.defineProperty(process, "platform", { value: originalPlatform });
  net.createConnection = originalCreateConnection;
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

const integrations = [
  { name: "Pi", modulePath: "./pi/herdr-agent-state.ts" },
  { name: "Oh My Pi", modulePath: "./omp/herdr-agent-state.ts" },
] as const;

const socketPlugins = [
  {
    name: "OpenCode",
    modulePath: "./opencode/herdr-agent-state.js",
    sessionID: "opencode-session",
  },
  { name: "Kilo", modulePath: "./kilo/herdr-agent-state.js", sessionID: "kilo-session" },
] as const;

test("Pi managed integration metadata is version 11 and requires shutdown cleanup", async () => {
  const [asset, integrationModule, integrationTests] = await Promise.all([
    readFile(new URL("./pi/herdr-agent-state.ts", import.meta.url), "utf8"),
    readFile(new URL("../mod.rs", import.meta.url), "utf8"),
    readFile(new URL("../tests.rs", import.meta.url), "utf8"),
  ]);

  expect(asset).toContain("// HERDR_INTEGRATION_VERSION=11");
  expect(integrationModule).toContain("const PI_INTEGRATION_VERSION: u32 = 11;");
  expect(integrationModule).toContain("const OMP_INTEGRATION_VERSION: u32 = 8;");
  expect(integrationTests).toContain(
    'assert!(PI_EXTENSION_ASSET.contains("pi.on(\\"session_shutdown\\""));',
  );
});

function importFresh(modulePath: string) {
  importCounter += 1;
  return import(`${modulePath}?test=${importCounter}`);
}

type Handler = (event: unknown, context: unknown) => unknown;

function createExtensionHarness() {
  const handlers = new Map<string, Handler>();
  const eventHandlers = new Map<string, Handler>();
  return {
    handlers,
    eventHandlers,
    pi: {
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
      },
      events: {
        on(event: string, handler: Handler) {
          eventHandlers.set(event, handler);
          return () => {
            if (eventHandlers.get(event) === handler) eventHandlers.delete(event);
          };
        },
      },
    },
  };
}

function configureIntegrationEnvironment(recordingSocketPath: string) {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = recordingSocketPath;
  process.env.HERDR_PANE_ID = "test:p1";
}

function captureConnectionEndpoint() {
  let connectedEndpoint: unknown;
  net.createConnection = ((...args: unknown[]) => {
    connectedEndpoint = args[0];
    return Reflect.apply(originalCreateConnection, net, args);
  }) as typeof net.createConnection;
  return () => connectedEndpoint;
}

async function startRecordingServer(name: string): Promise<unknown[]> {
  const recordingSocketPath = join(tmpdir(), `herdr-${name}-${process.pid}.sock`);
  socketPath = recordingSocketPath;
  await rm(recordingSocketPath, { force: true });

  const requests: unknown[] = [];
  const recordingServer = createServer((socket) => {
    let input = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline === -1) {
        return;
      }
      requests.push(JSON.parse(input.slice(0, newline)));
      socket.end("{}\n");
    });
  });
  server = recordingServer;
  await new Promise<void>((resolve, reject) => {
    recordingServer.once("error", reject);
    recordingServer.listen(recordingSocketPath, resolve);
  });
  configureIntegrationEnvironment(recordingSocketPath);
  return requests;
}

for (const socketPlugin of socketPlugins) {
  test(`${socketPlugin.name} maps the Windows socket marker path to a named pipe endpoint`, async () => {
    const markerPath = `herdr-${socketPlugin.name.toLowerCase()}-${process.pid}.sock`;
    configureIntegrationEnvironment(markerPath);
    Object.defineProperty(process, "platform", { value: "win32" });
    const connectedEndpoint = captureConnectionEndpoint();

    const { HerdrAgentStatePlugin } = await importFresh(socketPlugin.modulePath);
    const plugin = await HerdrAgentStatePlugin();
    await plugin.event({
      event: {
        type: "session.updated",
        properties: { sessionID: socketPlugin.sessionID },
      },
    });

    expect(connectedEndpoint()).toBe(`\\\\.\\pipe\\${markerPath}`);
  });
}

test("OpenCode stays disabled without the Herdr socket environment", async () => {
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "test:p1";
  delete process.env.HERDR_SOCKET_PATH;

  const { HerdrAgentStatePlugin } = await importFresh("./opencode/herdr-agent-state.js");

  expect(await HerdrAgentStatePlugin()).toEqual({});
});

for (const integration of integrations) {
  test(`${integration.name} maps the Windows socket marker path to a named pipe endpoint`, async () => {
    const markerPath = `herdr-${integration.name.toLowerCase().replaceAll(" ", "-")}-${process.pid}.sock`;
    configureIntegrationEnvironment(markerPath);
    Object.defineProperty(process, "platform", { value: "win32" });
    const connectedEndpoint = captureConnectionEndpoint();
    const { handlers, pi } = createExtensionHarness();

    const { default: install } = await importFresh(integration.modulePath);
    install(pi);
    await handlers.get("session_start")?.(
      { reason: "startup" },
      {
        hasUI: true,
        isIdle: () => true,
        sessionManager: {
          getSessionFile: () => undefined,
          getSessionId: () => "test-session",
        },
      },
    );

    expect(connectedEndpoint()).toBe(`\\\\.\\pipe\\${markerPath}`);
  });

  test(`${integration.name} reload preserves working state when the agent is active`, async () => {
    const requests = await startRecordingServer(
      integration.name.toLowerCase().replaceAll(" ", "-"),
    );
    const { handlers, pi } = createExtensionHarness();

    const { default: install } = await importFresh(integration.modulePath);
    install(pi);

    const sessionStart = handlers.get("session_start");
    expect(sessionStart).toBeDefined();
    await sessionStart?.(
      { reason: "reload" },
      {
        hasUI: true,
        isIdle: () => false,
        sessionManager: {
          getSessionFile: () => undefined,
          getSessionId: () => undefined,
        },
      },
    );

    const reportedState = () => {
      for (const request of requests) {
        if (!isRecord(request) || request.method !== "pane.report_agent") {
          continue;
        }
        const params = request.params;
        if (isRecord(params) && typeof params.state === "string") {
          return params.state;
        }
      }
      return undefined;
    };

    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline && reportedState() === undefined) {
      await Bun.sleep(5);
    }

    expect(reportedState()).toBe("working");
  });
}

test("OMP accepts POSIX and Windows session paths", async () => {
  const { isAbsoluteSessionPath } = await importFresh("./omp/herdr-agent-state.ts");

  expect(isAbsoluteSessionPath("/tmp/omp-session.jsonl")).toBe(true);
  expect(isAbsoluteSessionPath("C:\\Users\\User\\.omp\\agent\\sessions\\omp-session.jsonl")).toBe(
    true,
  );
  expect(isAbsoluteSessionPath("C:/Users/User/.omp/agent/sessions/omp-session.jsonl")).toBe(true);
  expect(isAbsoluteSessionPath("relative/omp-session.jsonl")).toBe(false);
});

test("Pi reports idle only after the agent settles", async () => {
  const requests = await startRecordingServer("pi-settled");
  const { handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  expect(completionHandlers(handlers)).toEqual(["agent_settled"]);
  let idle = true;
  const context = piContext(() => idle);
  await handlers.get("session_start")?.({ reason: "startup" }, context);
  await waitFor(() => requestStates(requests).length === 1);

  idle = false;
  handlers.get("agent_start")?.({}, context);
  await waitFor(() => requestStates(requests).length === 2);
  expect(requestStates(requests)).toEqual(["idle", "working"]);
  expect(handlers.has("agent_end")).toBe(false);

  const requestCountBeforeStaleSettlement = requests.length;
  handlers.get("agent_settled")?.({}, context);
  await Bun.sleep(25);
  expect(requests).toHaveLength(requestCountBeforeStaleSettlement);
  expect(requestStates(requests)).toEqual(["idle", "working"]);

  idle = true;
  handlers.get("agent_settled")?.({}, context);
  await waitFor(() => requestStates(requests).length === 3);
  expect(requestStates(requests)).toEqual(["idle", "working", "idle"]);
});

test("Pi goes working while delegated children are active, then idle once only pending remains", async () => {
  const requests = await startRecordingServer("pi-child-running");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);

  emitSubagentActivity(eventHandlers, 1, 0, 10);
  await waitFor(() => requestStates(requests).length === 2);
  emitSubagentActivity(eventHandlers, 0, 1, 11);
  await waitFor(() => requestStates(requests).length === 3);

  expect(requestStates(requests)).toEqual(["idle", "working", "idle"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    "delegated: 1 active, 0 terminal pending",
    "delegated: 0 active, 1 terminal pending",
  ]);
});

test("Pi tracks overlapping delegated children, working while any remain active", async () => {
  const requests = await startRecordingServer("pi-child-overlap");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);

  emitSubagentActivity(eventHandlers, 2, 0, 20);
  await waitFor(() => requestStates(requests).length === 2);
  emitSubagentActivity(eventHandlers, 1, 1, 21);
  await waitFor(() => requestStates(requests).length === 3);
  emitSubagentActivity(eventHandlers, 0, 2, 22);
  await waitFor(() => requestStates(requests).length === 4);
  emitSubagentActivity(eventHandlers, 0, 0, 23);
  await waitFor(() => requestStates(requests).length === 5);

  expect(requestStates(requests)).toEqual(["idle", "working", "working", "idle", "idle"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    "delegated: 2 active, 0 terminal pending",
    "delegated: 1 active, 1 terminal pending",
    "delegated: 0 active, 2 terminal pending",
    undefined,
  ]);
});

test("Pi goes working while a background terminal is running, then idle once it stops", async () => {
  const requests = await startRecordingServer("pi-background-running");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  expect(eventHandlers.has("background-terminals:status")).toBe(true);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);

  emitBackgroundStatus(eventHandlers, 1, 70);
  await waitFor(() => requestStates(requests).length === 2);
  emitBackgroundStatus(eventHandlers, 0, 71);
  await waitFor(() => requestStates(requests).length === 3);

  expect(requestStates(requests)).toEqual(["idle", "working", "idle"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    "background: 1 running",
    undefined,
  ]);
});

test("Pi combines delegated and background counts in one sanitized message", async () => {
  const requests = await startRecordingServer("pi-background-combined");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);

  emitSubagentActivity(eventHandlers, 1, 0, 80);
  await waitFor(() => requestStates(requests).length === 2);
  emitBackgroundStatus(eventHandlers, 2, 81);
  await waitFor(() => requestStates(requests).length === 3);

  expect(requestStates(requests)).toEqual(["idle", "working", "working"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    "delegated: 1 active, 0 terminal pending",
    "delegated: 1 active, 0 terminal pending, background: 2 running",
  ]);
});

test("Pi ignores malformed, foreign, and stale background terminal status payloads", async () => {
  const requests = await startRecordingServer("pi-background-invalid");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);
  const status = eventHandlers.get("background-terminals:status");
  expect(status).toBeDefined();

  status?.(null, undefined);
  status?.({ version: 2, source: "background-terminals", running: 1, seq: 90 }, undefined);
  status?.({ version: 1, source: "background-terminal", running: 1, seq: 90 }, undefined);
  status?.({ version: 1, source: "background-terminals", running: -1, seq: 90 }, undefined);
  status?.({ version: 1, source: "background-terminals", running: 0.5, seq: 90 }, undefined);
  status?.({ version: 1, source: "background-terminals", running: 1, seq: Number.NaN }, undefined);
  status?.({ version: 1, source: "background-terminals", running: 1, seq: -1 }, undefined);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle"]);

  emitBackgroundStatus(eventHandlers, 1, 91);
  await waitFor(() => requestStates(requests).length === 2);
  emitBackgroundStatus(eventHandlers, 0, 90);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle", "working"]);
});

test("Pi gives ask-user blocked precedence over a running background terminal", async () => {
  const requests = await startRecordingServer("pi-ask-user-background");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);
  emitBackgroundStatus(eventHandlers, 1, 100);
  await waitFor(() => requestStates(requests).length === 2);
  expect(requestStates(requests)).toEqual(["idle", "working"]);

  emitRootBlocked(eventHandlers, true, 100);
  await waitFor(() => requestStates(requests).length === 3);
  expect(requestStates(requests)).toEqual(["idle", "working", "blocked"]);

  emitRootBlocked(eventHandlers, false, 101);
  await waitFor(() => requestStates(requests).length === 4);
  expect(requestStates(requests)).toEqual(["idle", "working", "blocked", "working"]);
});

test("Pi keeps the pane working while delegated children remain active past root settle", async () => {
  const requests = await startRecordingServer("pi-child-diagnostics");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  let idle = true;
  const context = piContext(() => idle);
  await handlers.get("session_start")?.({ reason: "startup" }, context);
  await waitFor(() => requestStates(requests).length === 1);

  idle = false;
  handlers.get("agent_start")?.({}, context);
  await waitFor(() => requestStates(requests).length === 2);
  eventHandlers.get("subagents:activity")?.(
    {
      version: 1,
      source: "subagents",
      active: 2,
      pending: 1,
      seq: 30,
      result: "TOP SECRET CHILD OUTPUT",
    },
    undefined,
  );
  await waitFor(() => requestStates(requests).length === 3);

  expect(requestStates(requests)).toEqual(["idle", "working", "working"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    undefined,
    "delegated: 2 active, 1 terminal pending",
  ]);
  expect(JSON.stringify(requests)).not.toContain("TOP SECRET CHILD OUTPUT");

  // Root loop settles, but children are still active: the pane must stay working.
  idle = true;
  handlers.get("agent_settled")?.({}, context);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle", "working", "working"]);

  // Children finish (active drops to 0); terminal-pending-only is idle.
  emitSubagentActivity(eventHandlers, 0, 1, 31);
  await waitFor(() => requestStates(requests).length === 4);
  expect(requestStates(requests)).toEqual(["idle", "working", "working", "idle"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    undefined,
    "delegated: 2 active, 1 terminal pending",
    "delegated: 0 active, 1 terminal pending",
  ]);
});

test("Pi ignores malformed, foreign, and stale delegated activity payloads", async () => {
  const requests = await startRecordingServer("pi-child-invalid");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "reload" }, piContext(() => false));
  await waitFor(() => requestStates(requests).length === 1);
  const activity = eventHandlers.get("subagents:activity");
  expect(activity).toBeDefined();
  activity?.(null, undefined);
  activity?.({ version: 2, source: "subagents", active: 1, pending: 0, seq: 40 }, undefined);
  activity?.({ version: 1, source: "workflows", active: 1, pending: 0, seq: 40 }, undefined);
  activity?.({ version: 1, source: "subagents", active: -1, pending: 0, seq: 40 }, undefined);
  activity?.({ version: 1, source: "subagents", active: 0.5, pending: 0, seq: 40 }, undefined);
  activity?.({ version: 1, source: "subagents", active: 1, pending: -1, seq: 40 }, undefined);
  activity?.({ version: 1, source: "subagents", active: 1, pending: 0.5, seq: 40 }, undefined);
  activity?.({ version: 1, source: "subagents", active: 1, pending: 0, seq: Number.NaN }, undefined);
  activity?.({ version: 1, source: "subagents", active: 1, pending: 0, seq: -1 }, undefined);
  activity?.({ version: 1, source: "subagents", active: 1, pending: 0, seq: 0.5 }, undefined);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["working"]);
  expect(requestMessages(requests)).toEqual([undefined]);

  emitSubagentActivity(eventHandlers, 1, 2, 41);
  await waitFor(() => requestStates(requests).length === 2);
  emitSubagentActivity(eventHandlers, 0, 0, 40);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["working", "working"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    "delegated: 1 active, 2 terminal pending",
  ]);
});

test("Pi clears child activity listeners across shutdown and reload", async () => {
  const requests = await startRecordingServer("pi-child-reload");
  const first = createExtensionHarness();
  const { default: installFirst } = await importFresh("./pi/herdr-agent-state.ts");
  installFirst(first.pi);

  await first.handlers.get("session_start")?.(
    { reason: "startup" },
    piContext(() => true),
  );
  await waitFor(() => requestStates(requests).length === 1);
  emitSubagentActivity(first.eventHandlers, 1, 0, 50);
  await waitFor(() => requestStates(requests).length === 2);
  expect(requestStates(requests)).toEqual(["idle", "working"]);

  await first.handlers.get("session_shutdown")?.({ reason: "reload" }, undefined);
  expect(first.eventHandlers.has("subagents:activity")).toBe(false);
  expect(first.eventHandlers.has("background-terminals:status")).toBe(false);
  expect(first.eventHandlers.has("root:blocked")).toBe(false);
  expect(first.eventHandlers.has("herdr:blocked")).toBe(false);

  const second = createExtensionHarness();
  const { default: installSecond } = await importFresh("./pi/herdr-agent-state.ts");
  installSecond(second.pi);
  await second.handlers.get("session_start")?.(
    { reason: "reload" },
    piContext(() => true),
  );
  await waitFor(() => requestStates(requests).length === 3);
  expect(requestStates(requests)).toEqual(["idle", "working", "idle"]);
});

test("Pi ignores child activity in headless and non-Herdr sessions", async () => {
  const requests = await startRecordingServer("pi-child-headless");
  const headless = createExtensionHarness();
  const { default: installHeadless } = await importFresh("./pi/herdr-agent-state.ts");
  installHeadless(headless.pi);
  await headless.handlers.get("session_start")?.(
    { reason: "startup" },
    { ...piContext(() => true), hasUI: false },
  );
  emitSubagentActivity(headless.eventHandlers, 1, 0, 60);
  emitRootBlocked(headless.eventHandlers, true, 60);
  await Bun.sleep(25);
  expect(requests).toEqual([]);

  delete process.env.HERDR_ENV;
  const disabled = createExtensionHarness();
  const { default: installDisabled } = await importFresh("./pi/herdr-agent-state.ts");
  installDisabled(disabled.pi);
  expect(disabled.handlers.size).toBe(0);
  expect(disabled.eventHandlers.size).toBe(0);
});

test("Pi maps the canonical ask-user blocked timeline to sanitized state requests", async () => {
  const requests = await startRecordingServer("pi-ask-user-timeline");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  expect(eventHandlers.has("root:blocked")).toBe(true);
  expect(eventHandlers.has("herdr:blocked")).toBe(false);

  let idle = true;
  const context = piContext(() => idle);
  await handlers.get("session_start")?.({ reason: "startup" }, context);
  await waitFor(() => requestStates(requests).length === 1);

  idle = false;
  handlers.get("agent_start")?.({}, context);
  await waitFor(() => requestStates(requests).length === 2);

  eventHandlers.get("root:blocked")?.(
    {
      version: 1,
      source: "ask-user",
      blocked: true,
      seq: 1,
      label: "What is the secret launch code?",
    },
    context,
  );
  await waitFor(() => requestStates(requests).length === 3);

  emitRootBlocked(eventHandlers, false, 2);
  await waitFor(() => requestStates(requests).length === 4);

  idle = true;
  handlers.get("agent_settled")?.({}, context);
  await waitFor(() => requestStates(requests).length === 5);

  expect(requestStates(requests)).toEqual([
    "idle",
    "working",
    "blocked",
    "working",
    "idle",
  ]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    undefined,
    "waiting for user input",
    undefined,
    undefined,
  ]);
  expect(JSON.stringify(requests)).not.toContain("secret launch code");
});

test("Pi ignores malformed, foreign, stale, and duplicate ask-user blocked events", async () => {
  const requests = await startRecordingServer("pi-ask-user-invalid");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);
  const blocked = eventHandlers.get("root:blocked");
  expect(blocked).toBeDefined();

  blocked?.(null, undefined);
  blocked?.({ version: 2, source: "ask-user", blocked: true, seq: 100 }, undefined);
  blocked?.({ version: 1, source: "ask_user", blocked: true, seq: 100 }, undefined);
  blocked?.({ version: 1, source: "approval", blocked: true, seq: 100 }, undefined);
  blocked?.({ version: 1, source: "ask-user", blocked: "yes", seq: 100 }, undefined);
  blocked?.({ version: 1, source: "ask-user", blocked: true, seq: -1 }, undefined);
  blocked?.({ version: 1, source: "ask-user", blocked: true, seq: 0.5 }, undefined);
  blocked?.({
    version: 1,
    source: "ask-user",
    blocked: true,
    seq: Number.MAX_SAFE_INTEGER + 1,
  }, undefined);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle"]);

  emitRootBlocked(eventHandlers, true, 1);
  await waitFor(() => requestStates(requests).length === 2);
  emitRootBlocked(eventHandlers, true, 1);
  emitRootBlocked(eventHandlers, true, 2);
  emitRootBlocked(eventHandlers, false, 1);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle", "blocked"]);

  emitRootBlocked(eventHandlers, false, 3);
  await waitFor(() => requestStates(requests).length === 3);
  expect(requestStates(requests)).toEqual(["idle", "blocked", "idle"]);
});

test("Pi settlement cannot downgrade canonical ask-user blocked state", async () => {
  const requests = await startRecordingServer("pi-ask-user-settled");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  let idle = true;
  const context = piContext(() => idle);
  await handlers.get("session_start")?.({ reason: "startup" }, context);
  await waitFor(() => requestStates(requests).length === 1);
  idle = false;
  handlers.get("agent_start")?.({}, context);
  await waitFor(() => requestStates(requests).length === 2);
  emitRootBlocked(eventHandlers, true, 10);
  await waitFor(() => requestStates(requests).length === 3);

  idle = true;
  handlers.get("agent_settled")?.({}, context);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle", "working", "blocked"]);

  emitRootBlocked(eventHandlers, false, 11);
  await waitFor(() => requestStates(requests).length === 4);
  expect(requestStates(requests)).toEqual(["idle", "working", "blocked", "idle"]);
});

test("Pi gives ask-user blocked precedence over children and unblocks to idle", async () => {
  const requests = await startRecordingServer("pi-ask-user-child");
  const { eventHandlers, handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  await handlers.get("session_start")?.({ reason: "startup" }, piContext(() => true));
  await waitFor(() => requestStates(requests).length === 1);
  emitSubagentActivity(eventHandlers, 1, 0, 20);
  await waitFor(() => requestStates(requests).length === 2);
  expect(requestStates(requests)).toEqual(["idle", "working"]);

  emitRootBlocked(eventHandlers, true, 20);
  await waitFor(() => requestStates(requests).length === 3);
  emitSubagentActivity(eventHandlers, 0, 1, 21);
  await Bun.sleep(25);
  expect(requestStates(requests)).toEqual(["idle", "working", "blocked"]);

  emitRootBlocked(eventHandlers, false, 21);
  await waitFor(() => requestStates(requests).length === 4);
  expect(requestStates(requests)).toEqual(["idle", "working", "blocked", "idle"]);
  expect(requestMessages(requests)).toEqual([
    undefined,
    "delegated: 1 active, 0 terminal pending",
    "waiting for user input",
    "delegated: 0 active, 1 terminal pending",
  ]);
});

test("Pi clears canonical blocked listeners and sequence across reload", async () => {
  const requests = await startRecordingServer("pi-ask-user-reload");
  const first = createExtensionHarness();
  const { default: installFirst } = await importFresh("./pi/herdr-agent-state.ts");
  installFirst(first.pi);

  await first.handlers.get("session_start")?.(
    { reason: "startup" },
    piContext(() => true),
  );
  await waitFor(() => requestStates(requests).length === 1);
  emitRootBlocked(first.eventHandlers, true, 99);
  await waitFor(() => requestStates(requests).length === 2);
  await first.handlers.get("session_shutdown")?.({ reason: "reload" }, undefined);
  expect(first.eventHandlers.has("root:blocked")).toBe(false);

  const second = createExtensionHarness();
  const { default: installSecond } = await importFresh("./pi/herdr-agent-state.ts");
  installSecond(second.pi);
  await second.handlers.get("session_start")?.(
    { reason: "reload" },
    piContext(() => true),
  );
  await waitFor(() => requestStates(requests).length === 3);
  emitRootBlocked(second.eventHandlers, true, 0);
  await waitFor(() => requestStates(requests).length === 4);
  emitRootBlocked(second.eventHandlers, false, 1);
  await waitFor(() => requestStates(requests).length === 5);

  expect(requestStates(requests)).toEqual([
    "idle",
    "blocked",
    "idle",
    "blocked",
    "idle",
  ]);
});

test("Pi reports the session replacement source", async () => {
  const requests = await startRecordingServer("pi-session-source");
  const { handlers, pi } = createExtensionHarness();

  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  const sessionStart = handlers.get("session_start");
  expect(sessionStart).toBeDefined();
  await sessionStart?.(
    { reason: "new" },
    {
      hasUI: true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => "/tmp/pi-new.jsonl",
        getSessionId: () => "pi-new",
      },
    },
  );

  const reportedSession = () =>
    requests.find((request) => isRecord(request) && request.method === "pane.report_agent_session");
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline && reportedSession() === undefined) {
    await Bun.sleep(5);
  }

  const request = reportedSession();
  expect(request).toBeDefined();
  expect(isRecord(request) && isRecord(request.params) ? request.params.session_start_source : null)
    .toBe("new");
});

test("Pi waits for a replacement session report before publishing state", async () => {
  const recordingSocketPath = join(tmpdir(), `herdr-pi-session-order-${process.pid}.sock`);
  socketPath = recordingSocketPath;
  await rm(recordingSocketPath, { force: true });

  const requests: unknown[] = [];
  let acknowledgeSessionReport: (() => void) | undefined;
  const recordingServer = createServer((socket) => {
    let input = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const request = JSON.parse(input.slice(0, newline));
      requests.push(request);
      if (isRecord(request) && request.method === "pane.report_agent_session") {
        acknowledgeSessionReport = () => socket.end("{}\n");
        return;
      }
      socket.end("{}\n");
    });
  });
  server = recordingServer;
  await new Promise<void>((resolve, reject) => {
    recordingServer.once("error", reject);
    recordingServer.listen(recordingSocketPath, resolve);
  });

  configureIntegrationEnvironment(recordingSocketPath);
  const { handlers, pi } = createExtensionHarness();
  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  const sessionStart = handlers.get("session_start");
  expect(sessionStart).toBeDefined();
  const sessionStartResult = sessionStart?.(
    { reason: "new" },
    {
      hasUI: true,
      isIdle: () => false,
      sessionManager: {
        getSessionFile: () => "/tmp/pi-new.jsonl",
        getSessionId: () => "pi-new",
      },
    },
  );

  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline && acknowledgeSessionReport === undefined) {
    await Bun.sleep(5);
  }
  expect(acknowledgeSessionReport).toBeDefined();
  expect(
    requests.some((request) => isRecord(request) && request.method === "pane.report_agent"),
  ).toBe(false);

  acknowledgeSessionReport?.();
  await sessionStartResult;

  const stateDeadline = Date.now() + 1_000;
  while (
    Date.now() < stateDeadline &&
    !requests.some((request) => isRecord(request) && request.method === "pane.report_agent")
  ) {
    await Bun.sleep(5);
  }
  expect(requests.map((request) => (isRecord(request) ? request.method : undefined))).toEqual([
    "pane.report_agent_session",
    "pane.report_agent",
  ]);
});

async function startDroppedFirstResponseServer(name: string) {
  const recordingSocketPath = join(tmpdir(), `herdr-${name}-${process.pid}.sock`);
  socketPath = recordingSocketPath;
  await rm(recordingSocketPath, { force: true });

  let connectionCount = 0;
  const attemptedRequests: unknown[] = [];
  const deliveredRequests: unknown[] = [];
  const recordingServer = createServer((socket) => {
    connectionCount += 1;
    const connectionNumber = connectionCount;
    let input = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const request = JSON.parse(input.slice(0, newline));
      attemptedRequests.push(request);
      if (connectionNumber === 1) {
        return;
      }
      deliveredRequests.push(request);
      socket.end("{}\n");
    });
  });
  server = recordingServer;
  await new Promise<void>((resolve, reject) => {
    recordingServer.once("error", reject);
    recordingServer.listen(recordingSocketPath, resolve);
  });

  configureIntegrationEnvironment(recordingSocketPath);
  return {
    attemptedRequests,
    deliveredRequests,
    connectionCount: () => connectionCount,
  };
}

test("Oh My Pi retries working before a queued idle state", async () => {
  const { attemptedRequests } = await startDroppedFirstResponseServer("omp-retry");
  process.env.HERDR_OMP_IDLE_DEBOUNCE_MS = "0";
  const { handlers, pi } = createExtensionHarness();

  const { default: install } = await importFresh("./omp/herdr-agent-state.ts");
  install(pi);

  const context = {
    hasUI: true,
    isIdle: () => false,
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => undefined,
    },
  };
  handlers.get("session_start")?.({ reason: "startup" }, context);
  handlers.get("agent_end")?.({ messages: [] }, context);

  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && attemptedRequests.length < 3) {
    await Bun.sleep(5);
  }

  expect(attemptedRequests).toHaveLength(3);
  expect(attemptedRequests[1]).toEqual(attemptedRequests[0]);
  expect(requestState(attemptedRequests[0])).toBe("working");
  expect(requestState(attemptedRequests[2])).toBe("idle");
});

test("Pi retries working state after an unanswered socket attempt", async () => {
  const { attemptedRequests, deliveredRequests, connectionCount } =
    await startDroppedFirstResponseServer("pi-retry");
  const { handlers, pi } = createExtensionHarness();

  const { default: install } = await importFresh("./pi/herdr-agent-state.ts");
  install(pi);

  const sessionStart = handlers.get("session_start");
  expect(sessionStart).toBeDefined();
  await sessionStart?.(
    { reason: "startup" },
    {
      hasUI: true,
      isIdle: () => false,
      sessionManager: {
        getSessionFile: () => undefined,
        getSessionId: () => undefined,
      },
    },
  );

  const reportedWorking = () =>
    deliveredRequests.some((request) => {
      if (!isRecord(request) || request.method !== "pane.report_agent") {
        return false;
      }
      const params = request.params;
      return isRecord(params) && params.state === "working";
    });

  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline && !reportedWorking()) {
    await Bun.sleep(5);
  }

  expect(connectionCount()).toBeGreaterThanOrEqual(2);
  expect(attemptedRequests.length).toBeGreaterThanOrEqual(2);
  expect(attemptedRequests[1]).toEqual(attemptedRequests[0]);
  expect(reportedWorking()).toBe(true);
});

function completionHandlers(handlers: Map<string, Handler>): string[] {
  return ["agent_end", "agent_settled"].filter((event) => handlers.has(event));
}

function piContext(isIdle: () => boolean) {
  return {
    hasUI: true,
    isIdle,
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionId: () => undefined,
    },
  };
}

function emitSubagentActivity(
  eventHandlers: Map<string, Handler>,
  active: number,
  pending: number,
  seq: number,
) {
  eventHandlers.get("subagents:activity")?.(
    { version: 1, source: "subagents", active, pending, seq },
    undefined,
  );
}

function emitBackgroundStatus(
  eventHandlers: Map<string, Handler>,
  running: number,
  seq: number,
) {
  eventHandlers.get("background-terminals:status")?.(
    { version: 1, source: "background-terminals", running, seq },
    undefined,
  );
}

function emitRootBlocked(
  eventHandlers: Map<string, Handler>,
  blocked: boolean,
  seq: number,
) {
  eventHandlers.get("root:blocked")?.(
    { version: 1, source: "ask-user", blocked, seq },
    undefined,
  );
}

function requestStates(requests: unknown[]): unknown[] {
  return requests
    .filter((request) => isRecord(request) && request.method === "pane.report_agent")
    .map(requestState);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !predicate()) {
    await Bun.sleep(5);
  }
  expect(predicate()).toBe(true);
}

function requestState(request: unknown): unknown {
  if (!isRecord(request) || !isRecord(request.params)) {
    return undefined;
  }
  return request.params.state;
}

function requestMessages(requests: unknown[]): unknown[] {
  return requests
    .filter((request) => isRecord(request) && request.method === "pane.report_agent")
    .map((request) => (isRecord(request) && isRecord(request.params) ? request.params.message : undefined));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
