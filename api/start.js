import crypto from 'node:crypto';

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
    input = {};
  }

  const topic = String(input.topic || '').trim() || '오늘 점심 뭐 먹을까?';
  const minutes = Math.min(60, Math.max(1, Number(input.minutes || 1) || 1));

  const id = crypto.randomUUID();
  const end = Date.now() + minutes * 60000;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'connection': 'keep-alive',
    'x-session-id': id
  });

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('session', { id, end });

  const checks = [
    {
      name: 'ChatGPT',
      key: process.env.OPENAI_API_KEY,
      url: 'https://api.openai.com/v1/chat/completions',
      model: process.env.OPENAI_MODEL || 'gpt-4.1-mini',
      type: 'openai'
    },
    {
      name: 'Gemini',
      key: process.env.GEMINI_API_KEY,
      url: `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-2.5-flash'}:generateContent`,
      type: 'gemini'
    },
    {
      name: 'Claude',
      key: process.env.ANTHROPIC_API_KEY,
      url: 'https://api.anthropic.com/v1/messages',
      model: process.env.CLAUDE_MODEL || 'claude-sonnet-4-5',
      type: 'claude'
    }
  ];

  let count = 0;

  for (const item of checks) {
    if (!item.key) {
      send('failure', { name: item.name, message: 'API 키 미설정' });
      continue;
    }

    try {
      let r;
      if (item.type === 'gemini') {
        r = await fetch(`${item.url}?key=${encodeURIComponent(item.key)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: `주제 "${topic}"에 대해 한 문장으로 짧게 답해줘.` }] }]
          })
        });
      } else if (item.type === 'claude') {
        r = await fetch(item.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': item.key,
            'anthropic-version': '2023-06-01'
          },
          body: JSON.stringify({
            model: item.model,
            max_tokens: 200,
            messages: [{ role: 'user', content: `주제 "${topic}"에 대해 한 문장으로 짧게 답해줘.` }]
          })
        });
      } else {
        r = await fetch(item.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${item.key}`
          },
          body: JSON.stringify({
            model: item.model,
            messages: [{ role: 'user', content: `주제 "${topic}"에 대해 한 문장으로 짧게 답해줘.` }]
          })
        });
      }

      const bodyText = await r.text();
      if (!r.ok) {
        send('failure', { name: item.name, message: `HTTP ${r.status}: ${bodyText.slice(0, 180)}` });
        continue;
      }

      const data = JSON.parse(bodyText);
      let text = '';
      if (item.type === 'gemini') {
        text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      } else if (item.type === 'claude') {
        text = (data.content || []).map(x => x.text || '').join('\n');
      } else {
        text = data.choices?.[0]?.message?.content || '';
      }

      if (!text) {
        send('failure', { name: item.name, message: '응답 본문이 비어 있음' });
        continue;
      }

      count += 1;
      send('speech', { name: item.name, text, time: Date.now() });
    } catch (err) {
      send('failure', { name: item.name, message: err?.message || String(err) });
    }
  }

  send('done', { count });
  res.end();
}
