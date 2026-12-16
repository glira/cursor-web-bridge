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

const LIST_LINE_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

/**
 * Render a collected list block (already-escaped lines) with nesting by
 * indentation and the ordered list's starting number preserved.
 */
function renderListBlock(blockLines) {
  const parseLevel = (startIdx, indent) => {
    const items = [];
    let idx = startIdx;
    while (idx < blockLines.length) {
      const m = blockLines[idx].match(LIST_LINE_RE);
      if (!m) {
        if (items.length && blockLines[idx].trim()) {
          items[items.length - 1].text += " " + blockLines[idx].trim();
          idx++;
          continue;
        }
        break;
      }
      const ind = m[1].length;
      if (ind < indent) break;
      if (ind > indent) {
        const sub = parseLevel(idx, ind);
        if (items.length) {
          items[items.length - 1].children.push(sub.items);
          idx = sub.next;
          continue;
        }
        idx = sub.next;
        continue;
      }
      const ordered = /\d/.test(m[2][0]);
      items.push({
        ordered,
        num: ordered ? parseInt(m[2], 10) || 1 : null,
        text: m[3],
        children: [],
      });
      idx++;
    }
    return { items, next: idx };
  };

  const renderItems = (items) => {
    if (!items.length) return "";
    const ordered = items[0].ordered;
    const tag = ordered ? "ol" : "ul";
    const startAttr =
      ordered && items[0].num && items[0].num !== 1 ? ` start="${items[0].num}"` : "";
    const body = items
      .map((it) => {
        const kids = it.children.map((c) => renderItems(c)).join("");
        return `<li>${inlineFormat(it.text.trim())}${kids}</li>`;
      })
      .join("");
    return `<${tag}${startAttr}>${body}</${tag}>`;
  };

  const first = blockLines[0].match(LIST_LINE_RE);
  const baseIndent = first ? first[1].length : 0;
  return renderItems(parseLevel(0, baseIndent).items);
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

  // Fenced code blocks (language kept as a class for styling/hooks).
  src = src.replace(/```([^\n]*)\n([\s\S]*?)(?:```|$)/g, (_m, lang, code) => {
    const safeLang = lang.trim().replace(/[^a-zA-Z0-9_-]/g, "");
    const cls = safeLang ? ` class="language-${safeLang}"` : "";
    return `\n${stash(`<pre><code${cls}>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`)}\n`;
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
      out.push(`<div class="table-wrap"><table>${thead}<tbody>${tbody}</tbody></table></div>`);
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

    // Lists (indent-aware nesting; ordered start preserved; indented
    // continuation lines belong to the previous item).
    if (LIST_LINE_RE.test(line)) {
      const blockLines = [];
      while (i < lines.length) {
        const l = lines[i];
        if (LIST_LINE_RE.test(l)) {
          blockLines.push(l);
          i++;
          continue;
        }
        if (l.trim() && /^\s{2,}\S/.test(l) && blockLines.length) {
          blockLines.push(l);
          i++;
          continue;
        }
        break;
      }
      out.push(renderListBlock(blockLines));
      continue;
    }

    // Paragraph: soft wraps join with a space; a line ending in 2+ spaces
    // is a hard break (<br>), like Cursor's own markdown.
    let para = "";
    let pendingBreak = false;
    while (i < lines.length && lines[i].trim() && (para === "" || !isBlockStart(i))) {
      const rawLine = lines[i];
      const piece = inlineFormat(rawLine.trim());
      para += (para === "" ? "" : pendingBreak ? "<br>" : " ") + piece;
      pendingBreak = / {2,}$/.test(rawLine);
      i++;
    }
    out.push(`<p>${para}</p>`);
  }

  let html = out.join("\n");
  html = html.replace(/\u0000(\d+)\u0000/g, (_m, n) => placeholders[Number(n)] || "");
  return html;
}
