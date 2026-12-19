const {call} = require('./permissions');
const detailUrl = id => 'https://www.cardududu.com/detail?mapId=' + encodeURIComponent(id);
const entities = {amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:' '};
function decode(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (raw, key) => {
    if (key[0] !== '#') return entities[key.toLowerCase()];
    const code = Number(key.slice(1).replace(/^x/i,'0x'));
    return code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });
}

// The public detail page lists the point date, then nickname/date and body pairs.
function parseComments(html) {
  if (typeof html !== 'string') throw Error('评论格式异常');
  const text = html.replace(/<!--[\s\S]*?-->/g,'')
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi,'')
    .replace(/<\/?(?:div|p|li|br|h[1-6]|section|article|tr|td)\b[^>]*>/gi,'\n')
    .replace(/<[^>]*>/g,' ').replace(/\s*\n\s*/g,'\n');
  const end = text.search(/文明发帖\s*(?:&nbsp;\s*)*和谐交流/);
  if (end < 0) throw Error('未识别评论区域');
  const lines = decode(text.slice(0,end)).split('\n').map(s=>s.trim()).filter(Boolean);
  if (lines.at(-1)?.startsWith('还没有评论')) return [];
  const entries = [];
  let dated = false;
  for (const line of lines) {
    const match = line.match(/(\d{4}-\d\d-\d\d\s+\d\d:\d\d:\d\d)$/);
    if (!match) {
      if (dated) entries.push(line);
      continue;
    }
    if (!dated) { dated = true; continue; }
    const author = line.slice(0,match.index).trim() || (typeof entries.at(-1) === 'string' && entries.pop()) || '匿名用户';
    entries.push({author,time:match[1],body:''});
  }
  const comments = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') comments.push(entry);
    else if (comments.length) {
      const last = comments.at(-1);
      last.body += (last.body ? '\n' : '') + entry;
    }
  }
  if (!comments.length || comments.some(c=>!c.body)) throw Error('无法读取评论正文');
  return comments;
}

async function fetchComments(id) {
  let response;
  try {
    response = await call('request',{url:detailUrl(id),method:'GET',dataType:'text',timeout:12000});
  } catch (error) {
    const message = error?.errMsg || error?.message || '';
    if (/domain list|合法域名|url not in domain/i.test(message)) {
      throw Error('微信已拦截评论请求，请检查 request 合法域名配置。');
    }
    if (/timeout|超时/i.test(message)) throw Error('评论请求超时，请稍后重试。');
    throw Error('无法连接评论网站，请检查网络。');
  }
  if (response.statusCode !== 200) throw Error('评论网站返回 HTTP ' + response.statusCode);
  return parseComments(response.data);
}
module.exports = {fetchComments, parseComments};
