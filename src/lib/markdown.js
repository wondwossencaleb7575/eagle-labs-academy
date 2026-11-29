'use strict';
// A small, SAFE text formatter for lesson content, instructions and feedback.
// Everything is HTML-escaped FIRST; only this limited syntax is then turned into markup:
//   # / ## / ### headings      blank line = new paragraph       - or * list items      1. numbered items
//   ```python ... ``` code blocks      `inline code`      **bold**      *italic*      > quote      ---
//   [text](https://...) links (https only, open in a new tab)
// Raw HTML typed by an author is shown as text, never rendered.
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function inline(text) {
  let s = esc(text);
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  s = s.replace(/\[([^\]\n]{1,200})\]\((https:\/\/[^\s)]{1,500})\)/g, (m, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => `<code>${codes[Number(i)]}</code>`);
  return s;
}

function render(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [], list = null;
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.type}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.type}>`); list = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^```\s*([a-z0-9+-]{0,20})\s*$/i.exec(line);
    if (fence) {
      flushPara(); flushList();
      const code = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++]);
      out.push(`<pre class="code-block"${fence[1] ? ` data-lang="${esc(fence[1].toLowerCase())}"` : ''}><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,3})\s+(.+)$/.exec(line);
    if (h) { flushPara(); flushList(); const lvl = h[1].length + 1; out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`); continue; }
    if (/^---+\s*$/.test(line)) { flushPara(); flushList(); out.push('<hr>'); continue; }
    const q = /^>\s?(.*)$/.exec(line);
    if (q) { flushPara(); flushList(); out.push(`<blockquote>${inline(q[1])}</blockquote>`); continue; }
    const ul = /^\s*[-*]\s+(.+)$/.exec(line), ol = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (ul || ol) {
      flushPara();
      const type = ul ? 'ul' : 'ol';
      if (!list || list.type !== type) { flushList(); list = { type, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    flushList();
    para.push(line.trim());
  }
  flushPara(); flushList();
  return out.join('\n');
}

// Video and embed links. Only these hosts may be framed (the Content-Security-Policy allows exactly these).
function embedUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname.replace(/^www\./, '');
  if (host === 'youtube.com' || host === 'm.youtube.com') {
    const id = u.searchParams.get('v') || (/^\/(embed|shorts|live)\/([\w-]{6,20})/.exec(u.pathname) || [])[2];
    return id && /^[\w-]{6,20}$/.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
  }
  if (host === 'youtu.be') { const id = u.pathname.slice(1); return /^[\w-]{6,20}$/.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null; }
  if (host === 'youtube-nocookie.com' && /^\/embed\/[\w-]{6,20}$/.test(u.pathname)) return `https://www.youtube-nocookie.com${u.pathname}`;
  if (host === 'vimeo.com') { const id = (/^\/(\d{5,12})/.exec(u.pathname) || [])[1]; return id ? `https://player.vimeo.com/video/${id}` : null; }
  if (host === 'player.vimeo.com' && /^\/video\/\d{5,12}$/.test(u.pathname)) return `https://player.vimeo.com${u.pathname}`;
  if (host === 'drive.google.com') { const id = (/\/file\/d\/([\w-]{10,80})/.exec(u.pathname) || [])[1]; return id ? `https://drive.google.com/file/d/${id}/preview` : null; }
  if (host === 'docs.google.com' && /^\/(presentation|document|spreadsheets|forms)\/d\/[\w-]{10,80}/.test(u.pathname)) {
    const [, kind, id] = /^\/(presentation|document|spreadsheets|forms)\/d\/([\w-]{10,80})/.exec(u.pathname);
    return kind === 'presentation' ? `https://docs.google.com/presentation/d/${id}/embed` : kind === 'forms' ? `https://docs.google.com/forms/d/${id}/viewform?embedded=true` : `https://docs.google.com/${kind}/d/${id}/preview`;
  }
  return null;
}
const FRAME_HOSTS = ['https://www.youtube-nocookie.com', 'https://player.vimeo.com', 'https://drive.google.com', 'https://docs.google.com'];

module.exports = { render, inline, esc, embedUrl, FRAME_HOSTS };
