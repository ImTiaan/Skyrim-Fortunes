async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return null;
  return JSON.parse(raw);
}

async function groqChat({ apiKey, model, prompt, maxTokens }) {
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.9,
      max_tokens: maxTokens
    })
  });

  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after');
    const text = await response.text().catch(() => '');
    const err = new Error(`Groq error (${response.status}): ${text.slice(0, 800)}`);
    err.statusCode = response.status;
    err.retryAfter = retryAfter;
    throw err;
  }

  const data = await response.json();
  const out = data?.choices?.[0]?.message?.content;
  return typeof out === 'string' ? out.trim() : '';
}

module.exports = async (req, res) => {
  try {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const body = await readJson(req);
    const readingId = body?.readingId;
    const cards = body?.cards;
    const positions = body?.positions;
    const prompt = body?.prompt;

    if (!readingId || !Array.isArray(cards) || !Array.isArray(positions) || typeof prompt !== 'string') {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Invalid payload' }));
      return;
    }

    const channel = String(body?.channel || 'default').slice(0, 64);
    const key = `fortunes:state:${channel}`;
    const state = {
      type: 'state',
      payload: { readingId, cards, positions },
      timestamp: new Date().toISOString()
    };

    const restUrl = process.env.UPSTASH_REDIS_REST_URL;
    const restToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (restUrl && restToken) {
      const setRes = await fetch(`${restUrl.replace(/\/+$/, '')}/set/${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${restToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(state)
      });
      const data = await setRes.json().catch(() => null);
      if (data?.error) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: data.error }));
        return;
      }
    }

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'Missing GROQ_API_KEY' }));
      return;
    }

    const model = String(body?.model || 'llama-3.1-8b-instant');
    const maxTokens = Math.min(1500, Math.max(200, Number(body?.maxTokens || 900)));

    let text = '';
    try {
      text = await groqChat({ apiKey, model, prompt, maxTokens });
    } catch (e) {
      const status = Number(e?.statusCode || 500);
      if (status === 429) {
        const retryAfter = e?.retryAfter;
        if (retryAfter) res.setHeader('retry-after', retryAfter);
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ error: 'Rate limited by Groq. Please retry shortly.' }));
        return;
      }
      throw e;
    }

    if (!text) {
      text = 'The visions are clouded. The cards speak, but their words are lost in smoke.';
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ text }));
  } catch (e) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: String(e?.message || e) }));
  }
};
