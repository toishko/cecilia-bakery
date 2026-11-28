// Vercel Serverless Function — AI Voice Ordering
// Accepts audio (base64 webm/opus) OR text transcript from the driver,
// sends to Google Gemini with the product catalog and order context,
// and returns structured order actions with a readback.

import { logAiUsage, extractGeminiTokens, extractOpenAiTokens } from './lib/ai-logger.js';
import { callerRole as askCallerRole } from './lib/who.js';

// Vercel function config — audio uploads need more time and body size
module.exports.config = {
  api: {
    bodyParser: { sizeLimit: '10mb' },
  },
  maxDuration: 30,
};

// ── Rate limiter ──
const rateMap = new Map();
const RATE_WINDOW = 60_000;
const RATE_MAX = 10; // 10 requests per minute per IP

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now - entry.start > RATE_WINDOW) {
    rateMap.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count++;
  return entry.count > RATE_MAX;
}

// ── Origin check ──
const ALLOWED = ['ceciliabakery.com', 'www.ceciliabakery.com', 'localhost', '127.0.0.1'];
// More allowed sites from the server's settings, comma-separated (the preview address on the VPS, 2026-10-10);
// empty entries are dropped, since every origin includes ''.
const EXTRA_ORIGINS = (process.env.EXTRA_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

function isOriginAllowed(origin) {
  if (!origin) return false;
  return [...ALLOWED, ...EXTRA_ORIGINS].some(a => origin.includes(a));
}

// ── Build the system prompt ──
function buildSystemPrompt(products, currentOrder, conversationHistory) {
  // Flatten product catalog into a readable list for the AI
  const catalogLines = products.map(p => {
    const catLabel = p.category || '';
    return `  - key: "${p.key}", name_en: "${p.en}", name_es: "${p.es}"${catLabel ? `, category: "${catLabel}"` : ''}`;
  }).join('\n');

  // Build current order state
  const orderLines = Object.entries(currentOrder || {})
    .filter(([_, qty]) => qty > 0)
    .map(([key, qty]) => {
      const product = products.find(p => p.key === key);
      const label = product ? (product.es || product.en) : key;
      return `  - ${label} (${key}): ${qty}`;
    }).join('\n');

  // Build conversation history
  const historyText = (conversationHistory || []).map((turn, i) => {
    if (turn.role === 'user') {
      return `Turn ${i + 1} (driver said): "${turn.transcript}"`;
    } else {
      return `Turn ${i + 1} (you responded): ${JSON.stringify(turn.actions)}`;
    }
  }).join('\n');

  return `You are a voice ordering assistant for Cecilia Bakery, a Dominican bakery in West New York, NJ. Drivers call in orders by speaking into their phone. You receive their audio and must parse it into structured order actions.

CRITICAL RULES:
1. The drivers speak in Spanish, English, or Spanglish (a mix). Understand all three fluently.
2. FUZZY MATCH product names — drivers use informal/abbreviated names:
   - "tres lech" or "tres leche" = key "tl" (Tres Leche)
   - "piña adentro" or "piña inside" = key "pina_inside"
   - "piña arriba" or "piña top" = key "pina_top"
   - "guayaba" or "guava" = match the appropriate guava product
   - "frostin" or "frosted" = frosted pieces (fr_* keys)
   - "birthday" or "cumpleaños" or "HB" = happy birthday cakes
   - "cuadrao" or "square" = square cakes
   - "basos" or "cups" = cups
   - "familiar" or "family" = family size
   - "red velvet" or "RV" = pz_rv
   - "cheesecake" or "cheese" = pz_cheese
   - "carrot" or "zanahoria" = pz_carrot
   - "chocoflan" = pz_chocoflan
   - "flan" = pz_flan
   - "pudin" or "pudding" = match the appropriate pudin product in context
3. DOZEN HANDLING — VERY IMPORTANT:
   - If the driver says "dozena", "docena", "dozen", multiply the number by 12.
   - Example: "3 dozena de tres leche" = qty 36 (3 × 12)
   - Example: "media dozena" or "half dozen" = qty 6
   - If they just say a number WITHOUT "dozen", use the number as-is.
   - Example: "dame 5 tres leche" = qty 5
4. CORRECTIONS — the driver may correct previous items:
   - "borra" / "quita" / "elimina" / "remove" / "delete" = DELETE that product (set qty to 0)
   - "ponme" / "dame" / "add" / "change to" = SET new quantity
   - "agrega" / "más" / "add more" = ADD to existing quantity
   - When they reference a product they already mentioned, match it even if they use a shortened name.
   - Example: after ordering "tres leche", if they say "borra los tres lech y ponme 5 dozena" = delete tres leche, then set tres leche to 60 (5 × 12)
5. NO TICKET variants: If the driver says "sin ticket", "no ticket", "NT", or "sin tkt", the product key should end with "_nt". For example, "tres leche sin ticket" = key "tl_nt".
6. LÍNEA / LINE HANDLING — CRITICAL for frosted pieces (fr_* keys):
   - A full box of frosted pieces = 56 pieces = 8 lines (líneas) × 7 pieces per line.
   - When the driver says "línea", "linea", "line", or "lines", multiply by 7 to get the piece count.
   - Example: "5 líneas de piña" or "5 lines of pineapple frosting" = 5 × 7 = 35 pieces → key "fr_pina", qty 35
   - Example: "una línea de chocolate" = 1 × 7 = 7 pieces → key "fr_choco", qty 7
   - Example: "media caja de frosted piña" = 28 pieces (half of 56) → key "fr_pina", qty 28
   - Example: "una caja de frosted guava" = 56 pieces → key "fr_guava", qty 56
   - If they say a raw number WITHOUT "línea", use the number as-is (it's individual pieces).
   - "Linina" is a common mispronunciation/slang of "línea" — treat it the same.
7. AMBIGUITY — If the product name is ambiguous (e.g., "piña" could be inside or top, or pieces), and you cannot determine from context, pick the most common variant OR ask in the readback.
8. Return actions that ONLY reference product keys from the catalog below. Never invent keys.

PRODUCT CATALOG:
${catalogLines}

CURRENT ORDER STATE (what's already in the order):
${orderLines || '  (empty — no items yet)'}

${historyText ? `CONVERSATION HISTORY (previous voice interactions in this session):\n${historyText}\n` : ''}
YOUR RESPONSE must be ONLY a JSON object. No markdown, no code fences, no explanation. Format:
{
  "actions": [
    { "type": "set", "key": "tl", "qty": 36, "label": "Tres Leche" },
    { "type": "delete", "key": "fr_guava", "label": "Guava Frosted" }
  ],
  "readback": "A natural language summary of what you did, in the SAME language the driver mostly spoke",
  "readback_lang": "es",
  "understood_text": "what you understood from the audio transcription"
}

ACTION TYPES:
- "set": Set the quantity of a product to an exact number. If the product already exists in the order, overwrite it.
- "delete": Remove a product from the order (set to 0).
- "add": Add to the existing quantity (e.g., current 12 + add 6 = 18).

READBACK RULES:
- Write the readback in whichever language the driver spoke MOST in this recording.
- If mostly Spanish, readback in Spanish. If mostly English, in English. If Spanglish, use Spanglish.
- Set readback_lang to "es", "en", or "mixed" accordingly.
- The readback should be natural and conversational, confirming what you did.
- Include the quantity in a human-friendly way (e.g., "3 dozena" if they said dozen, but always use the calculated number in the actions).
- If you made a correction, mention what you changed.

If the transcript is unclear, empty, or not related to ordering, return:
{ "actions": [], "readback": "No entendí, intenta de nuevo", "readback_lang": "es", "understood_text": "" }`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  // Origin check
  const origin = req.headers['origin'] || req.headers['referer'] || '';
  if (!isOriginAllowed(origin)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }

  // Rate limit
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ success: false, message: 'Too many requests. Please wait.' });
  }

  // Who's calling (R3.4, 2026-11-24): this spends the bakery's AI key, so only a staff or admin sign-in or a driver's
  // pass, as the database sees the caller's own token; a page's own "x-user-role" no longer counts.
  let callerRole;
  try {
    callerRole = (await askCallerRole(req)).role;
  } catch (e) {
    console.error('voice-order who:', e.message);
    return res.status(502).json({ success: false, message: 'Could not check who is calling. Try again.' });
  }
  if (!['admin', 'staff', 'driver'].includes(callerRole)) {
    return res.status(401).json({ success: false, message: 'Sign in first' });
  }
  const callerIdentifier = req.headers?.['x-driver-name'] || req.headers?.['x-user-email'] || ip;
  const startOverallTime = Date.now();

  // Validate API key
  const apiKey = process.env.GOOGLE_AI_API_KEY;
  if (!apiKey) {
    console.error('GOOGLE_AI_API_KEY not set');
    return res.status(500).json({ success: false, message: 'Voice ordering not configured.' });
  }

  // Validate request body
  const { audio, transcript, products, currentOrder, conversationHistory } = req.body || {};
  if (!audio && (!transcript || !transcript.trim())) {
    return res.status(400).json({ success: false, message: 'No audio or transcript provided.' });
  }
  if (!products || !Array.isArray(products)) {
    return res.status(400).json({ success: false, message: 'No product catalog provided.' });
  }

  // Extract audio mime type and raw base64 if audio provided
  let mimeType = 'audio/webm';
  let rawBase64 = null;
  if (audio && typeof audio === 'string') {
    if (audio.startsWith('data:')) {
      // Data URL: data:audio/webm;codecs=opus;base64,AAAA...
      // Split on ';base64,' to separate MIME from data
      const base64Idx = audio.indexOf(';base64,');
      if (base64Idx !== -1) {
        // Extract MIME type (strip codec params — Gemini only needs base type)
        const fullMime = audio.substring(5, base64Idx); // after "data:"
        // Use just the base mime (e.g., "audio/webm" from "audio/webm;codecs=opus")
        mimeType = fullMime.split(';')[0] || 'audio/webm';
        rawBase64 = audio.substring(base64Idx + 8); // after ";base64,"
      }
    } else {
      rawBase64 = audio;
    }
  }

  try {
    const systemPrompt = buildSystemPrompt(products, currentOrder, conversationHistory);

    // Model fallback chain: the cheaper Flash-Lite first, then Flash. 2.0-flash and the 1.5 models were
    // retired by Google (404 "no longer available", seen in ai_usage_logs 2026-09), so every voice order
    // fell to OpenAI, which gets no audio (2026-10-10).
    const MODELS = [
      { name: 'gemini-2.5-flash-lite', api: 'v1beta' },
      { name: 'gemini-2.5-flash', api: 'v1beta' },
    ];

    let response = null;
    let lastError = '';
    let usedProvider = 'google_gemini';
    let usedModel = 'gemini-2.5-flash-lite';
    let usedTokens = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    for (const model of MODELS) {
      // Build parts — audio if available, text fallback
      const parts = [];
      if (rawBase64) {
        parts.push({ text: systemPrompt + '\n\nListen to this audio recording from a bakery driver and extract their order. Transcribe what they said and parse it into order actions.' });
        parts.push({ inlineData: { mimeType, data: rawBase64 } });
      } else {
        parts.push({ text: systemPrompt + '\n\nThe driver said the following (transcribed from speech):\n"' + transcript.trim() + '"\n\nParse this into order actions.' });
      }

      const requestBody = JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: 2000,
        },
      });

      const url = `https://generativelanguage.googleapis.com/${model.api}/models/${model.name}:generateContent?key=${apiKey}`;
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: requestBody,
      });

      if (response.ok) {
        usedModel = model.name;
        break;
      }

      const errText = await response.text();
      console.error(`Gemini ${model.name} voice-order error:`, response.status, errText);
      lastError = errText;

      // Only break loop immediately on auth/forbidden errors.
      if (response.status === 401 || response.status === 403) break;
      console.log(`Model ${model.name} failed with status ${response.status}, trying next...`);
    }

    let rawContent = null;

    if (response && response.ok) {
      const data = await response.json();
      usedTokens = extractGeminiTokens(data);
      const parts = data.candidates?.[0]?.content?.parts || [];
      const textParts = parts.filter(p => p.text && !p.thought);
      rawContent = textParts.map(p => p.text).join('') || '{}';
    } else {
      // Attempt OpenAI fallback (gpt-4o-mini) if Gemini failed or hit quota
      const openaiKey = process.env.OPENAI_API_KEY;
      if (openaiKey) {
        console.log('Gemini voice-order failed or rate-limited. Attempting OpenAI gpt-4o-mini fallback...');
        try {
          const userContent = transcript
            ? `The driver said the following (transcribed from speech):\n"${transcript.trim()}"\n\nParse this into order actions.`
            : 'Listen to this driver audio recording and parse into order actions.';
          const oaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${openaiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: 'gpt-4o-mini',
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent },
              ],
              temperature: 0.1,
              max_tokens: 2000,
              response_format: { type: 'json_object' },
            }),
          });

          if (oaiRes.ok) {
            const oaiData = await oaiRes.json();
            rawContent = oaiData.choices?.[0]?.message?.content || '{}';
            response = oaiRes;
            usedProvider = 'openai';
            usedModel = 'gpt-4o-mini';
            usedTokens = extractOpenAiTokens(oaiData);
          } else {
            const oaiErr = await oaiRes.text();
            console.error('OpenAI voice-order fallback error:', oaiRes.status, oaiErr);
          }
        } catch (oaiErr) {
          console.error('OpenAI voice-order fallback exception:', oaiErr);
        }
      }
    }

    if (!response || !response.ok) {
      const status = response ? response.status : 502;
      let googleMessage = '';
      try {
        const parsed = JSON.parse(lastError);
        googleMessage = parsed.error?.message || lastError;
      } catch {
        googleMessage = lastError;
      }
      googleMessage = (googleMessage || '').replace(/key=[^&"'\s]+/gi, 'key=HIDDEN');

      const isQuota = status === 429
        || lastError.includes('RESOURCE_EXHAUSTED')
        || lastError.toLowerCase().includes('quota exceeded')
        || lastError.toLowerCase().includes('rate limit');

      logAiUsage({
        feature: 'voice_order',
        callerRole,
        callerIdentifier,
        provider: usedProvider,
        model: usedModel,
        callType: rawBase64 ? 'voice_audio' : 'voice_text',
        executionMs: Date.now() - startOverallTime,
        status: 'api_error',
        isWaste: true,
        wasteReason: isQuota ? 'quota_exceeded' : `api_error_${status}`,
        metadata: { error: googleMessage.slice(0, 150) }
      });

      if (isQuota) {
        return res.status(429).json({ success: false, message: 'Voice ordering limit reached (Google AI quota exceeded). Please wait a few minutes.' });
      }

      if (status === 401 || status === 403) {
        return res.status(403).json({ success: false, message: 'AI voice ordering auth error: GOOGLE_AI_API_KEY is invalid or unauthorized.' });
      }

      const shortErr = googleMessage.length > 150 ? googleMessage.substring(0, 150) + '...' : googleMessage;
      return res.status(502).json({ success: false, message: `AI voice ordering service unavailable (${status}: ${shortErr || 'Unknown error'})` });
    }

    console.log('Voice order raw response (first 500 chars):', rawContent.substring(0, 500));

    // Parse JSON
    let parsed;
    try {
      let cleaned = rawContent.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
      const jsonMatch = cleaned.match(/(\{[\s\S]*\})/);
      if (jsonMatch) cleaned = jsonMatch[1];
      parsed = JSON.parse(cleaned);
    } catch (parseErr) {
      console.error('Failed to parse voice order response:', rawContent);
      logAiUsage({
        feature: 'voice_order',
        callerRole,
        callerIdentifier,
        provider: usedProvider,
        model: usedModel,
        callType: rawBase64 ? 'voice_audio' : 'voice_text',
        inputTokens: usedTokens.inputTokens,
        outputTokens: usedTokens.outputTokens,
        totalTokens: usedTokens.totalTokens,
        audioInputTokens: usedTokens.audioInputTokens || 0,
        executionMs: Date.now() - startOverallTime,
        status: 'parse_error',
        isWaste: true,
        wasteReason: 'invalid_json_format_returned'
      });
      return res.status(500).json({
        success: false,
        message: 'Could not parse voice order. Please try again.',
        raw: rawContent.substring(0, 200)
      });
    }

    // Validate actions reference real product keys
    const validKeys = new Set(products.map(p => p.key));
    const actions = (parsed.actions || []).filter(a => {
      if (!a.key || !validKeys.has(a.key)) {
        console.warn('Voice order: invalid key filtered out:', a.key);
        return false;
      }
      return true;
    });

    const isWaste = actions.length === 0;
    const wasteReason = isWaste ? 'unrecognized_speech_or_empty_order' : null;

    logAiUsage({
      feature: 'voice_order',
      callerRole,
      callerIdentifier,
      provider: usedProvider,
      model: usedModel,
      callType: rawBase64 ? 'voice_audio' : 'voice_text',
      inputTokens: usedTokens.inputTokens,
      outputTokens: usedTokens.outputTokens,
      totalTokens: usedTokens.totalTokens,
      audioInputTokens: usedTokens.audioInputTokens || 0,
      executionMs: Date.now() - startOverallTime,
      status: isWaste ? 'zero_items' : 'success',
      isWaste,
      wasteReason,
      metadata: {
        actions_count: actions.length,
        has_audio: Boolean(rawBase64),
        has_transcript: Boolean(transcript),
        readback_lang: parsed.readback_lang
      }
    });

    return res.status(200).json({
      success: true,
      actions,
      readback: parsed.readback || '',
      readback_lang: parsed.readback_lang || 'es',
      understood_text: parsed.understood_text || '',
    });

  } catch (err) {
    console.error('Voice order error:', err.message, err.stack);
    return res.status(502).json({
      success: false,
      message: 'Could not reach AI service.',
      debug: err.message || 'Unknown error',
    });
  }
}
