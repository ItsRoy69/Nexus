// NEXUS local console (development only). Renders the C2 panel API's real state; every action goes
// to the cloud through the console server, which signs it as the chosen persona. Data from the API
// (including ticket text) is only ever inserted as text nodes.

const state = {
  meta: null,
  persona: "requester",
  view: "work",
  selected: "DEMO-1",
  chats: {}, // issueKey -> { taskId, contextId, lines: [{ who, text }] }
  issueStatus: {},
  timer: null,
  deployments: { items: [], nextCursor: null, filters: {} },
};

// ── helpers ──────────────────────────────────────────────────────────────────────────────────
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** replaceChildren without the null trap: DOM turns a null child into the text "null". */
function setChildren(parent, ...children) {
  parent.replaceChildren(
    ...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  );
}

async function api(path, opts = {}) {
  const res = await fetch(`/api/${opts.persona ?? state.persona}${path}`, {
    method: opts.method ?? "GET",
    headers: opts.body !== undefined ? { "content-type": "application/json" } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, ok: res.ok, body };
}
const panel = (path, opts) => api(`/panel/v1${path}`, opts);

function errText(r) {
  const e = r.body?.error;
  if (!e) return `HTTP ${r.status}`;
  const reason = e.details?.reason ? ` (${e.details.reason})` : "";
  return `${e.code}: ${e.message}${reason}`;
}

function toast(text) {
  const t = document.getElementById("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    t.hidden = true;
  }, 5000);
}

const LOZ = {
  done: "success",
  succeeded: "success",
  allow: "success",
  low: "success",
  online: "success",
  now_greenest: "success",
  pass: "success",
  applied: "success",
  approved: "success",
  rejected: "removed",
  failed: "removed",
  expired: "removed",
  deny: "removed",
  high: "removed",
  offline: "removed",
  timed_out: "removed",
  rolled_back: "moved",
  needs_approval: "moved",
  medium: "moved",
  awaiting_card: "moved",
  awaiting_panel: "moved",
  handed_off: "moved",
  clarifying: "moved",
  warn: "moved",
  draining: "moved",
  queued: "moved",
  running: "inprogress",
  finalizing: "inprogress",
  reading: "inprogress",
  planning: "inprogress",
  received: "inprogress",
  active: "inprogress",
  dispatched: "inprogress",
  now_fastest: "inprogress",
  ready: "inprogress",
  canceling: "inprogress",
  scheduled: "new",
  scheduled_greenest: "new",
  sandbox: "new",
};
const loz = (value, label) =>
  h(
    "span",
    { class: `loz ${LOZ[value] ?? "default"}` },
    String(label ?? value ?? "—").replaceAll("_", " "),
  );

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : "—");
const ago = (iso) => {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 60
    ? `${s}s ago`
    : s < 3600
      ? `${Math.round(s / 60)}m ago`
      : `${Math.round(s / 3600)}h ago`;
};
const short = (hash) => (hash ? `${hash.slice(0, 8)}…${hash.slice(-4)}` : "—");
const hash = (value) => h("span", { class: "hash", title: value ?? "" }, short(value));
const kv = (pairs) =>
  h(
    "dl",
    { class: "kv" },
    pairs.filter(Boolean).map(([k, v]) => [h("dt", {}, k), h("dd", {}, v ?? "—")]),
  );
const card = (...children) => h("div", { class: "card" }, ...children);
const actionText = (a) =>
  a.type === "deploy"
    ? `deploy ${a.service} ${a.version} → ${a.environment} (${a.strategy ?? "canary"})`
    : a.type === "run_suite"
      ? `run_suite ${a.suite ?? a.service} ${a.version ?? ""} on ${a.environment}`
      : `rollback ${a.service} → ${a.toVersion} on ${a.environment}`;
const isTerminal = (s) => ["done", "rejected", "failed", "canceled", "expired"].includes(s);

function stopPolling() {
  clearTimeout(state.timer);
  state.timer = null;
}

// ── shell ────────────────────────────────────────────────────────────────────────────────────
async function boot() {
  state.meta = await (await fetch("/api/meta")).json();
  const sel = document.getElementById("persona");
  for (const [key, p] of Object.entries(state.meta.personas)) {
    sel.append(h("option", { value: key }, p.name));
  }
  sel.value = state.persona;
  sel.addEventListener("change", () => {
    state.persona = sel.value;
    render();
  });
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => {
      state.view = tab.dataset.view;
      for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t === tab);
      render();
    });
  }
  render();
}

function render() {
  stopPolling();
  const main = document.getElementById("main");
  setChildren(main, h("div", { class: "empty" }, "Loading…"));
  const views = {
    work: renderWork,
    deployments: renderDeployments,
    infra: renderInfra,
    settings: renderSettings,
  };
  views[state.view]().catch((err) => {
    setChildren(main, card(h("div", { class: "notice error" }, `Could not load: ${err.message}`)));
  });
}

// ── work items and the issue panel ───────────────────────────────────────────────────────────
async function renderWork() {
  const main = document.getElementById("main");
  const list = h("div", { class: "stack" });
  const right = h("div", {});
  setChildren(main, h("div", { class: "layout" }, list, right));

  const items = state.meta.issues;
  const [statuses, settings] = await Promise.all([
    Promise.all(items.map((i) => panel(`/issues/${i.key}`))),
    panel("/settings"),
  ]);
  const noCatalog = settings.ok && settings.body.services.length === 0;
  const listCard = card(
    h(
      "div",
      { class: "spread" },
      h("h2", {}, "Demo project · DEMO"),
      h("span", { class: "muted small" }, `site ${state.meta.siteId}`),
    ),
    items.map((i, n) => {
      const st = statuses[n].ok ? statuses[n].body : null;
      state.issueStatus[i.key] = st;
      return h(
        "button",
        {
          class: `item${state.selected === i.key ? " selected" : ""}`,
          onclick: () => {
            state.selected = i.key;
            render();
          },
        },
        h(
          "div",
          { class: "spread" },
          h("span", {}, h("span", { class: "key" }, i.key), i.summary),
          h("span", { id: `badge-${i.key}` }, listBadge(st)),
        ),
        h("div", { class: "muted small" }, i.title),
      );
    }),
  );
  const setup = card(
    h("h2", {}, "Create demo project"),
    noCatalog
      ? h(
          "div",
          { class: "notice info" },
          "This site has no NEXUS settings yet, so NEXUS refuses every request as outside the service catalog. Create the demo project first.",
        )
      : null,
    h(
      "p",
      { class: "muted small" },
      "Applies the demo pack (environments, regions, catalog, approval policies) to this site and attaches the sandbox nodes. Only a Jira admin may do this, so the console makes this one call as Alex.",
    ),
    h(
      "button",
      {
        type: "button",
        class: noCatalog ? "btn primary" : "btn subtle",
        onclick: async () => {
          const r = await panel("/demo/attach", {
            method: "POST",
            persona: "admin",
            body: { projectKey: "DEMO", approverAccountId: state.meta.personas.approver.accountId },
          });
          toast(
            r.ok
              ? `Demo settings v${r.body.settings.version}: ${r.body.settings.services.length} services, ${r.body.nodes.length} nodes`
              : errText(r),
          );
          if (r.ok) render();
        },
      },
      "Create demo project as Alex (Jira admin)",
    ),
  );
  if (noCatalog) list.append(setup, listCard);
  else list.append(listCard, setup);
  await renderIssue(right);
}

async function renderIssue(root) {
  const key = state.selected;
  const meta = state.meta.issues.find((i) => i.key === key);
  const r = await panel(`/issues/${key}`);
  const chat = state.chats[key];
  if (chat?.taskId) await refreshChat(key);
  // Keep the work item's badge in the list in step with the panel.
  const badge = document.getElementById(`badge-${key}`);
  if (badge) setChildren(badge, listBadge(r.ok ? r.body : null));

  const header = card(
    h(
      "div",
      { class: "spread" },
      h(
        "div",
        {},
        h("h1", {}, `${key} · ${meta.summary}`),
        h("div", { class: "muted" }, meta.title),
      ),
      h(
        "div",
        { class: "row" },
        r.ok && r.body.task ? loz(r.body.task.state) : null,
        assignButton(r.ok ? r.body : null),
        r.ok && r.body.can?.cancel
          ? h("button", { class: "btn subtle", onclick: () => cancelTask(r.body) }, "Cancel")
          : null,
      ),
    ),
    r.ok && r.body.task ? h("p", { class: "notice info" }, r.body.task.statusLine) : null,
  );

  if (r.status === 404) {
    setChildren(
      root,
      header,
      card(
        h(
          "div",
          { class: "empty" },
          "NEXUS hasn't seen this work item yet. Assign it to NEXUS to start.",
        ),
      ),
      chatCard(key),
    );
    schedule(5);
    return;
  }
  if (!r.ok) {
    setChildren(root, header, card(h("div", { class: "notice error" }, errText(r))));
    schedule(5);
    return;
  }
  const st = r.body;
  setChildren(
    root,
    header,
    chatCard(key),
    planCard(st),
    placementCard(st),
    runCard(st),
    receiptsCard(st),
    h("div", { class: "grid2" }, timelineCard(st), contextCard(st)),
  );
  schedule(st.pollAfterSec ?? 5);
}

function listBadge(st) {
  return st?.task ? loz(st.task.state) : h("span", { class: "muted small" }, "new");
}

function schedule(sec) {
  stopPolling();
  state.timer = setTimeout(async () => {
    if (state.view !== "work") return;
    const right = document.querySelector(".layout > div:last-child");
    if (right) await renderIssue(right).catch(() => {});
  }, Math.max(2, sec) * 1000);
}

function assignButton(st) {
  const active = st?.task && !isTerminal(st.task.state);
  return h(
    "button",
    {
      class: "btn primary",
      disabled: active || state.persona !== "requester" ? true : null,
      title: state.persona !== "requester" ? "Switch to Sam (requester) to assign" : "",
      onclick: async () => {
        const res = await api("/jira/assign", {
          method: "POST",
          body: { issueKey: state.selected },
        });
        if (!res.ok || !res.body?.task) return toast(errText(res));
        const t = res.body.task;
        state.chats[state.selected] = { taskId: t.id, contextId: t.contextId, lines: [] };
        pushLine(state.selected, "you", `Assigned ${state.selected} to NEXUS`);
        pushLine(state.selected, "agent", statusOf(t));
        render();
      },
    },
    "Assign to NEXUS",
  );
}

const statusOf = (t) =>
  (t.status?.message?.parts ?? [])
    .map((p) => p.text ?? "")
    .filter(Boolean)
    .join(" ") || t.status?.state;

function pushLine(key, who, text) {
  const c = state.chats[key];
  if (!c || !text) return;
  const last = c.lines.at(-1);
  if (last && last.who === who && last.text === text) return;
  c.lines.push({ who, text });
}

async function refreshChat(key) {
  const c = state.chats[key];
  const r = await api(`/a2a/tasks/${c.taskId}`);
  if (r.ok) {
    c.state = r.body.status.state;
    pushLine(
      key,
      "agent",
      `${statusOf(r.body)}  [${r.body.status.state.replace("TASK_STATE_", "")}]`,
    );
  }
}

function chatCard(key) {
  const c = state.chats[key];
  if (!c) return null;
  const input = h("input", {
    placeholder: "Reply as the requester: approve · reject <reason> · an answer",
    class: "grow",
  });
  const sendReply = async () => {
    const text = input.value.trim();
    if (!text) return;
    pushLine(key, "you", text);
    const r = await api("/jira/reply", { method: "POST", body: { contextId: c.contextId, text } });
    if (!r.ok) toast(errText(r));
    else if (r.body?.task) {
      c.taskId = r.body.task.id;
      pushLine(key, "agent", statusOf(r.body.task));
    }
    render();
  };
  return card(
    h(
      "div",
      { class: "spread" },
      h("h2", {}, "Rovo agent chat (A2A)"),
      h("span", { class: "muted small" }, `task ${c.taskId}`),
    ),
    h(
      "div",
      { class: "chat" },
      c.lines.map((l) => h("div", { class: `bubble${l.who === "you" ? " user" : ""}` }, l.text)),
    ),
    h(
      "div",
      { class: "row field" },
      input,
      h("button", { class: "btn", onclick: sendReply }, "Send"),
    ),
  );
}

function planCard(st) {
  const p = st.plan;
  if (!p) return null;
  const note = h("input", { placeholder: "Reason (required to reject)", maxlength: "1000" });
  const decide = async (decision) => {
    if (decision === "rejected" && !note.value.trim()) return toast("Give a reason to reject.");
    const r = await panel("/approvals", {
      method: "POST",
      body: {
        planId: p.planId,
        planHash: p.planHash,
        decision,
        ...(note.value.trim() ? { note: note.value.trim() } : {}),
      },
    });
    toast(r.ok ? `Recorded: ${r.body.decision} by ${r.body.by} via ${r.body.via}` : errText(r));
    render();
  };
  const canDecide = st.can.approve || st.can.reject;
  return card(
    h(
      "div",
      { class: "spread" },
      h("h2", {}, "Plan"),
      h("div", { class: "row" }, loz(p.verdict), loz(p.risk, `risk ${p.risk}`), loz(p.status)),
    ),
    h("p", {}, p.summary),
    kv([
      [
        "Actions",
        h(
          "div",
          {},
          p.actions.map((a) => h("div", { class: "mono" }, actionText(a))),
        ),
      ],
      [
        "Plan hash",
        h(
          "span",
          {},
          hash(p.planHash),
          h("span", { class: "muted small" }, "  approvals bind to this hash"),
        ),
      ],
      ["Approvers", p.approvers.length ? p.approvers.join(", ") : "none needed"],
      ["Self-approval", p.selfApprovable ? "allowed for the requester" : "not allowed"],
      ["Expires", fmtTime(p.expiresAt)],
      p.editedAfterPlanning
        ? ["Edited", h("span", { class: "loz moved" }, "work item edited after planning")]
        : null,
    ]),
    h("h3", {}, "Policy"),
    h(
      "table",
      {},
      h("tr", {}, h("th", {}, "Rule"), h("th", {}, "Outcome"), h("th", {}, "Detail")),
      p.rules.map((r) =>
        h(
          "tr",
          {},
          h("td", { class: "mono" }, r.rule),
          h("td", {}, loz(r.outcome)),
          h("td", {}, r.detail),
        ),
      ),
    ),
    p.reasons.length
      ? [
          h("h3", {}, "Why"),
          h(
            "ul",
            {},
            p.reasons.map((r) => h("li", {}, r.text)),
          ),
        ]
      : null,
    canDecide
      ? h(
          "div",
          { class: "notice warning" },
          h(
            "div",
            { class: "row" },
            h("strong", {}, "Your decision"),
            h(
              "button",
              {
                class: "btn primary",
                disabled: st.can.approve ? null : true,
                onclick: () => decide("approved"),
              },
              "Approve",
            ),
            h(
              "button",
              {
                class: "btn danger",
                disabled: st.can.reject ? null : true,
                onclick: () => decide("rejected"),
              },
              "Reject",
            ),
            note,
          ),
          h(
            "div",
            { class: "muted small" },
            `You are approving plan ${short(p.planHash)}. A changed plan needs a new approval.`,
          ),
        )
      : null,
    st.approvals.length
      ? [
          h("h3", {}, "Approvals"),
          h(
            "table",
            {},
            h(
              "tr",
              {},
              h("th", {}, "Decision"),
              h("th", {}, "By"),
              h("th", {}, "Via"),
              h("th", {}, "Plan"),
              h("th", {}, "Note"),
              h("th", {}, "At"),
            ),
            st.approvals.map((a) =>
              h(
                "tr",
                {},
                h("td", {}, loz(a.decision)),
                h("td", {}, a.by),
                h("td", {}, a.via),
                h("td", {}, hash(a.planHash)),
                h("td", {}, a.note ?? ""),
                h("td", {}, fmtTime(a.at)),
              ),
            ),
          ),
        ]
      : null,
  );
}

function placementCard(st) {
  const pl = st.plan?.placement;
  if (!pl) return null;
  const c = pl.carbon;
  const e = pl.estimates;
  return card(
    h("div", { class: "spread" }, h("h2", {}, "EcoRoute placement"), loz(pl.mode)),
    kv([
      ["Region", pl.region],
      ["Nodes", pl.nodeIds.join(", ")],
      ["Not before", fmtTime(pl.notBefore)],
      [
        "Carbon data",
        h(
          "span",
          {},
          c.source,
          " ",
          c.replay ? loz("moved", "replay") : null,
          " ",
          c.stale ? loz("removed", "stale") : null,
          c.available ? "" : " (unavailable)",
        ),
      ],
      e
        ? [
            "Estimate",
            `${e.est_gCO2e ?? "—"} gCO2e · ${e.energy_kWh.toFixed(4)} kWh · ${Math.round(e.wallSec)} s · $${e.cost.amount.toFixed(4)}`,
          ]
        : null,
    ]),
    pl.reasons.length
      ? h(
          "ul",
          {},
          pl.reasons.map((r) => h("li", {}, r.text)),
        )
      : null,
  );
}

function runCard(st) {
  if (!st.run && !st.plan?.steps?.length) return null;
  const steps = st.plan?.steps ?? [];
  const forward = steps.filter((s) => s.phase === "forward");
  const done = forward.filter((s) => s.status === "succeeded").length;
  const bar = h("div", {});
  bar.style.width = `${forward.length ? Math.round((100 * done) / forward.length) : 0}%`;
  return card(
    h(
      "div",
      { class: "spread" },
      h("h2", {}, "Run"),
      h(
        "div",
        { class: "row" },
        st.run ? loz(st.run.status) : h("span", { class: "muted" }, "not started"),
        st.can.runNow
          ? h("button", { class: "btn primary", onclick: () => runNow(st) }, "Run now")
          : null,
      ),
    ),
    st.run
      ? kv([
          ["Run", h("span", { class: "mono" }, st.run.runId)],
          st.run.queuePosition !== null ? ["Queue position", String(st.run.queuePosition)] : null,
          st.run.notBefore ? ["Not before", fmtTime(st.run.notBefore)] : null,
        ])
      : null,
    forward.length
      ? h(
          "div",
          { class: "row" },
          h("div", { class: "progress grow" }, bar),
          h("span", { class: "muted small" }, `${done}/${forward.length} forward steps`),
        )
      : null,
    steps.length
      ? h(
          "table",
          {},
          h(
            "tr",
            {},
            h("th", {}, "Step"),
            h("th", {}, "What"),
            h("th", {}, "Node"),
            h("th", {}, "Status"),
            h("th", {}, "Attempts"),
          ),
          steps.map((s) =>
            h(
              "tr",
              { class: s.phase === "compensate" ? "compensate" : "" },
              h("td", { class: "mono" }, s.stepId),
              h(
                "td",
                {},
                s.label,
                s.phase === "compensate"
                  ? h("span", { class: "muted small" }, "  (rollback)")
                  : null,
              ),
              h("td", { class: "mono small" }, s.nodeId),
              h("td", {}, loz(s.status)),
              h("td", {}, String(s.attempts)),
            ),
          ),
        )
      : null,
  );
}

async function runNow(st) {
  const r = await panel(`/runs/${st.run.runId}/start-now`, { method: "POST" });
  toast(r.ok ? "Run starting now" : errText(r));
  render();
}

async function cancelTask(st) {
  const r = await panel(`/tasks/${st.task.taskId}/cancel`, {
    method: "POST",
    body: { reason: "Canceled from the local console" },
  });
  toast(r.ok ? "Cancel requested" : errText(r));
  render();
}

function receiptsCard(st) {
  if (!st.receipts.length) return null;
  return card(
    h("h2", {}, "Receipts"),
    h(
      "table",
      {},
      h(
        "tr",
        {},
        h("th", {}, "Audit ID"),
        h("th", {}, "Outcome"),
        h("th", {}, "Action"),
        h("th", {}, "Approved by"),
        h("th", {}, "Created"),
      ),
      st.receipts.map((r) =>
        h(
          "tr",
          { class: "clickable", onclick: () => openReceipt(r.receiptId) },
          h("td", { class: "mono" }, r.auditId),
          h("td", {}, loz(r.outcome)),
          h("td", {}, [r.action, r.service, r.version, r.environment].filter(Boolean).join(" ")),
          h("td", {}, r.approvedBy ?? "—"),
          h("td", {}, fmtTime(r.createdAt)),
        ),
      ),
    ),
  );
}

function timelineCard(st) {
  return card(
    h("h2", {}, "Progress"),
    st.statusLines.length
      ? h(
          "ul",
          { class: "timeline" },
          st.statusLines.map((l) =>
            h(
              "li",
              { class: l.level },
              h("span", { class: "muted small" }, new Date(l.at).toLocaleTimeString(), "  "),
              l.text,
            ),
          ),
        )
      : h("div", { class: "muted" }, "Nothing yet."),
  );
}

function contextCard(st) {
  const c = st.context;
  return card(
    h("h2", {}, "Context read as the requester"),
    c
      ? [
          kv([
            [
              "Origin",
              c.origin === "fixture"
                ? h("span", {}, loz("moved", "fixture"), "  demo/golden (local implementation)")
                : c.origin,
            ],
            ["Read at", fmtTime(c.readAt)],
            ["Truncated", c.truncated ? "yes" : "no"],
          ]),
          h(
            "ul",
            {},
            c.sources.map((s) => h("li", {}, `${s.kind}: ${s.title}`)),
          ),
          c.inaccessible.length
            ? h(
                "div",
                { class: "notice warning" },
                `${c.inaccessible.length} linked source(s) you can't see were left out.`,
              )
            : null,
        ]
      : h("div", { class: "muted" }, "Not read yet."),
  );
}

// ── receipt viewer ───────────────────────────────────────────────────────────────────────────
async function openReceipt(receiptId) {
  const r = await panel(`/receipts/${receiptId}`);
  if (!r.ok) return toast(errText(r));
  const x = r.body;
  const verifyOut = h("div", {});
  const close = () => document.getElementById("modal-root").replaceChildren();
  const modal = h(
    "div",
    { class: "modal-backdrop", onclick: (e) => e.target === e.currentTarget && close() },
    h(
      "div",
      { class: "modal stack" },
      h(
        "div",
        { class: "spread" },
        h("h1", {}, `Receipt ${x.auditId}`),
        h(
          "div",
          { class: "row" },
          loz(x.outcome),
          x.outcomeCertain ? null : loz("removed", "outcome uncertain"),
          h("button", { class: "btn subtle", onclick: close }, "Close"),
        ),
      ),
      h("p", {}, x.reason),
      kv([
        ["Work item", x.issueKey],
        ["Requester", `${x.requester.accountId} (${x.invocation})`],
        ["Plan", x.plan ? h("span", {}, x.plan.summary, "  ", hash(x.plan.planHash)) : "—"],
        [
          "Policy",
          x.policy
            ? h("span", {}, loz(x.policy.verdict), `  rule ${x.policy.rule}, risk ${x.policy.risk}`)
            : "—",
        ],
        [
          "Approvals",
          x.approvals.length
            ? x.approvals
                .map(
                  (a) => `${a.decision} by ${a.by} via ${a.via}${a.note ? ` (“${a.note}”)` : ""}`,
                )
                .join("; ")
            : "—",
        ],
        [
          "Placement",
          x.placement
            ? `${x.placement.mode.replaceAll("_", " ")} on ${x.placement.region} (${x.placement.nodeIds.join(", ")}), carbon ${x.placement.carbon.source}`
            : "—",
        ],
        [
          "Estimates",
          x.estimates
            ? `${x.estimates.est_gCO2e ?? "—"} gCO2e, ${x.estimates.energy_kWh.toFixed(4)} kWh, ${Math.round(x.estimates.wallSec)} s`
            : "—",
        ],
        [
          "Actuals",
          x.actuals
            ? `${x.actuals.gCO2e ?? "—"} gCO2e, ${x.actuals.cpuSec.toFixed(1)} CPU s, ${Math.round(x.actuals.wallSec)} s`
            : "—",
        ],
        [
          "Engines",
          `planner ${x.engines.planner} · context ${x.engines.context} · carbon ${x.engines.carbon}`,
        ],
      ]),
      x.run?.steps?.length
        ? h(
            "table",
            {},
            h(
              "tr",
              {},
              h("th", {}, "Step"),
              h("th", {}, "What"),
              h("th", {}, "Node"),
              h("th", {}, "Status"),
              h("th", {}, "Attempts"),
              h("th", {}, "Error"),
            ),
            x.run.steps.map((s) =>
              h(
                "tr",
                { class: s.phase === "compensate" ? "compensate" : "" },
                h("td", { class: "mono" }, s.stepId),
                h("td", {}, s.label),
                h("td", { class: "mono small" }, s.nodeId),
                h("td", {}, loz(s.status)),
                h("td", {}, String(s.attempts)),
                h("td", { class: "mono" }, s.errorCode ?? ""),
              ),
            ),
          )
        : null,
      h("h3", {}, "Evidence"),
      kv([
        ["Chain index", String(x.chainIndex)],
        ["Previous hash", hash(x.prevHash)],
        ["Receipt hash", hash(x.hash)],
        [
          "Signature",
          x.signature
            ? `${x.signature.alg}, key ${x.signature.keyId}, ${x.signature.sig.slice(0, 16)}…`
            : "unsigned",
        ],
        ["Created", fmtTime(x.createdAt)],
      ]),
      h(
        "div",
        { class: "row" },
        h(
          "button",
          { class: "btn", onclick: async () => setChildren(verifyOut, await verifyNotice()) },
          "Verify the whole chain",
        ),
        verifyOut,
      ),
    ),
  );
  setChildren(document.getElementById("modal-root"), modal);
}

async function verifyNotice() {
  const v = await panel("/ledger/verify");
  if (!v.ok) return h("span", { class: "notice error" }, errText(v));
  return h(
    "span",
    { class: `notice ${v.body.ok ? "success" : "error"}` },
    `${v.body.ok ? "Chain intact" : `Broken at #${v.body.firstBadIndex}`}: ${v.body.count} ${v.body.count === 1 ? "receipt" : "receipts"}. ${v.body.detail}`,
  );
}

// ── deployments ──────────────────────────────────────────────────────────────────────────────
async function renderDeployments() {
  const main = document.getElementById("main");
  const f = state.deployments.filters;
  const input = (name, label, type = "text") =>
    h(
      "label",
      { class: "field" },
      h("span", { class: "small muted" }, label),
      h("input", { name, type, value: f[name] ?? "" }),
    );
  const outcome = h(
    "select",
    { name: "outcome" },
    ["", "succeeded", "rolled_back", "failed", "rejected", "canceled", "expired"].map((o) =>
      h("option", { value: o }, o || "any outcome"),
    ),
  );
  outcome.value = f.outcome ?? "";
  const form = h(
    "form",
    {
      class: "row",
      onsubmit: (e) => {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.target).entries());
        state.deployments.filters = Object.fromEntries(Object.entries(data).filter(([, v]) => v));
        render();
      },
    },
    input("service", "Service"),
    input("environment", "Environment"),
    h("label", { class: "field" }, h("span", { class: "small muted" }, "Outcome"), outcome),
    input("from", "From", "date"),
    input("to", "To", "date"),
    h("button", { class: "btn primary", type: "submit" }, "Filter"),
  );

  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(f))
    q.set(k, k === "from" || k === "to" ? new Date(v).toISOString() : v);
  q.set("limit", "50");
  const r = await panel(`/deployments?${q}`);
  const verifyOut = h("div", {});
  setChildren(
    main,
    card(
      h(
        "div",
        { class: "spread" },
        h("h1", {}, "Deployments"),
        h(
          "div",
          { class: "row" },
          h(
            "button",
            { class: "btn", onclick: async () => setChildren(verifyOut, await verifyNotice()) },
            "Verify ledger",
          ),
          verifyOut,
        ),
      ),
      form,
    ),
    card(
      !r.ok
        ? h("div", { class: "notice error" }, errText(r))
        : r.body.items.length === 0
          ? h("div", { class: "empty" }, "No receipts match.")
          : h(
              "table",
              {},
              h(
                "tr",
                {},
                [
                  "Audit ID",
                  "Work item",
                  "Action",
                  "Service",
                  "Version",
                  "Environment",
                  "Outcome",
                  "Region",
                  "Approved by",
                  "gCO2e",
                  "When",
                ].map((t) => h("th", {}, t)),
              ),
              r.body.items.map((d) =>
                h(
                  "tr",
                  { class: "clickable", onclick: () => openReceipt(d.receiptId) },
                  h("td", { class: "mono" }, d.auditId),
                  h("td", {}, d.issueKey ?? "—"),
                  h("td", {}, d.action ?? "—"),
                  h("td", {}, d.service ?? "—"),
                  h("td", {}, d.version ?? "—"),
                  h("td", {}, d.environment ?? "—"),
                  h(
                    "td",
                    {},
                    loz(d.outcome),
                    d.sample ? h("span", { class: "muted small" }, " sample") : null,
                  ),
                  h("td", {}, d.region ?? "—"),
                  h("td", {}, d.approvedBy ?? "—"),
                  h("td", {}, d.gCO2e === null ? "—" : d.gCO2e.toFixed(2)),
                  h("td", {}, fmtTime(d.createdAt)),
                ),
              ),
            ),
    ),
  );
}

// ── infrastructure ───────────────────────────────────────────────────────────────────────────
async function renderInfra() {
  const main = document.getElementById("main");
  const r = await panel("/nodes");
  const out = h("div", {});
  const form = h(
    "form",
    {
      class: "row",
      onsubmit: async (e) => {
        e.preventDefault();
        const d = Object.fromEntries(new FormData(e.target).entries());
        const res = await panel("/nodes/enrolment-tokens", {
          method: "POST",
          body: {
            ttlSec: Number(d.ttlSec),
            region: d.region,
            gridZone: d.gridZone,
            environments: [String(d.environment).trim()].filter(Boolean),
            ...(d.name ? { name: d.name } : {}),
          },
        });
        setChildren(
          out,
          res.ok
            ? h(
                "div",
                { class: "notice success stack" },
                h(
                  "strong",
                  {},
                  "One-time enrolment token (shown once, expires " +
                    fmtTime(res.body.expiresAt) +
                    ")",
                ),
                kv([
                  ["CA fingerprint", h("span", { class: "mono" }, res.body.caFingerprint)],
                  ["Fleet", res.body.fleetUrl],
                ]),
                h("pre", { class: "mono" }, res.body.installCommand),
              )
            : h("div", { class: "notice error" }, errText(res)),
        );
      },
    },
    ...[
      ["name", "Name (optional)", ""],
      ["region", "Region", "eu-1"],
      ["gridZone", "Grid zone", "DE"],
      ["environment", "Environment (one per node)", "staging"],
      ["ttlSec", "Valid for (s)", "3600"],
    ].map(([n, l, v]) =>
      h(
        "label",
        { class: "field" },
        h("span", { class: "small muted" }, l),
        h("input", { name: n, value: v }),
      ),
    ),
    h("button", { class: "btn primary", type: "submit" }, "Create enrolment token"),
  );

  setChildren(
    main,
    card(
      h(
        "div",
        { class: "spread" },
        h("h1", {}, "Infrastructure"),
        h(
          "button",
          {
            class: "btn subtle",
            onclick: async () => {
              const a = await panel("/sandbox/attach", { method: "POST" });
              toast(a.ok ? `Sandbox attached: ${a.body.nodes.length} nodes` : errText(a));
              render();
            },
          },
          "Attach sandbox nodes",
        ),
      ),
    ),
    card(
      h("h2", {}, "Node health"),
      !r.ok
        ? h("div", { class: "notice error" }, errText(r))
        : r.body.items.length === 0
          ? h("div", { class: "empty" }, "No nodes yet. Attach the sandbox or enrol a server.")
          : h(
              "table",
              {},
              h(
                "tr",
                {},
                [
                  "Node",
                  "Kind",
                  "Status",
                  "Region · zone",
                  "Environments",
                  "Last heartbeat",
                  "Load",
                  "Running",
                  "Runtimes",
                  "Traffic",
                  "Agent",
                ].map((t) => h("th", {}, t)),
              ),
              r.body.items.map((n) =>
                h(
                  "tr",
                  {},
                  h(
                    "td",
                    {},
                    h("div", {}, n.name),
                    h("div", { class: "mono small muted" }, n.nodeId),
                  ),
                  h("td", {}, loz(n.kind)),
                  h("td", {}, loz(n.status)),
                  h("td", {}, `${n.region} · ${n.gridZone}`),
                  h("td", {}, n.environments.join(", ")),
                  h("td", {}, ago(n.lastHeartbeatAt)),
                  h("td", {}, n.load1.toFixed(2)),
                  h("td", {}, String(n.running)),
                  h(
                    "td",
                    { class: "small" },
                    `${n.capabilities.managers.join("/")} · ${n.capabilities.runtimes.join(", ")}`,
                  ),
                  h("td", {}, n.capabilities.traffic),
                  h("td", { class: "mono small" }, n.agentVersion),
                ),
              ),
            ),
    ),
    card(
      h("h2", {}, "Enrol your own server"),
      h(
        "p",
        { class: "muted small" },
        "Creates a one-time token. On the server, run the install command: it checks the environment, installs the agent as a hardened systemd service, pins the fleet's CA and enrols. Jira admins only.",
      ),
      form,
      out,
    ),
  );
  state.timer = setTimeout(() => state.view === "infra" && render(), 10_000);
}

// ── settings ─────────────────────────────────────────────────────────────────────────────────
async function renderSettings() {
  const main = document.getElementById("main");
  const r = await panel("/settings");
  if (!r.ok) {
    setChildren(main, card(h("div", { class: "notice error" }, errText(r))));
    return;
  }
  const s = r.body;
  const editor = h("textarea", { class: "code" });
  editor.value = JSON.stringify(s, null, 2);
  const save = async () => {
    let next;
    try {
      next = JSON.parse(editor.value);
    } catch (err) {
      return toast(`Not valid JSON: ${err.message}`);
    }
    const res = await panel("/settings", { method: "PUT", body: next });
    toast(
      res.ok
        ? `Saved settings v${res.body.version}`
        : res.status === 409
          ? "Someone else changed the settings: reload and try again."
          : errText(res),
    );
    if (res.ok) render();
  };
  setChildren(
    main,
    card(
      h(
        "div",
        { class: "spread" },
        h("h1", {}, "Settings"),
        h(
          "span",
          { class: "muted" },
          `version ${s.version} · ${s.timeZone} · eco mode ${s.ecoMode} (carbon weight ${s.carbonWeight})`,
        ),
      ),
    ),
    h(
      "div",
      { class: "grid2" },
      card(
        h("h2", {}, "Environments"),
        h(
          "table",
          {},
          h(
            "tr",
            {},
            ["Name", "Production", "Aliases", "Approvers", "Named approver", "Self-approval"].map(
              (t) => h("th", {}, t),
            ),
          ),
          s.environments.map((e) =>
            h(
              "tr",
              {},
              h("td", {}, e.name),
              h("td", {}, e.production ? loz("removed", "production") : "—"),
              h("td", {}, e.aliases.join(", ")),
              h("td", {}, e.approvers.join(", ") || "—"),
              h("td", {}, e.requireNamedApprover ? "required" : "—"),
              h("td", {}, e.allowSelfApproval ? "allowed" : "not allowed"),
            ),
          ),
        ),
      ),
      card(
        h("h2", {}, "Regions"),
        h(
          "table",
          {},
          h(
            "tr",
            {},
            ["Region", "Grid zone", "Residency"].map((t) => h("th", {}, t)),
          ),
          s.regions.map((g) =>
            h(
              "tr",
              {},
              h("td", {}, g.name),
              h("td", {}, g.gridZone),
              h("td", {}, g.residencyLabels.join(", ") || "—"),
            ),
          ),
        ),
      ),
    ),
    card(
      h("h2", {}, "Approval policies (in order, after the mandatory guardrails)"),
      h(
        "table",
        {},
        h(
          "tr",
          {},
          ["#", "Rule", "Effect", "Matches", "Approvers", "Reason"].map((t) => h("th", {}, t)),
        ),
        s.approvalPolicies.map((p, i) =>
          h(
            "tr",
            {},
            h("td", {}, String(i + 1)),
            h("td", { class: "mono" }, p.id),
            h(
              "td",
              {},
              loz(
                p.effect === "deny"
                  ? "deny"
                  : p.effect === "auto_approve"
                    ? "allow"
                    : "needs_approval",
                p.effect,
              ),
            ),
            h(
              "td",
              { class: "small" },
              Object.entries(p.match)
                .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join("/") : v}`)
                .join("; ") || "everything",
            ),
            h("td", {}, (p.approvers ?? []).join(", ") || "—"),
            h("td", {}, p.reason),
          ),
        ),
      ),
      h(
        "p",
        { class: "muted small" },
        `Auto-approve: ${s.autoApprove.actionTypes.join(", ") || "nothing"} in ${s.autoApprove.environments.join(", ") || "no environment"}. Plans expire after ${Math.round(s.planTtlSec / 3600)} h; chat hands off after ${Math.round(s.handoffAfterSec / 60)} min. Limits: ${s.limits.runsConcurrent} concurrent runs, ${s.limits.runsPerHour}/hour, queue ${s.limits.queueCap}.`,
      ),
    ),
    card(
      h("h2", {}, "Service catalog"),
      s.services.length === 0
        ? h("div", { class: "muted" }, "Empty. Create the demo project or add services.")
        : h(
            "table",
            {},
            h(
              "tr",
              {},
              ["Service", "Kind", "Runtime", "Tier", "Environments", "Versions", "Health path"].map(
                (t) => h("th", {}, t),
              ),
            ),
            s.services.map((c) =>
              h(
                "tr",
                {},
                h("td", {}, c.name),
                h("td", {}, c.kind),
                h("td", {}, `${c.runtime.type} via ${c.runtime.manager}`),
                h("td", {}, c.tier),
                h("td", {}, c.environments.join(", ")),
                h("td", {}, c.versions.map((v) => v.version).join(", ")),
                h("td", { class: "mono" }, c.healthPath),
              ),
            ),
          ),
    ),
    card(
      h("h2", {}, "Edit (Jira admins)"),
      h(
        "p",
        { class: "muted small" },
        "Saved with the version you loaded; a concurrent change answers 409.",
      ),
      editor,
      h(
        "div",
        { class: "row" },
        h("button", { class: "btn primary", onclick: save }, "Save settings"),
      ),
    ),
  );
}

boot();
