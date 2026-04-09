const http = require('http');
const fs = require('fs');
const path = require('path');

function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      if (!key) continue;
      let value = trimmed.slice(idx + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (_) {}
}

loadDotEnv();

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 5178);
const LOG_PATH = path.join(__dirname, 'readings.jsonl');

let lastState = null;
const sseClients = new Set();

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(text);
}

async function readBodyJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return null;
  return JSON.parse(raw);
}

function broadcast(message) {
  const data = `data: ${JSON.stringify(message)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

async function ollamaGenerate({ ollamaUrl, model, prompt }) {
  const base = (ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const url = `${base}/api/generate`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model || 'llama3.1',
      prompt,
      stream: false,
    }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Ollama error (${response.status}): ${text.slice(0, 500)}`);
  }

  const data = await response.json();
  const out = typeof data?.response === 'string' ? data.response : '';
  return out.trim();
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
    const text = await response.text().catch(() => '');
    throw new Error(`Groq error (${response.status}): ${text.slice(0, 800)}`);
  }

  const data = await response.json();
  const out = data?.choices?.[0]?.message?.content;
  return typeof out === 'string' ? out.trim() : '';
}

async function appendLog(record) {
  const line = JSON.stringify(record) + '\n';
  await fs.promises.appendFile(LOG_PATH, line, 'utf8');
}

function serveFile(res, filePath) {
  const abs = path.join(__dirname, filePath);
  fs.readFile(abs, (err, buf) => {
    if (err) {
      sendText(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const contentType =
      ext === '.html' ? 'text/html; charset=utf-8' :
      ext === '.js' ? 'text/javascript; charset=utf-8' :
      ext === '.css' ? 'text/css; charset=utf-8' :
      'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType, 'Access-Control-Allow-Origin': '*' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/control')) {
      serveFile(res, 'control.html');
      return;
    }

    if (req.method === 'GET' && pathname === '/overlay') {
      serveFile(res, 'overlay.html');
      return;
    }

    if (req.method === 'GET' && pathname === '/tes') {
      serveFile(res, 'tes.html');
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/img/')) {
      const imgDir = path.join(__dirname, 'img');
      const rel = pathname.replace(/^\/img\//, '');
      const abs = path.normalize(path.join(imgDir, rel));
      if (!abs.startsWith(imgDir + path.sep)) {
        sendText(res, 400, 'Bad request');
        return;
      }
      fs.readFile(abs, (err, buf) => {
        if (err) {
          sendText(res, 404, 'Not found');
          return;
        }
        const ext = path.extname(abs).toLowerCase();
        const contentType =
          ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' :
          ext === '.png' ? 'image/png' :
          'application/octet-stream';
        res.writeHead(200, { 'Content-Type': contentType, 'Access-Control-Allow-Origin': '*' });
        res.end(buf);
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, lastState || { type: 'reset' });
      return;
    }

    if (req.method === 'GET' && pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.write('retry: 1000\n\n');

      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });

      if (lastState) {
        res.write(`data: ${JSON.stringify(lastState)}\n\n`);
      }

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch (_) {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 15000);

      return;
    }

    if (req.method === 'POST' && pathname === '/api/reset') {
      lastState = { type: 'reset' };
      broadcast(lastState);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/reading') {
      const body = await readBodyJson(req);
      const readingId = body?.readingId;
      const cards = body?.cards;
      const positions = body?.positions;

      if (!readingId || !Array.isArray(cards) || !Array.isArray(positions)) {
        sendJson(res, 400, { error: 'Invalid payload' });
        return;
      }

      lastState = {
        type: 'state',
        payload: {
          readingId,
          cards,
          positions,
        },
      };
      broadcast(lastState);

      const timestamp = new Date().toISOString();
      const seekerName = body?.seekerName || '';
      const seekerRace = body?.seekerRace || '';
      const question = body?.question || '';
      const spread = body?.spread || null;
      const prompt = body?.prompt || '';
      const model = body?.model || 'llama-3.1-8b-instant';
      const ollamaUrl = body?.ollamaUrl || 'http://127.0.0.1:11434';

      let text;
      let error = null;
      try {
        const groqKey = process.env.GROQ_API_KEY;
        if (groqKey) {
          text = await groqChat({ apiKey: groqKey, model, prompt, maxTokens: 900 });
        } else {
          text = await ollamaGenerate({ ollamaUrl, model, prompt });
        }
        if (!text) text = "The visions are clouded. The cards speak, but their words are lost in smoke.";
      } catch (e) {
        error = String(e?.message || e);
        text = "The visions are clouded. The cards speak, but their words are lost in smoke.";
      }

      const record = {
        timestamp,
        readingId,
        seekerName,
        seekerRace,
        question,
        spread,
        positions,
        cards,
        model,
        ollamaUrl,
        prompt,
        text,
        error,
      };

      try {
        await appendLog(record);
      } catch (e) {
        sendJson(res, 500, { error: `Could not write log file: ${String(e?.message || e)}` });
        return;
      }

      sendJson(res, 200, { text, error });
      return;
    }

    sendText(res, 404, 'Not found');
  } catch (e) {
    sendJson(res, 500, { error: String(e?.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`Server running:\n- Control: http://${HOST}:${PORT}/control\n- Overlay: http://${HOST}:${PORT}/overlay\n`);
});
