// Minimal, safe markdown renderer for agent replies.
// Everything is HTML-escaped first; only a small allowlist of constructs is
// turned into markup afterwards. No external dependency.

function escapeHtml(s) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineFormat(escaped) {
  let s = escaped;
  // Links (http/https only; href is already HTML-escaped).
  s = s.replace(
    /\[([^\]]+)\]\((https?:[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>',
  );
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  s = s.replace(/(?<![\w])_([^_]+)_(?![\w])/g, "<em>$1</em>");
  return s;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isSeparatorRow(line) {
  return /^\s*\|?[\s:|-]+$/.test(line) && line.includes("---");
}

export function renderMarkdownSafe(md) {
  if (!md) return "";
  const placeholders = [];
  const stash = (html) => {
    const token = `\u0000${placeholders.length}\u0000`;
    placeholders.push(html);
    return token;
  };

  let src = String(md).replace(/\r\n?/g, "\n");

  // Fenced code blocks.
  src = src.replace(/```([^\n]*)\n([\s\S]*?)(?:```|$)/g, (_m, _lang, code) => {
    return `\n${stash(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`)}\n`;
  });
  // Inline code.
  src = src.replace(/`([^`\n]+)`/g, (_m, code) =>
    stash(`<code>${escapeHtml(code)}</code>`),
  );

  const escaped = escapeHtml(src);
  const lines = escaped.split("\n");
  const out = [];
  let i = 0;

  const isBlockStart = (idx) => {
    const line = lines[idx];
    if (/^\u0000\d+\u0000$/.test(line.trim())) return true;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) return true;
    if (/^\s*>\s?/.test(line)) return true;
    if (/^\s*[-*]\s+/.test(line)) return true;
    if (/^\s*\d+[.)]\s+/.test(line)) return true;
    if (line.includes("|") && idx + 1 < lines.length && isSeparatorRow(lines[idx + 1])) return true;
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const tokenMatch = trimmed.match(/^\u0000(\d+)\u0000$/);
    if (tokenMatch) {
      out.push(placeholders[Number(tokenMatch[1])]);
      i++;
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inlineFormat(heading[2].trim())}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }

    // GFM table.
    if (line.includes("|") && i + 1 < lines.length && isSeparatorRow(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${head.map((c) => `<th>${inlineFormat(c)}</th>`).join("")}</tr></thead>`;
      const tbody = rows
        .map((r) => `<tr>${r.map((c) => `<td>${inlineFormat(c)}</td>`).join("")}</tr>`)
        .join("");
      out.push(`<table>${thead}<tbody>${tbody}</tbody></table>`);
      continue;
    }

    // Blockquote.
    if (/^\s*>\s?/.test(line)) {
      const parts = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        parts.push(inlineFormat(lines[i].replace(/^\s*>\s?/, "").trim()));
        i++;
      }
      out.push(`<blockquote><p>${parts.join("<br>")}</p></blockquote>`);
      continue;
    }

    // Lists.
    const unordered = line.match(/^\s*[-*]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (unordered || ordered) {
      const tag = unordered ? "ul" : "ol";
      const itemRe = unordered ? /^\s*[-*]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/;
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(itemRe);
        if (!m) break;
        items.push(`<li>${inlineFormat(m[1].trim())}</li>`);
        i++;
      }
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    // Paragraph: consecutive plain lines.
    const parts = [inlineFormat(trimmed)];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(i)) {
      parts.push(inlineFormat(lines[i].trim()));
      i++;
    }
    out.push(`<p>${parts.join("<br>")}</p>`);
  }

  let html = out.join("\n");
  html = html.replace(/\u0000(\d+)\u0000/g, (_m, n) => placeholders[Number(n)] || "");
  return html;
}
