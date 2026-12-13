# Source after login with the shared browser() and audit_page() helpers.
(
  set -eu
  case "$arm" in
    arm-b) dashboard='main section[aria-labelledby="dashboard-heading"]'; account='header .app-header__account span' ;;
    arm-e) dashboard='main section[aria-labelledby="dashboard-title"]'; account='header .who' ;;
    *) exit 2 ;;
  esac

  browser open "$front/admin"
  browser wait "$dashboard tbody tr:last-child"

  # Keep the session response and article payloads inside the browser. Report
  # only fixed diagnostics, and mask the display name before audit_page writes
  # the accessibility artifacts. Preserve the DOM structure for the audit.
  result=$(printf '%s\n' "const dashboardSelector = '$dashboard'; const accountSelector = '$account';" '
    (async () => {
      const statuses = ["draft", "in_review", "published", "archived"];
      async function read(path) {
        const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
        if (!response.ok) throw new Error();
        return response.json();
      }
      const normalize = (text) => text.replace(/\s+/g, " ").trim();
      try {
        const dashboard = document.querySelector(dashboardSelector);
        const account = document.querySelector(accountSelector);
        const identity = dashboard?.querySelector(":scope > p");
        if (location.pathname !== "/admin" || !identity || !account) return "dashboard identity is missing";

        const { user } = await read("/api/v1/me");
        if (typeof user?.displayName !== "string" || !user.displayName.trim() ||
            typeof user.role !== "string" || !user.role.trim()) return "invalid current-user response";
        const signedIn = `${user.displayName} (${user.role})`;
        if (normalize(identity.innerText) !== normalize(`Signed in as ${signedIn}. Authors see only their own articles.`) ||
            normalize(account.innerText) !== normalize(signedIn)) return "current user differs from /api/v1/me";

        const rows = Array.from(dashboard.querySelectorAll("tbody tr"));
        if (rows.length !== statuses.length) return "unexpected number of dashboard status rows";
        const pages = await Promise.all(statuses.map((status) =>
          read(`/api/v1/articles?status=${status}&page=1&pageSize=1`)));
        for (const [index, status] of statuses.entries()) {
          const matches = rows.filter((row) => row.cells[0]?.innerText.trim() === status);
          const total = pages[index]?.total;
          if (matches.length !== 1 || !Number.isSafeInteger(total) || total < 0 ||
              matches[0].cells[1]?.innerText.trim() !== String(total)) return `dashboard count differs for ${status}`;
        }

        // B renders the identity as text, while E nests the name in <strong>.
        // Replace the identity text in both places without changing the tags.
        for (const element of [identity, account]) {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            node.data = node.data.replaceAll(user.displayName, "[redacted]");
          }
          if (normalize(element.innerText).includes(normalize(signedIn))) return "could not mask dashboard identity";
        }
        return "dashboard ok";
      } catch {
        return "dashboard API or DOM check failed";
      }
    })()
  ' | browser eval --stdin 2>/dev/null) || {
    printf '%s\n' 'cms-dashboard-browser: browser evaluation failed' >&2
    exit 1
  }
  # Reject control characters before moving the decoded value into the shell.
  result=$(printf '%s' "$result" | node -e '
    const { readFileSync } = require("node:fs");
    const value = JSON.parse(readFileSync(0, "utf8"));
    if (typeof value !== "string" || /[^ -~]/.test(value)) process.exit(1);
    process.stdout.write(value);
  ' 2>/dev/null) || {
    printf '%s\n' 'cms-dashboard-browser: unexpected browser evaluation result' >&2
    exit 1
  }
  case "$result" in
    'dashboard ok') audit_page admin-dashboard ;;
    'dashboard identity is missing'|'invalid current-user response'|'current user differs from /api/v1/me'|\
    'unexpected number of dashboard status rows'|'dashboard count differs for draft'|\
    'dashboard count differs for in_review'|'dashboard count differs for published'|\
    'dashboard count differs for archived'|'could not mask dashboard identity'|'dashboard API or DOM check failed')
      printf 'cms-dashboard-browser: %s\n' "$result" >&2
      exit 1
      ;;
    *)
      printf '%s\n' 'cms-dashboard-browser: unexpected browser evaluation result' >&2
      exit 1
      ;;
  esac
)
