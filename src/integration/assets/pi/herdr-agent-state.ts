// installed by herdr
// managed by herdr; reinstalling or updating the integration overwrites this file.
// add custom hooks/plugins beside this file instead of editing it.
// HERDR_INTEGRATION_ID=pi
// HERDR_INTEGRATION_VERSION=11
// @ts-nocheck

import net from "node:net";

const HERDR_ENV = process.env.HERDR_ENV;
const socketPath = process.env.HERDR_SOCKET_PATH;
const socketEndpoint =
  process.platform === "win32" && socketPath ? `\\\\.\\pipe\\${socketPath}` : socketPath;
const paneId = process.env.HERDR_PANE_ID;
const source = "herdr:pi";

function enabled() {
  return HERDR_ENV === "1" && !!socketPath && !!paneId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function sendRequestAttempt(request: unknown, timeoutMs: number): Promise<boolean> {
  if (!enabled()) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let done = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (delivered: boolean) => {
      if (done) return;
      done = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      socket.destroy();
      resolve(delivered);
    };

    const socket = net.createConnection(socketEndpoint!);
    socket.on("error", () => finish(false));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", () => finish(true));
    socket.on("end", () => finish(false));
    timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref?.();
  });
}

async function sendRequest(request: unknown): Promise<void> {
  if (await sendRequestAttempt(request, 500)) {
    return;
  }
  await sendRequestAttempt(request, 1500);
}

type AgentState = "working" | "blocked" | "idle";

type QueuedState = {
  state: AgentState;
  message?: string;
  seq: number;
};

let reportSeq = Date.now() * 1000;
let currentAgentSessionId: string | undefined;
let currentAgentSessionPath: string | undefined;

function nextReportSeq(): number {
  reportSeq += 1;
  return reportSeq;
}

function updateSessionRef(ctx: any): void {
  try {
    const file = ctx?.sessionManager?.getSessionFile?.();
    currentAgentSessionPath =
      typeof file === "string" && file.startsWith("/") ? file : undefined;
  } catch {
    currentAgentSessionPath = undefined;
  }

  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    currentAgentSessionId = typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    currentAgentSessionId = undefined;
  }
}

function withSessionRef(params: Record<string, unknown>): Record<string, unknown> {
  if (currentAgentSessionPath) {
    return { ...params, agent_session_path: currentAgentSessionPath };
  }
  if (currentAgentSessionId) {
    return { ...params, agent_session_id: currentAgentSessionId };
  }
  return params;
}

function currentSessionRef(): Record<string, unknown> | undefined {
  if (currentAgentSessionPath) {
    return { agent_session_path: currentAgentSessionPath };
  }
  if (currentAgentSessionId) {
    return { agent_session_id: currentAgentSessionId };
  }
  return undefined;
}

function reportSession(sessionStartSource?: string): Promise<void> {
  const sessionRef = currentSessionRef();
  if (!sessionRef) {
    return Promise.resolve();
  }

  return sendRequest({
    id: `${source}:session:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    method: "pane.report_agent_session",
    params: {
      pane_id: paneId,
      source,
      agent: "pi",
      seq: nextReportSeq(),
      session_start_source: sessionStartSource,
      ...sessionRef,
    },
  });
}

function sendState(state: AgentState, message?: string, seq = nextReportSeq()): Promise<void> {
  return sendRequest({
    id: `${source}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    method: "pane.report_agent",
    params: withSessionRef({
      pane_id: paneId,
      source,
      agent: "pi",
      state,
      message,
      seq,
    }),
  });
}

let sendInFlight = false;
let queuedState: QueuedState | undefined;

function queueState(state: AgentState, message?: string): void {
  queuedState = { state, message, seq: nextReportSeq() };
  if (!sendInFlight) {
    void drainStateQueue();
  }
}

async function drainStateQueue(): Promise<void> {
  if (sendInFlight) {
    return;
  }

  sendInFlight = true;
  try {
    while (queuedState) {
      const next = queuedState;
      queuedState = undefined;
      await sendState(next.state, next.message, next.seq);
    }
  } finally {
    sendInFlight = false;
    if (queuedState) {
      void drainStateQueue();
    }
  }
}

export default function (pi) {
  if (!enabled()) {
    return;
  }

  let agentActive = false;
  let delegatedActive = 0;
  let delegatedTerminalPending = 0;
  let lastSubagentActivitySeq = -1;
  let backgroundRunning = 0;
  let lastBackgroundStatusSeq = -1;
  let askUserBlocked = false;
  let lastAskUserBlockedSeq = -1;
  let lastState: AgentState | undefined;
  let lastMessage: string | undefined;
  let rootSession = false;

  function desiredState() {
    if (askUserBlocked) {
      return { state: "blocked" as const, message: "waiting for user input" };
    }

    // A nonzero active count, or a running same-process background terminal,
    // keeps the pane working even once the root loop settles, so the pane
    // reflects real in-progress work. Pending terminal results are
    // diagnostic only: artifact-first monitoring remains authoritative for
    // whether delivery actually happened.
    const messageParts: string[] = [];
    if (delegatedActive > 0 || delegatedTerminalPending > 0) {
      messageParts.push(
        `delegated: ${delegatedActive} active, ${delegatedTerminalPending} terminal pending`,
      );
    }
    if (backgroundRunning > 0) {
      messageParts.push(`background: ${backgroundRunning} running`);
    }
    const message = messageParts.length > 0 ? messageParts.join(", ") : undefined;
    if (agentActive || delegatedActive > 0 || backgroundRunning > 0) {
      return { state: "working" as const, message };
    }
    return { state: "idle" as const, message };
  }

  function publishState(force = false) {
    const next = desiredState();
    if (!force && next.state === lastState && next.message === lastMessage) {
      return;
    }
    lastState = next.state;
    lastMessage = next.message;
    queueState(next.state, next.message);
  }

  const unsubscribeAskUserBlocked = pi.events.on("root:blocked", (data) => {
    if (!rootSession || !isRecord(data)) {
      return;
    }
    const { version, source: eventSource, blocked, seq } = data;
    if (
      version !== 1 ||
      eventSource !== "ask-user" ||
      typeof blocked !== "boolean" ||
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      seq <= lastAskUserBlockedSeq
    ) {
      return;
    }

    lastAskUserBlockedSeq = seq;
    askUserBlocked = blocked;
    publishState();
  });

  const unsubscribeSubagentActivity = pi.events.on("subagents:activity", (data) => {
    if (!rootSession || !isRecord(data)) {
      return;
    }
    const { version, source: eventSource, active, pending, seq } = data;
    if (
      version !== 1 ||
      eventSource !== "subagents" ||
      typeof active !== "number" ||
      !Number.isSafeInteger(active) ||
      active < 0 ||
      typeof pending !== "number" ||
      !Number.isSafeInteger(pending) ||
      pending < 0 ||
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      seq <= lastSubagentActivitySeq
    ) {
      return;
    }

    lastSubagentActivitySeq = seq;
    delegatedActive = active;
    delegatedTerminalPending = pending;
    publishState();
  });

  const unsubscribeBackgroundStatus = pi.events.on(
    "background-terminals:status",
    (data) => {
      if (!rootSession || !isRecord(data)) {
        return;
      }
      const { version, source: eventSource, running, seq } = data;
      if (
        version !== 1 ||
        eventSource !== "background-terminals" ||
        typeof running !== "number" ||
        !Number.isSafeInteger(running) ||
        running < 0 ||
        typeof seq !== "number" ||
        !Number.isSafeInteger(seq) ||
        seq < 0 ||
        seq <= lastBackgroundStatusSeq
      ) {
        return;
      }

      lastBackgroundStatusSeq = seq;
      backgroundRunning = running;
      publishState();
    },
  );

  pi.on("session_start", async (event, ctx) => {
    if (ctx?.hasUI !== true) {
      return;
    }
    rootSession = true;
    updateSessionRef(ctx);
    await reportSession(event?.reason);
    // A reload can replace this extension mid-run without emitting another agent_start.
    agentActive = ctx?.isIdle?.() === false;
    publishState(true);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!rootSession) {
      return;
    }
    updateSessionRef(ctx);
    void reportSession();
    agentActive = true;
    publishState();
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!rootSession || ctx?.isIdle?.() !== true) {
      return;
    }

    agentActive = false;
    publishState();
  });

  pi.on("session_shutdown", () => {
    rootSession = false;
    agentActive = false;
    delegatedActive = 0;
    delegatedTerminalPending = 0;
    lastSubagentActivitySeq = -1;
    backgroundRunning = 0;
    lastBackgroundStatusSeq = -1;
    askUserBlocked = false;
    lastAskUserBlockedSeq = -1;
    unsubscribeSubagentActivity();
    unsubscribeBackgroundStatus();
    unsubscribeAskUserBlocked();
  });
}
