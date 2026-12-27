import crypto from 'node:crypto';

const providers = {
  ChatGPT: {
    url: 'https://api.openai.com/v1/chat/completions',
    key: process.env.OPENAI_API_KEY,
    model: process.env.OPENAI_MODEL || 'gpt-4.1-mini'
  },
  Gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    key: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash'
  },
  Claude: {
    url: 'https://api.anthropic.com/v1/messages',
    key: process.env.ANTHROPIC_API_KEY,
    model: process.env.CLAUDE_MODEL || 'claude-sonnet-4-5'
  }
};

async function ask(name, topic, history, signal) {
  const p = providers[name];
  if (!p?.key) throw new Error(`${name} API 키가 설정되지 않았습니다.`);

  const system = `당신은 실제 AI 토론 참여자 ${name}입니다. 한국어로 핵심 주장과 근거를 제시하고 다른 참여자의 주장에 직접 반박하거나 질문하세요. 150단어 이내.`;
  const transcript = history.slice(-12).map(x => `${x.name}: ${x.text}`).join('\n\n');

  let body;
  const headers = { 'content-type': 'application/json' };
  if (name === 'Claude') {
    headers['x-api-key'] = p.key;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: p.model,
      max_tokens: 500,
      system,
      messages: [{ role: 'user', content: `주제: ${topic}\n토론 기록:\n${transcript}\n다음 발언을 해주세요.` }]
    };
  } else {
    headers.Authorization = `Bearer ${p.key}`;
    body = {
      model: p.model,
      max_tokens: 500,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: `주제: ${topic}\n토론 기록:\n${transcript}\n다음 발언을 해주세요.` }
      ]
    };
  }

  const r = await fetch(p.url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  const rawText = await r.text();
  if (!r.ok) {
    throw new Error(`${name} ${r.status}: ${rawText.slice(0, 200)}`);
  }
  const d = JSON.parse(rawText);
  return name === 'Claude'
    ? (d.content || []).map(x => x.text || '').join('\n')
    : d.choices?.[0]?.message?.content || '';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let raw = '';
  for await (const c of req) raw += c;

  let input = {};
  try {
    input = JSON.parse(raw || '{}');
  } catch {
    res.writeHead(400);
    res.end('JSON 오류');
    return;
  }

  const topic = String(input.topic || '').trim() || '오늘 점심 뭐 먹을까?';
  const minutes = Math.min(60, Math.max(1, Number(input.minutes || 1) || 1));

  const id = crypto.randomUUID();
  const controller = new AbortController();
  const end = Date.now() + minutes * 60000;
  const history = [];

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
    'x-session-id': id
  });

  const send = (event, data) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  send('session', { id, end });
  req.on('close', () => controller.abort());

  const order = ['ChatGPT', 'Gemini', 'Claude'];
  let i = 0;

  try {
    while (!controller.signal.aborted && (i < 3 || Date.now() < end)) {
      const name = order[i % 3];
      i += 1;
      try {
        const text = await ask(name, topic, history, controller.signal);
        if (controller.signal.aborted) break;
        history.push({ name, text });
        send('speech', { name, text, time: Date.now() });
      } catch (e) {
        if (controller.signal.aborted) break;
        send('failure', { name, message: e?.message || String(e) });
      }
      if (i >= 3 && history.length === 0) break;
      await new Promise(r => setTimeout(r, 1000));
    }
    send('done', { count: history.length });
  } catch (e) {
    send('failure', { name: 'Server', message: e?.message || String(e) });
    send('done', { count: history.length });
  } finally {
    res.end();
  }
}
