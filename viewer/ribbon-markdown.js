// The report formats one complete side, including folded lines. Tokens
// partition each original line in half-open UTF-16 ranges. A break covers
// the original LF or CRLF. Each table cell owns the pipe to its right.
// Return null on a budget failure so the host can offer the source.
export function reportMarkdown(lines) {
  if (lines.length > 10000) return null;
  const bodies = [];
  let size = 0;
  for (const line of lines) {
    size += line.length;
    if (line.length > 16384 || size > 1 << 20) return null;
    bodies.push(line.replace(/\r?\n$/, ""));
  }

  const maxTokens = 512;
  const rows = [];
  let fence = null;
  let columns = null;
  let rawEnd = null;
  let remaining = 32768;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const row = { block: "paragraph", tokens: [] };
    const tokens = row.tokens;
    const edge = /^ {0,3}(`{3,}|~{3,})/.exec(body);
    if (fence) {
      if (edge && edge[1].startsWith(fence) && !body.slice(edge[0].length).trim()) {
        fence = null;
        row.block = "fence";
      } else {
        row.block = "code";
      }
      add(tokens, fence ? "text" : "marker", 0, body.length);
    } else if (rawEnd || !edge && startsHTML(body)) {
      columns = null;
      add(tokens, "text", 0, body.length);
      if (rawEnd.test(body)) rawEnd = null;
    } else if (edge && (edge[1][0] === "~" || !body.includes("`", edge[0].length))) {
      columns = null;
      fence = edge[1];
      row.block = "fence";
      add(tokens, "marker", 0, body.length);
    } else {
      const separator = columns && rows[i - 1].block === "header";
      if (!columns && body.includes("|") && bodies[i + 1]?.includes("|")) {
        columns = alignment(bodies[i + 1]);
      }
      if (columns && tableRow(body, row, columns, separator)) {
        row.block = separator ? "separator" : rows[i - 1]?.cells ? "table" : "header";
      } else {
        columns = null;
        paragraph(body, row);
      }
    }
    add(tokens, "break", body.length, lines[i].length);
    remaining -= tokens.length;
    if (tokens.length > maxTokens || remaining < 0) return null;
    rows.push(row);
  }
  return rows;

  // Inside a comment or raw HTML block, a fence is just text. Skip
  // ambiguous comment openers after escapes and inline code delimiters.
  function startsHTML(body) {
    const tag = /^ {0,3}<(pre|script|style|textarea)(?=[ \t>]|$)/i.exec(body);
    if (tag) {
      rawEnd = {
        pre: /<\/pre[ \t]*>/i, script: /<\/script[ \t]*>/i,
        style: /<\/style[ \t]*>/i, textarea: /<\/textarea[ \t]*>/i,
      }[tag[1].toLowerCase()];
    } else if (/^[^<\\`]*\x3c!--/.test(body)) {
      rawEnd = /-->/;
    }
    return rawEnd;
  }

  function add(tokens, kind, from, to) {
    // One extra token signals overflow. Cap even temporary spans on a malformed line.
    if (to > from && tokens.length <= maxTokens) tokens.push({ kind, from, to });
  }

  function paragraph(body, row) {
    if (/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(body)) {
      add(row.tokens, "text", 0, body.length);
      return;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)/.exec(body);
    const quote = /^ {0,3}>[ \t]?/.exec(body);
    const list = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[([ xX])\][ \t]+)?/.exec(body);
    const prefix = heading || quote || list;
    const from = prefix?.[0].length || 0;
    if (heading) row.block = "h" + heading[1].length;
    else if (quote) row.block = "quote";
    else if (list) row.block = !list[1] ? "list" : list[1] === " " ? "task" : "done";
    add(row.tokens, "marker", 0, from);
    if (/^(?: {4}| {0,3}\t)/.test(body) || body.includes("|") || !inline(body, from, body.length, row.tokens)) {
      row.tokens.length = prefix ? 1 : 0;
      add(row.tokens, "text", from, body.length);
    }
  }

  // Only plain, rectangular pipe tables qualify. A pipe inside a code
  // span or link leaves an incomplete inline construct in its cell.
  function cellsOf(body) {
    if (!body.includes("|") || body.includes("\\") || /^(?: {4}| {0,3}\t)/.test(body)) return null;
    const cells = [];
    let start = 0;
    for (let i = 0; i <= body.length; i++) {
      if (i < body.length && body[i] !== "|") continue;
      const text = body.slice(start, i).trim();
      if (text || start && i < body.length) cells.push({ start, end: i, text });
      if (cells.length > 12) return null;
      start = i + 1;
    }
    return cells.length >= 2 ? cells : null;
  }

  function alignment(body) {
    const cells = cellsOf(body);
    if (!cells || !cells.every(({ text }) => /^:?-{3,}:?$/.test(text))) return null;
    return cells.map(({ text }) => !text.endsWith(":") ? "left" : text.startsWith(":") ? "center" : "right");
  }

  function tableRow(body, row, align, separator) {
    const cells = cellsOf(body);
    if (cells?.length !== align.length) return false;
    const tokens = [];
    let from = 0;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const to = i === cells.length - 1 ? body.length : cell.end + 1;
      if (separator) {
        add(tokens, "marker", from, to);
      } else {
        add(tokens, "syntax", from, cell.start);
        if (!inline(body, cell.start, cell.end, tokens)) return false;
        add(tokens, "syntax", cell.end, to);
      }
      cells[i] = { from, to, align: align[i] };
      from = to;
    }
    row.cells = cells;
    row.tokens.push(...tokens);
    return true;
  }

  // Scan flat spans. Each opener consumes through its closer or stops
  // the scan. A malformed span leaves the line literal, with no retry.
  function inline(body, start, end, tokens) {
    let plain = start;
    let at = start;
    while (at < end) {
      const ch = body[at];
      if (ch === "\\" || ch === "<" || ch === "~" && body[at + 1] === "~") return false;
      const image = ch === "!" && body[at + 1] === "[";
      if (ch === "[" || image) {
        const label = at + (image ? 2 : 1);
        let close = label;
        while (close < end && body[close] !== "]") {
          if ("[<\\".includes(body[close])) return false;
          close++;
        }
        if (close + 1 >= end || body[close + 1] !== "(") return false;
        let depth = 1;
        let last = close + 2;
        for (; last < end; last++) {
          const c = body[last];
          if (c === ")" && --depth === 0) break;
          if (c === "(" && ++depth > 2 || /[\s<>\\]/.test(c)) return false;
        }
        if (last === end || last === close + 2) return false;
        add(tokens, "text", plain, at);
        add(tokens, "syntax", at, label);
        add(tokens, image ? "image" : "link", label, close);
        add(tokens, "syntax", close, close + 2);
        add(tokens, "destination", close + 2, last);
        add(tokens, "syntax", last, last + 1);
        plain = at = last + 1;
        continue;
      }
      if (ch !== "*" && ch !== "_" && ch !== "`") {
        at++;
        continue;
      }
      let open = at + 1;
      while (open < end && body[open] === ch) open++;
      const code = ch === "`";
      // Read up to two UTF-16 units for the code point on either side.
      if (ch === "_" && /[\p{L}\p{N}]$/u.test(body.slice(Math.max(start, at - 2), at))) {
        at = open;
        continue;
      }
      if (!code && (open - at > 2 || open === end || /\s/.test(body[open]))) return false;
      let close = open;
      let last;
      while (close < end) {
        if (body[close] !== ch) {
          if (!code && "*_`[<\\".includes(body[close])) return false;
          close++;
          continue;
        }
        last = close + 1;
        while (last < end && body[last] === ch) last++;
        if (last - close === open - at) break;
        if (!code) return false;
        close = last;
      }
      if (close === end || !code && (/\s/.test(body[close - 1]) ||
          ch === "_" && /^[\p{L}\p{N}]/u.test(body.slice(last, last + 2)))) return false;
      add(tokens, "text", plain, at);
      add(tokens, "syntax", at, open);
      add(tokens, code ? "code" : open - at === 1 ? "em" : "strong", open, close);
      add(tokens, "syntax", close, last);
      plain = at = last;
    }
    add(tokens, "text", plain, end);
    return true;
  }
}
