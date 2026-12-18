(() => {
  const PAGE = "prwatch";
  const EXTENSION = "prwatch-leave";
  const MAX_LOGINS = 100;

  if (document.querySelector('meta[name="application-name"]')?.content !== "prwatch") return;

  const reply = (message) => window.postMessage({ source: EXTENSION, ...message }, location.origin);

  function check(logins) {
    chrome.runtime.sendMessage({ type: "CHECK_LEAVE", usernames: logins }, (response) => {
      if (chrome.runtime.lastError || !response) {
        reply({ type: "status", ok: false, logins, results: [] });
        return;
      }
      reply({ type: "status", ok: response.ok, code: response.code || null, logins, results: response.results || [] });
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== PAGE) return;
    if (event.data.type === "hello") reply({ type: "ready" });
    if (event.data.type === "leave-request" && Array.isArray(event.data.logins)) {
      const logins = event.data.logins.filter((login) => typeof login === "string").slice(0, MAX_LOGINS);
      if (logins.length) check(logins);
    }
  });

  reply({ type: "ready" });
})();
