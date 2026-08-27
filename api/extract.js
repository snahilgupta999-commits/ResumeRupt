// Vercel serverless function to proxy /api/extract requests to Anthropic.
// Saves your Anthropic API key from reaching the browser.

// Behavior:
// - Accepts POST with JSON body. The client sends either:
//   1) { model, max_tokens, messages: [{ role: 'user', content: '...'} ] }
//   2) { model, max_tokens, messages: [ { type: 'image'|'document', source: { type:'base64', media_type, data } }, { type: 'text', text: '...' } ] }
// - Builds a prompt string and calls Anthropic's Responses API.
// - Returns JSON: { content: [ { type: 'text', text: '<model-output-as-text>' } ] }
//   This matches what the index.html client expects (it concatenates text blocks and parses JSON out of them).

// Security:
// - Requires ANTHROPIC_API_KEY to be set in the deployment environment.
// - If SHARED_SECRET is set in env, requests must include header `x-shared-secret: <secret>`.

// NOTE: This implementation builds a single prompt string from the client's `messages` array.
// For small/medium resumes this is fine. If you want true multimodal uploads where the model
// accepts binary file attachments, swap this to the official Anthropic multimodal call pattern
// (the exact shape can change over time). For now we embed the base64 data into the prompt so
// the model can read it.

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/responses';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(500).json({ error: 'Server missing ANTHROPIC_API_KEY environment variable' });

  const shared = process.env.SHARED_SECRET;
  if (shared) {
    const got = req.headers['x-shared-secret'] || req.headers['x-app-secret'];
    if (got !== shared) return res.status(401).json({ error: 'Missing or invalid shared secret' });
  }

  let body;
  try {
    body = req.body;
    if (!body || typeof body !== 'object') throw new Error('Invalid JSON body');
  } catch (err) {
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  const model = body.model || 'claude-sonnet-5';
  const max_tokens = body.max_tokens || body.max_tokens_to_sample || 4096;

  // Build a single prompt string from messages. This is intentionally simple and
  // robust for the formats this client emits.
  let prompt = '';
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m == null) continue;
      if (m.role && m.content) {
        // classic chat-style message
        prompt += `${m.content}\n\n`;
      } else if (m.type === 'text' && m.text) {
        prompt += `${m.text}\n\n`;
      } else if (m.type && m.source && m.source.type === 'base64' && m.source.data) {
        // embed the small base64 into the prompt so the model can read it.
        // Surround with markers so it's easier to grep/debug in logs.
        const media = m.source.media_type || 'application/octet-stream';
        prompt += `[BASE64 ${media} START]\n`;
        prompt += m.source.data + '\n';
        prompt += `[BASE64 ${media} END]\n\n`;
      } else if (typeof m === 'string') {
        prompt += m + '\n\n';
      }
    }
  } else if (typeof body.input === 'string') {
    prompt = body.input;
  } else if (typeof body.prompt === 'string') {
    prompt = body.prompt;
  } else {
    return res.status(400).json({ error: 'No messages/prompt provided' });
  }

  // Ensure prompt includes the extraction instruction if the client sent only a file blob
  // (client usually includes the SCHEMA_PROMPT in the last text message).

  // Call Anthropic Responses API
  try {
    const anthropicResp = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        input: prompt,
        max_tokens_to_sample: Math.min(max_tokens, 16384),
        temperature: 0.0
      })
    });

    if (!anthropicResp.ok) {
      const txt = await anthropicResp.text().catch(() => '');
      return res.status(502).json({ error: `Anthropic API error: ${anthropicResp.status}`, details: txt });
    }

    const data = await anthropicResp.json();

    // Heuristically extract the model's text output into a single string.
    // The Responses API has evolved; prefer output_text if present.
    let outText = '';
    if (typeof data.output_text === 'string' && data.output_text.trim()) {
      outText = data.output_text;
    } else if (Array.isArray(data.output)) {
      // output may be an array with content blocks
      try {
        outText = data.output.map(o => {
          if (typeof o === 'string') return o;
          if (o && o.content) {
            if (Array.isArray(o.content)) return o.content.map(c => c.text || '').join('');
            if (typeof o.content === 'string') return o.content;
          }
          return '';
        }).join('\n');
      } catch (e) {
        outText = JSON.stringify(data.output).slice(0, 2000);
      }
    } else if (data.completion) {
      outText = data.completion;
    } else {
      // fallback: stringify entire response for debugging
      outText = JSON.stringify(data);
    }

    // The client expects { content: [{type:'text', text: '...'}] }
    return res.status(200).json({ content: [{ type: 'text', text: outText }] });
  } catch (err) {
    console.error('Error calling Anthropic:', err);
    return res.status(500).json({ error: 'Failed to call Anthropic API', details: String(err) });
  }
}
