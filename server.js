import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';

const port = process.env.PORT || 3000;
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

const sessions = new Map();

async function ask(name, topic, history, signal) {
  const p = providers[name];
  if (!p.key) throw Error(name + ' API 키가 설정되지 않았습니다.');
  const system = `당신은 실제 AI 토론 참여자 ${name}입니다. 한국어로 핵심 주장과 근거를 제시하고 다른 참여자의 주장에 직접 반박하거나 질문하세요. 허위 인용 금지. 150단어 이내.`;
  const transcript = history.slice(-12).map(x => x.name + ': ' + x.text).join('\n\n');
  let body, headers = { 'content-type': 'application/json' };
  if (name === 'Claude') {
    headers['x-api-key'] = p.key;
    headers['anthropic-version'] = '2023-06-01';
    body = {
      model: p.model,
      max_tokens: 500,
      system,
      messages: [{ role: 'user', content: '주제: ' + topic + '\n토론 기록:\n' + transcript + '\n다음 발언을 해주세요.' }]
    };
  } else {
    headers.Authorization = 'Bearer ' + p.key;
    body = {
      model: p.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: '주제: ' + topic + '\n토론 기록:\n' + transcript + '\n다음 발언을 해주세요.' }
      ],
      max_tokens: 500
    };
  }
  const r = await fetch(p.url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!r.ok) throw Error(name + ' 응답 오류 ' + r.status);
  const d = await r.json();
  return name === 'Claude' ? d.content.map(x => x.text || '').join('\n') : d.choices[0].message.content;
}

export default async function handler(req, res) {
  try {
    const u = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && ['/', '/manifest.webmanifest', '/icon.svg', '/sw.js'].includes(u.pathname)) {
      const file = u.pathname === '/' ? 'index.html' : u.pathname.slice(1);
      const type = file.endsWith('.html')
        ? 'text/html'
        : file.endsWith('.svg')
        ? 'image/svg+xml'
        : file.endsWith('.js')
        ? 'text/javascript'
        : 'application/manifest+json';
      res.writeHead(200, { 'content-type': type + '; charset=utf-8' });
      res.end(await readFile(new URL('./' + file, import.meta.url)));
      return;
    }

    if (req.method === 'POST' && (u.pathname === '/stop' || u.pathname === '/api/stop')) {
      const s = sessions.get(u.searchParams.get('id'));
      if (s) s.abort();
      res.end();
      return;
    }

    if (req.method === 'POST' && (u.pathname === '/start' || u.pathname === '/api/start')) {
      let raw = '';
      for await (const c of req) raw += c;
      if (raw.length > 10000) { res.writeHead(413); res.end(); return; }
      let input;
      try { input = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
      const topic = String(input.topic || '').trim();
      const minutes = Number(input.minutes);
      if (!topic || topic.length > 1000 || !Number.isInteger(minutes) || minutes < 1 || minutes > 60) {
        res.writeHead(400);
        res.end('주제 또는 시간 오류');
        return;
      }

      const id = crypto.randomUUID();
      const controller = new AbortController();
      const end = Date.now() + minutes * 60000;
      const history = [];
      sessions.set(id, controller);

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
        'x-session-id': id
      });
      const send = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
      send('session', { id, end });
      res.on('close', () => controller.abort());
      const timer = setTimeout(() => controller.abort(), minutes * 60000);

      try {
        let i = 0;
        while (!controller.signal.aborted && Date.now() < end) {
          const name = ['ChatGPT', 'Gemini', 'Claude'][i++ % 3];
          try {
            const text = await ask(name, topic, history, controller.signal);
            if (controller.signal.aborted) break;
            history.push({ name, text });
            send('speech', { name, text, time: Date.now() });
          } catch (e) {
            if (controller.signal.aborted) break;
            send('failure', { name, message: e.message });
          }
          if (i >= 3 && history.length === 0) break;
          await new Promise(r => {
            const t = setTimeout(r, 2000);
            controller.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
          });
        }
        send('done', { count: history.length });
      } finally {
        clearTimeout(timer);
        sessions.delete(id);
        res.end();
      }
      return;
    }

    res.writeHead(404);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}

if (!process.env.VERCEL) {
  http.createServer((req, res) => handler(req, res)).listen(port);
}
