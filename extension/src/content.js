(() => {
  const BADGE_CLASS = "leave-status-badge";
  const BANNER_CLASS = "leave-status-session-banner";
  const LOG_PREFIX = "[Reviewer Leave Status]";
  const SCAN_DELAY_MS = 250;
  const statusCache = new Map();
  const pending = new Set();
  let scanTimer = null;

  const STATUS_META = {
    on_leave: { icon: "🌴", className: "on-leave", label: "On Leave" },
    available: { icon: "✅", className: "available", label: "Available" },
    unknown: { icon: "❓", className: "unknown", label: "No leave information" },
    error: { icon: "⚠️", className: "error", label: "Could not check leave status" },
  };

  const PR_PATH_RE = /^\/[^/]+\/[^/]+\/pull\/\d+/;
  const USERNAME_RE = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
  const OTHER_SECTION_HEADINGS = new Set([
    "assignees",
    "labels",
    "projects",
    "milestone",
    "development",
    "notifications",
    "participants",
  ]);
  const IGNORED_ANCESTORS = "[role='dialog'], [role='menu'], [role='listbox'], details-menu, [popover]";

  function isPullRequestPage() {
    return PR_PATH_RE.test(location.pathname);
  }

  function ownText(el) {
    return Array.from(el.childNodes)
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join("")
      .trim()
      .toLowerCase();
  }

  function findHeadings(text) {
    const xpath = `//*[not(self::script or self::style or self::option)][text()[translate(normalize-space(.), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = '${text}']]`;
    const snapshot = document.evaluate(xpath, document.body, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const nodes = [];
    for (let i = 0; i < snapshot.snapshotLength; i++) {
      const node = snapshot.snapshotItem(i);
      if (!node.closest(IGNORED_ANCESTORS)) nodes.push(node);
    }
    return nodes;
  }

  function usernameFromElement(el) {
    const hovercard = el.getAttribute("data-hovercard-url") || "";
    const hovercardMatch = /^\/users\/([^/]+)\/hovercard/.exec(hovercard);
    if (hovercardMatch) return hovercardMatch[1];
    if (el.tagName !== "A" || !el.hasAttribute("href")) return null;
    let url;
    try {
      url = new URL(el.getAttribute("href"), location.origin);
    } catch {
      return null;
    }
    if (url.origin !== location.origin) return null;
    const match = /^\/([^/]+)\/?$/.exec(url.pathname);
    return match && USERNAME_RE.test(match[1]) ? match[1] : null;
  }

  function containsOtherSection(el) {
    return Array.from(el.querySelectorAll("h2, h3, h4, h5, span, div, button, summary")).some((child) =>
      OTHER_SECTION_HEADINGS.has(ownText(child))
    );
  }

  function findReviewerSection(heading) {
    let node = heading.parentElement;
    for (let i = 0; i < 8 && node && node !== document.body; i++) {
      if (containsOtherSection(node)) return null;
      if (collectUserElements(node).length > 0) return node;
      node = node.parentElement;
    }
    return null;
  }

  function collectUserElements(root) {
    return Array.from(root.querySelectorAll("a[href], [data-hovercard-url]")).filter(
      (el) => !el.closest(IGNORED_ANCESTORS) && usernameFromElement(el)
    );
  }

  function badgeTarget(elements, username) {
    const lower = username.toLowerCase();
    for (const el of elements) {
      const match = [el, ...el.querySelectorAll("*")].find((child) => ownText(child) === lower);
      if (match) return match;
    }
    return elements[elements.length - 1];
  }

  function findReviewerAnchors() {
    if (!isPullRequestPage()) return new Map();
    const anchors = new Map();
    findHeadings("reviewers").forEach((heading) => {
      const section = findReviewerSection(heading);
      if (!section) return;
      const byUsername = new Map();
      collectUserElements(section).forEach((el) => {
        const username = usernameFromElement(el);
        if (!byUsername.has(username)) byUsername.set(username, []);
        byUsername.get(username).push(el);
      });
      byUsername.forEach((elements, username) => {
        if (!anchors.has(username)) anchors.set(username, []);
        anchors.get(username).push(badgeTarget(elements, username));
      });
    });
    return anchors;
  }

  function hasBadge(anchor) {
    return Boolean(anchor.nextElementSibling?.classList.contains(BADGE_CLASS));
  }

  function removeBadges() {
    document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
  }

  function buildBadge(status) {
    const meta = STATUS_META[status.status] || STATUS_META.unknown;
    const badge = document.createElement("span");
    badge.className = `${BADGE_CLASS} ${meta.className}`;
    badge.textContent = meta.icon;
    if (status.status === "on_leave" && status.returnDate) {
      badge.title = `On leave — back on ${status.returnDate}`;
    } else if (status.status === "error" && status.errorMessage) {
      badge.title = `${meta.label}: ${status.errorMessage}`;
    } else {
      badge.title = meta.label;
    }
    return badge;
  }

  function injectBadge(anchor, status) {
    if (hasBadge(anchor)) return;
    anchor.after(buildBadge(status));
  }

  function showSessionBanner(odooBaseUrl) {
    if (document.querySelector(`.${BANNER_CLASS}`)) return;
    const banner = document.createElement("div");
    banner.className = BANNER_CLASS;
    const link = document.createElement("a");
    link.href = odooBaseUrl || "https://www.odoo.com";
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Log into Odoo";
    banner.append("⚠️ Not logged into Odoo — reviewer leave status is unavailable. ", link);
    document.body.prepend(banner);
  }

  function hideSessionBanner() {
    document.querySelectorAll(`.${BANNER_CLASS}`).forEach((el) => el.remove());
  }

  function sendMessageAsync(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message, code: null });
          return;
        }
        resolve(response || { ok: false, error: "No response from background", code: null });
      });
    });
  }

  function paintBadges(anchors) {
    anchors.forEach((elements, username) => {
      const status = statusCache.get(username.toLowerCase());
      if (!status || status.status === "skipped") return;
      elements.forEach((el) => injectBadge(el, status));
    });
  }

  function currentStatuses() {
    return Array.from(findReviewerAnchors().keys())
      .map((username) => statusCache.get(username.toLowerCase()))
      .filter((status) => status && status.status !== "skipped");
  }

  async function runCheck(usernames) {
    usernames.forEach((u) => pending.add(u.toLowerCase()));
    console.debug(`${LOG_PREFIX} checking leave status for`, usernames);
    const response = await sendMessageAsync({ type: "CHECK_LEAVE", usernames });
    usernames.forEach((u) => pending.delete(u.toLowerCase()));

    if (!response.ok) {
      console.error(`${LOG_PREFIX} lookup failed:`, response.error);
      const notLoggedIn = response.code === "NOT_LOGGED_IN";
      if (notLoggedIn) showSessionBanner(response.odooBaseUrl);
      usernames.forEach((username) =>
        statusCache.set(username.toLowerCase(), {
          username,
          status: "error",
          errorMessage: notLoggedIn ? "Not logged into Odoo" : response.error,
          silent: notLoggedIn,
        })
      );
    } else {
      hideSessionBanner();
      console.debug(`${LOG_PREFIX} results:`, response.results);
      const returned = new Set();
      response.results.forEach((r) => {
        statusCache.set(r.username.toLowerCase(), r);
        returned.add(r.username.toLowerCase());
      });
      usernames
        .filter((u) => !returned.has(u.toLowerCase()))
        .forEach((username) => statusCache.set(username.toLowerCase(), { username, status: "skipped" }));
    }

    const anchors = findReviewerAnchors();
    anchors.forEach((elements, username) => {
      if (statusCache.get(username.toLowerCase())?.silent) anchors.delete(username);
    });
    paintBadges(anchors);
  }

  function checkAndAnnotateReviewers() {
    const anchors = findReviewerAnchors();
    if (anchors.size === 0) return;
    const visible = new Map();
    anchors.forEach((elements, username) => {
      if (!statusCache.get(username.toLowerCase())?.silent) visible.set(username, elements);
    });
    paintBadges(visible);
    const unchecked = Array.from(anchors.keys()).filter(
      (u) => !statusCache.has(u.toLowerCase()) && !pending.has(u.toLowerCase())
    );
    if (unchecked.length > 0) runCheck(unchecked);
  }

  async function refreshAllReviewers() {
    removeBadges();
    statusCache.clear();
    const usernames = Array.from(findReviewerAnchors().keys());
    if (usernames.length > 0) await runCheck(usernames);
    return currentStatuses();
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "GET_REVIEWER_STATUS") {
      sendResponse({ ok: true, results: currentStatuses() });
      return false;
    }
    if (message.type === "REFRESH_LEAVE_STATUS") {
      refreshAllReviewers().then((results) => sendResponse({ ok: true, results }));
      return true; // async response
    }
    return false;
  });

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      checkAndAnnotateReviewers();
    }, SCAN_DELAY_MS);
  }

  checkAndAnnotateReviewers();

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.body, { childList: true, subtree: true });
})();
