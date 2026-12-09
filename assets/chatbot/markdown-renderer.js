// Minimal, XSS-safe Markdown: all input is HTML-escaped FIRST, then a small
// whitelist of constructs is turned into tags. Only http(s) links are allowed.
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

export function renderMarkdown(md) {
  const out = [];
  let list = null, code = false, buf = [];
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of String(md).split("\n")) {
    if (raw.trimStart().startsWith("```")) {
      if (code) { out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>"); buf = []; code = false; }
      else { close(); code = true; }
      continue;
    }
    if (code) { buf.push(raw); continue; }
    let m;
    if ((m = raw.match(/^#{1,6}\s+(.*)/))) { close(); out.push("<h4>" + inline(m[1]) + "</h4>"); }
    else if (/^\s*\|?[\s:-]+(?:\|[\s:-]+)+\|?\s*$/.test(raw)) { continue; }
    else if (/^\s*\|.*\|\s*$/.test(raw)) {
      const cells = raw.trim().replace(/^\|+|\|+$/g, "").split("|").map((c) => c.trim()).filter(Boolean);
      if (cells.length) {
        if (list !== "ul") { close(); out.push("<ul>"); list = "ul"; }
        out.push("<li>" + cells.map(inline).join(" — ") + "</li>");
      }
    }
    else if ((m = raw.match(/^\s*[-*•]\s+(.*)/))) {
      if (list !== "ul") { close(); out.push("<ul>"); list = "ul"; }
      out.push("<li>" + inline(m[1]) + "</li>");
    } else if ((m = raw.match(/^\s*\d+[.)]\s+(.*)/))) {
      if (list !== "ol") { close(); out.push("<ol>"); list = "ol"; }
      out.push("<li>" + inline(m[1]) + "</li>");
    } else if (!raw.trim()) close();
    else { close(); out.push("<p>" + inline(raw) + "</p>"); }
  }
  close();
  if (code) out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>");
  return out.join("");
}
