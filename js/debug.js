(function () {
  "use strict";

  const events = [];
  const sensitiveKey = /(token|authorization|password|secret|credential|cookie)/i;
  const sensitiveValue = /(github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9_]+|hf_[A-Za-z0-9_-]+)/g;

  function redact(value, key = "") {
    if (sensitiveKey.test(key)) return "[REDACTED]";
    if (typeof value === "string") return value.replace(sensitiveValue, "[REDACTED]");
    if (Array.isArray(value)) return value.map((item) => redact(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, redact(childValue, childKey)]));
    }
    return value;
  }

  function render(record) {
    const log = document.getElementById("debug-log");
    if (!log) return;
    const row = document.createElement("div");
    row.className = `debug-row debug-${record.level}`;
    const time = document.createElement("time");
    time.textContent = record.time;
    const message = document.createElement("span");
    message.textContent = `[${record.level.toUpperCase()}] ${record.message}${record.details ? ` · ${JSON.stringify(record.details)}` : ""}`;
    row.append(time, message);
    log.append(row);
    log.scrollTop = log.scrollHeight;
  }

  function write(level, message, details) {
    const record = { level, message, details: redact(details), time: new Date().toLocaleTimeString() };
    events.push(record);
    if (level === "error") console.error(`[AE Manager] ${message}`, record.details || "");
    else console.info(`[AE Manager] ${message}`, record.details || "");
    render(record);
  }

  window.AEManagerDebug = {
    log(message, details) { write("info", message, details); },
    error(message, details) { write("error", message, details); },
    getEvents() { return events.slice(); }
  };

  window.addEventListener("error", (event) => {
    write("error", "Unhandled browser error", {
      message: event.message,
      source: event.filename,
      line: event.lineno,
      column: event.colno
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    write("error", "Unhandled promise rejection", { message: event.reason?.message || String(event.reason || "Unknown rejection") });
  });

  document.addEventListener("DOMContentLoaded", () => {
    const log = document.getElementById("debug-log");
    const clear = document.getElementById("clear-debug");
    if (log) { log.replaceChildren(); events.forEach(render); }
    clear?.addEventListener("click", () => { events.length = 0; log?.replaceChildren(); write("info", "Diagnostic log cleared"); });
    write("info", "DOM ready", { page: window.location.pathname });
  }, { once: true });

  write("info", "Diagnostic logger loaded");
}());
