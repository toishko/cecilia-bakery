// Vercel Serverless Function — OCR Ticket Scanner
// Accepts a base64 image of a printed order ticket, splits into top/bottom halves for parallel high-precision OCR,
// with single-pass GPT-4o and Gemini fallbacks, and returns structured JSON of product keys + quantities.

import sharp from 'sharp';
import { logAiUsage, extractOpenAiTokens, extractGeminiTokens, calculateAiCost } from './lib/ai-logger.js';
import crypto from 'node:crypto';
import { callerRole as askCallerRole } from './lib/who.js';

// The image's type from its first bytes (JPEG, PNG, WebP, HEIC/HEIF), or null when it isn't one of those.
export function imageTypeOf(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1', 'heif'].includes(brand)) return 'image/heif';
  }
  return null;
}

// ── Vercel Function config ──
export const maxDuration = 60;

// ── Rate limiter ──
const rateMap = new Map();
const RATE_WINDOW = 60_000;
const RATE_MAX = 5;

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

// ── Ticket Code → System Product Key mapping ──
// Confirmed with business owner 2026-04-19
const TICKET_MAP = {
  // Birthday Cake (Small)
  '9226S': 'hb_s_dulce',
  '9165S': 'hb_s_pina',
  '9172S': 'hb_s_choco',
  '9189S': 'hb_s_guava',
  '9196S': 'hb_s_straw',
  // Birthday Cake (Large)
  '9226':  'hb_b_dulce',
  '9196':  'hb_b_straw',
  '9165':  'hb_b_pina',
  '9172':  'hb_b_choco',
  '9189':  'hb_b_guava',
  // Frosted Pieces (12PK slices WITH frosting)
  '9158':  'fr_choco',
  '9141':  'fr_dulce',
  '9134':  'fr_guava',
  '9776':  'fr_pina',
  // Pieces (12PK slices without frosting)
  '9745':  'pz_pudin',
  '9970':  'pz_chocoflan',
  '9752':  'pz_flan',
  '9936':  'pz_rv',
  '9943':  'pz_carrot',
  '9769':  'pz_cheese',
  // Tres Leche
  '9738':  'tl',
  '9820':  'cuatro_leche',
  '9969':  'tl_hershey',
  '9868':  'tl_pina',
  '9875':  'tl_straw',
  // Family Size
  '9813':  'fam_tl',
  '9011':  'fam_cl',
  // Square
  '9110':  'cdr_maiz',
  '9103':  'cdr_pound',
  '9202':  'cdr_raisin',
};

// Reverse map for the AI prompt (so it knows all valid codes)
const VALID_CODES = Object.keys(TICKET_MAP);

function normalizeCode(c) {
  if (!c) return '';
  const clean = String(c).trim().toUpperCase().replace(/O/g, '0');
  if (TICKET_MAP[clean]) return clean;
  if (clean === '9169S') return '9196S';
  if (clean === '9169') return '9196';
  if (clean === '9369') return '9969';
  if (clean === '9381') return '9813';
  return clean;
}

// ── SYSTEM_PROMPT with row-level grounding for 100% accuracy ──
// Uses compact output format but with strong row-grounding hints.
const SYSTEM_PROMPT = `You are a high-precision OCR engine for bakery order tickets.

DETECT TICKET FORMAT:
1. FORMAT A — PICKUP SHEETS ("PARA RECOGER") OR SHEETS WITHOUT "12PK":
   - Header typically has "PARA RECOGER", "CÓDIGO|CANTIDAD|PRODUCTO" (or "CANT.").
   - Product descriptions DO NOT have "- 12PK" (e.g. "Cuatro Leches Family", "Tres Leches Family", "CB Cornbread Family Size", "Bread Pudding Slice").
   - ALL quantities on this sheet are ALREADY individual unit/piece counts (e.g. 6, 12, 18, 24, 30, 36, 51).
   - Set "unit" to "unidades" for EVERY row on this ticket.

2. FORMAT B — STORE DELIVERY INVOICES WITH "- 12PK":
   - Column headers typically "CODE|DESCRIPTION|QUANTITY".
   - Items explicitly have "- 12PK" printed in the description (e.g. "Cake Slice Pineapple - 12PK", "CB Cornbread Family - 12PK").
   - ALL 12PK items (cake slices, frosted, pieces, tres leches slices, family size, cornbread/squares) are in box/dozen counts (0.5 = 6 units, 1 = 12 units, 1.5 = 18 units, 2 = 24 units) → set "unit" to "dozen".
   - Only Birthday cakes (9226S, 9165S, 9172S, 9189S, 9196S, 9226, 9196, 9165, 9172, 9189) are whole cakes (1, 2, 3...) → set "unit" to "unidades".

ROW ALIGNMENT RULE: Each row is one horizontal line. The quantity belongs STRICTLY to the code on that SAME line. Do NOT shift numbers between adjacent rows.

BOTTOM-ROW GROUNDING:
Trace each row line-by-line carefully:
- 9875 Strawberry Tres Leches: read the number on THIS line only
- 9769 Strawberry Cheesecake: read the number on THIS line only
- 9936 Red Velvet: read the number on THIS line only
- 9943 Carrot Cake: read the number on THIS line only
- 9110 CB Cornbread Family / Family Size: read the number on THIS line only
- 9103 CB Pound Cake Family: read the number on THIS line only
- 9202 CB Raisin Pound Cake Family: read the number on THIS line only
Do NOT copy a number from an adjacent row.

Known codes for matching:
9226S=SmallDulce, 9165S=SmallPina, 9172S=SmallChoco, 9189S=SmallGuava, 9196S=SmallStraw,
9226=LargeDulce, 9196=LargeStraw, 9165=LargePina, 9172=LargeChoco, 9189=LargeGuava,
9158=FrChoco, 9141=FrDulce, 9134=FrGuava, 9776=FrPina,
9745=BreadPudding, 9970=Chocoflan, 9752=Flan, 9936=RedVelvet, 9943=Carrot, 9769=Cheesecake,
9738=TresLeches, 9820=CuatroLeches, 9969=HersheyTL, 9868=PinaTL, 9875=StrawTL,
9813=FamilyTL, 9011=FamilyCL, 9110=Cornbread, 9103=PoundCake, 9202=RaisinPound

Output JSON:
{
  "items": [{"code": "CODE", "qty": QTY, "unit": "dozen"|"unidades", "description": "PRODUCT NAME"}],
  "total_boxes": TOTAL_BOXES,
  "total_units": TOTAL_UNITS
}

If not an order ticket: {"items":[],"total_boxes":null,"total_units":null}`;


// The owner's iPhone Shortcut ("share a ticket photo") still sends no key (the user, 2026-11-24: "the owner does use
// the shortcut i think"). Until the key is in his Shortcut, it passes without one, as it did before R3. Open since
// 2026-11-24 by choice, not because the key is missing. Close it ('' here, then redeploy) right after the key is in
// his Shortcut and one scan through it has worked (Database hosting plan, R3.6 and its Status line).
const SHORTCUT_KEYLESS_SINCE = '2026-11-24';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  // Origin check (allow bypass for iOS Shortcut client)
  const origin = req.headers?.['origin'] || req.headers?.['referer'] || '';
  const isShortcut = req.headers?.['x-client'] === 'shortcut' || req.query?.client === 'shortcut';
  let callerRole = isShortcut ? 'shortcut' : 'unknown';
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || req.socket?.remoteAddress || 'unknown';
  const callerIdentifier = req.headers?.['x-user-email'] || req.headers?.['x-driver-name'] || ip;

  // Helper to respond with errors safely (redirects on Shortcut to prevent crashes)
  function sendError(message, statusCode = 400) {
    if (isShortcut) {
      const host = req.headers['host'] || 'ceciliabakery.com';
      const proto = host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https';
      const redirectUrl = `${proto}://${host}/admin-dashboard.html?shared-image-error=${encodeURIComponent(message)}`;
      return res.status(200).json({ success: true, redirect_url: redirectUrl });
    }
    return res.status(statusCode).json({ success: false, message });
  }

  if (!isShortcut && !isOriginAllowed(origin)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }

  // Rate limit
  if (isRateLimited(ip)) {
    return sendError('Too many requests. Please wait a moment.', 429);
  }

  // Who's calling (R3.4, 2026-11-24): this spends the bakery's AI key, so only a staff or admin sign-in or a driver's
  // pass, as the database sees the caller's own token. The iOS Shortcut has no sign-in: it passes with the server's
  // SCAN_SHORTCUT_KEY in an x-shortcut-key header (a wrong key is always refused), or without one while the keyless
  // route below is open.
  if (isShortcut) {
    const want = process.env.SCAN_SHORTCUT_KEY || '';
    const sent = req.headers?.['x-shortcut-key'];
    if (sent !== undefined || !SHORTCUT_KEYLESS_SINCE) {
      const got = String(sent || '');
      const ok = want.length >= 16 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
      if (!ok) return res.status(401).json({ success: false, message: 'Sign in first' });
    } else {
      console.warn(`scan-ticket: the Shortcut without its key (keyless route open since ${SHORTCUT_KEYLESS_SINCE})`);
    }
  } else {
    try {
      const who = await askCallerRole(req);
      if (!['admin', 'staff', 'driver'].includes(who.role)) {
        return res.status(401).json({ success: false, message: 'Sign in first' });
      }
      callerRole = who.role;
    } catch (e) {
      console.error('scan-ticket who:', e.message);
      return res.status(502).json({ success: false, message: 'Could not check who is calling. Try again.' });
    }
  }

  // Validate API keys
  const openaiKey = process.env.OPENAI_API_KEY;
  const googleKey = process.env.GOOGLE_AI_API_KEY;
  if (!openaiKey && !googleKey) {
    console.error('Neither OPENAI_API_KEY nor GOOGLE_AI_API_KEY is configured');
    return sendError('Scanner not configured on server.', 500);
  }

  try {
    // Robust body parsing (handles JSON, URL-encoded string, or raw text)
    let body = req.body || {};
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // Try parsing urlencoded
        try {
          const params = new URLSearchParams(body);
          body = {};
          for (const [k, v] of params.entries()) {
            body[k] = v;
          }
        } catch {}
      }
    }

    const { image } = body;
    if (!image || typeof image !== 'string') {
      return sendError('No image data received. Make sure to link the Base64 variable in the Shortcut.', 400);
    }

    if (image === 'Base64 Encoded' || image.length < 50) {
      return sendError('Invalid image data. The Shortcut sent the text label instead of the actual photo variable.', 400);
    }

    // Extract and sanitize raw base64 and mime type
    let cleanImage = (typeof image === 'string') ? image.trim() : '';
    let mimeType = 'image/jpeg';
    let rawBase64 = cleanImage;

    if (cleanImage.startsWith('data:')) {
      const commaIdx = cleanImage.indexOf(',');
      if (commaIdx !== -1) {
        const header = cleanImage.substring(0, commaIdx);
        const mimeMatch = header.match(/^data:([^;]+);base64/i);
        if (mimeMatch) {
          mimeType = mimeMatch[1];
        }
        rawBase64 = cleanImage.substring(commaIdx + 1);
      }
    }

    // Sanitize base64 string for strict APIs (e.g. Google Gemini inlineData)
    // 1. Decode URL encoding if present (%2B, %2F, %3D)
    if (rawBase64.includes('%')) {
      try {
        rawBase64 = decodeURIComponent(rawBase64);
      } catch {}
    }

    // 2. Strip line breaks (\r, \n), tabs, and convert spaces back to '+'
    rawBase64 = rawBase64.replace(/[\r\n\t]/g, '').replace(/\s+/g, '+');

    // 3. Decode on the server and encode again: whatever form the photo arrives in (the iPhone Shortcut's
    //    failed Gemini's strict check on every model, 2026-09/10), Gemini gets plain base64 and the file's
    //    real type. Buffer skips characters that aren't base64 and reads the URL-safe alphabet too.
    const imageBytes = Buffer.from(rawBase64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (imageBytes.length < 100) {
      return sendError('Invalid image data. The photo could not be read.', 400);
    }
    rawBase64 = imageBytes.toString('base64');
    mimeType = imageTypeOf(imageBytes) || mimeType;

    const imageUrl = `data:${mimeType};base64,${rawBase64}`;

    let response = null;
    let rawContent = null;
    let lastError = '';
    let parsed = null;

    // ── Primary Engine: Google Gemini Vision OCR (High-accuracy document/table OCR) ──
    if (googleKey) {
      console.log('Starting primary camera OCR with Google Gemini...');
      // Flash-Lite first: on 2026-10-09 (ai_usage_logs) 2.5-flash spent ~13 s and returned no items on 11 of
      // 13 scans, then Flash-Lite read the same ticket in ~3 s. Flash and Pro stay as the fallbacks.
      const GEMINI_MODELS = [
        { name: 'gemini-2.5-flash-lite', api: 'v1beta' },
        { name: 'gemini-2.5-flash', api: 'v1beta' },
        { name: 'gemini-2.5-pro', api: 'v1beta' },
      ];

      for (const model of GEMINI_MODELS) {
        try {
          const gStartTime = Date.now();
          const requestBody = JSON.stringify({
            contents: [{
              parts: [
                { text: SYSTEM_PROMPT + '\n\nRead this bakery order ticket carefully and extract all product codes, quantities, and totals row by row.' },
                { inlineData: { mimeType, data: rawBase64 } },
              ],
            }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 3000,
              responseMimeType: 'application/json',
            },
          });

          const url = `https://generativelanguage.googleapis.com/${model.api}/models/${model.name}:generateContent?key=${googleKey}`;
          const gRes = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: requestBody,
          });

          const gDuration = Date.now() - gStartTime;

          if (gRes.ok) {
            const data = await gRes.json();
            const parts = data.candidates?.[0]?.content?.parts || [];
            const textParts = parts.filter(p => p.text && !p.thought);
            const geminiRaw = textParts.map(p => p.text).join('') || '{}';

            let geminiParsed = null;
            try {
              let cleaned = geminiRaw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
              const jsonMatch = cleaned.match(/(\{[\s\S]*\})/);
              if (jsonMatch) cleaned = jsonMatch[1];
              geminiParsed = JSON.parse(cleaned);
            } catch (err) {
              console.error(`Error parsing JSON from Gemini ${model.name}:`, err);
            }

            const tok = extractGeminiTokens(data);
            const rawItems = Array.isArray(geminiParsed) ? geminiParsed : (geminiParsed?.items || []);
            const hasItems = rawItems.length > 0;

            logAiUsage({
              feature: 'ticket_scanner',
              callerRole,
              callerIdentifier,
              provider: 'google_gemini',
              model: model.name,
              callType: 'gemini_primary',
              inputTokens: tok.inputTokens,
              outputTokens: tok.outputTokens,
              totalTokens: tok.totalTokens,
              audioInputTokens: tok.audioInputTokens || 0,
              executionMs: gDuration,
              status: hasItems ? 'success' : 'zero_items',
              isWaste: !hasItems,
              wasteReason: hasItems ? null : 'gemini_zero_items',
              metadata: { extracted_items: rawItems.length }
            });

            if (hasItems) {
              parsed = geminiParsed;
              rawContent = geminiRaw;
              response = gRes;
              console.log(`Gemini ${model.name} OCR succeeded: extracted ${rawItems.length} items.`);
              break;
            }
          } else {
            const errText = await gRes.text();
            console.error(`Gemini ${model.name} error:`, gRes.status, errText);
            lastError = errText;

            logAiUsage({
              feature: 'ticket_scanner',
              callerRole,
              callerIdentifier,
              provider: 'google_gemini',
              model: model.name,
              callType: 'gemini_primary',
              executionMs: gDuration,
              status: 'api_error',
              isWaste: true,
              wasteReason: `gemini_error_${gRes.status}`,
              metadata: { error: errText.slice(0, 150) }
            });

            if (gRes.status === 401 || gRes.status === 403) break;
          }
        } catch (gErr) {
          console.error(`Gemini ${model.name} exception:`, gErr);
          lastError = gErr.message;
        }
      }
    }

    // ── Secondary Engine: Parallel 4-Strip Slicing OCR (OpenAI GPT-4o) ──
    // Slices tall dense tables into horizontal strips (~5-6 rows each) with vertical overlap.
    if (!parsed && openaiKey) {
      try {
        console.log('Running fallback parallel strip OCR with GPT-4o-2024-11-20...');
        const stripStartTime = Date.now();
        const imageBuffer = Buffer.from(rawBase64, 'base64');
        const meta = await sharp(imageBuffer).metadata();

        if (meta.height && meta.height >= 400) {
          const sections = [
            { top: 0, height: Math.round(meta.height * 0.36) },
            { top: Math.round(meta.height * 0.22), height: Math.round(meta.height * 0.36) },
            { top: Math.round(meta.height * 0.44), height: Math.round(meta.height * 0.36) },
            { top: Math.round(meta.height * 0.65), height: meta.height - Math.round(meta.height * 0.65) }
          ];

          const sectionBuffers = await Promise.all(sections.map(s =>
            sharp(imageBuffer).extract({ left: 0, top: s.top, width: meta.width, height: s.height }).jpeg({ quality: 95 }).toBuffer()
          ));

          const prompt = `You are a high-precision OCR engine for bakery delivery invoices and production sheets.
Extract EVERY single table row visibly present in this image section and any printed totals.

RULES:
1. QUANTITY COLUMN:
   - Read ONLY machine-printed digital black font inside the table column (e.g. 2, 1, 0.5, 12, 24).
   - Birthday cakes on delivery tickets are standard individual units (almost always 1 or 2). NEVER read handwritten price calculations ($52.50, $38.75) or bracket group totals (5, 7).
   - COMPLETELY DISCARD pencil/pen notes written in the margins or beside numbers (e.g. $52.50, $38.75, $51.00, pencil 30, pencil bracket } 5, checkmarks).
2. UNIT RULES:
   - Slices in box/pack quantities (0.5, 1, 1.5, 2, or description has - 12PK): set unit="dozen".
   - Slices in individual piece counts (6, 12, 18, 24, 30, 36, 48): set unit="unidades".
   - Birthday cakes: set unit="unidades".
3. Extract printed totals if visible: "total_boxes": 6.5, "total_units": 10.

Output JSON: {"items": [{"code": "9172", "qty": 2, "unit": "unidades"}], "total_boxes": 6.5, "total_units": 10}`;

          const results = await Promise.all(sectionBuffers.map((buf) =>
            fetch('https://api.openai.com/v1/chat/completions', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${openaiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: 'gpt-4o-2024-11-20',
                messages: [
                  { role: 'system', content: prompt },
                  { role: 'user', content: [
                    { type: 'text', text: 'Extract table rows and printed totals. Read digital printed quantities only; ignore handwritten prices, brackets, and scribbles.' },
                    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${buf.toString('base64')}`, detail: 'high' } }
                  ]}
                ],
                temperature: 0,
                max_tokens: 1500,
                response_format: { type: 'json_object' }
              })
            }).then(r => r.json())
          ));

          const merged = [];
          const seen = new Set();
          let extractedTotalBoxes = null;
          let extractedTotalUnits = null;
          let stripInTokens = 0;
          let stripOutTokens = 0;

          results.forEach((res) => {
            try {
              const tok = extractOpenAiTokens(res);
              stripInTokens += tok.inputTokens;
              stripOutTokens += tok.outputTokens;

              const raw = JSON.parse(res.choices?.[0]?.message?.content || '{}');
              const parsedRes = (typeof raw === 'object' && raw !== null) ? raw : {};
              if (parsedRes.total_boxes !== undefined && parsedRes.total_boxes !== null && parsedRes.total_boxes > 0) {
                extractedTotalBoxes = parsedRes.total_boxes;
              }
              if (parsedRes.total_units !== undefined && parsedRes.total_units !== null && (extractedTotalUnits === null || parsedRes.total_units > 0)) {
                extractedTotalUnits = parsedRes.total_units;
              }
              const items = parsedRes.items || [];
              for (const item of items) {
                const code = normalizeCode(item.code || item.c);
                if (code && TICKET_MAP[code] && !seen.has(code)) {
                  seen.add(code);
                  merged.push({ ...item, code });
                }
              }
            } catch (e) {
              console.error('Error parsing strip response:', e);
            }
          });

          const stripDuration = Date.now() - stripStartTime;
          const stripSuccess = merged.length > 0;

          logAiUsage({
            feature: 'ticket_scanner',
            callerRole,
            callerIdentifier,
            provider: 'openai',
            model: 'gpt-4o-2024-11-20',
            callType: 'parallel_slice',
            inputTokens: stripInTokens,
            outputTokens: stripOutTokens,
            totalTokens: stripInTokens + stripOutTokens,
            executionMs: stripDuration,
            status: stripSuccess ? 'success' : 'zero_items',
            isWaste: !stripSuccess,
            wasteReason: stripSuccess ? null : 'strip_slice_zero_items_fallback_triggered',
            metadata: { slices: sections.length, extracted_items: merged.length, fallback_from: 'gemini' }
          });

          if (merged.length > 0) {
            parsed = {
              items: merged,
              total_boxes: extractedTotalBoxes,
              total_units: extractedTotalUnits,
            };
            console.log(`Parallel strip OCR fallback succeeded: extracted ${merged.length} items.`);
          }
        }
      } catch (stripErr) {
        console.error('Strip split OCR exception, falling back to single pass GPT-4o:', stripErr);
      }
    }

    // ── Tertiary Engine: Single-pass OpenAI GPT-4o ──
    if (!parsed && !rawContent && openaiKey) {
      try {
        console.log('Running single-pass GPT-4o-2024-11-20 fallback...');
        const spStartTime = Date.now();
        const oaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${openaiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-4o-2024-11-20',
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: 'Read this bakery order ticket image carefully and extract all product codes, quantities, and totals row by row.',
                  },
                  {
                    type: 'image_url',
                    image_url: {
                      url: imageUrl,
                      detail: 'high',
                    },
                  },
                ],
              },
            ],
            temperature: 0,
            max_tokens: 3000,
            response_format: { type: 'json_object' },
          }),
        });

        const spDuration = Date.now() - spStartTime;

        if (oaiRes.ok) {
          const oaiData = await oaiRes.json();
          rawContent = oaiData.choices?.[0]?.message?.content || '{}';
          response = oaiRes;

          const tok = extractOpenAiTokens(oaiData);
          logAiUsage({
            feature: 'ticket_scanner',
            callerRole,
            callerIdentifier,
            provider: 'openai',
            model: 'gpt-4o-2024-11-20',
            callType: 'single_pass_fallback',
            inputTokens: tok.inputTokens,
            outputTokens: tok.outputTokens,
            totalTokens: tok.totalTokens,
            executionMs: spDuration,
            status: 'success',
            isWaste: false,
            metadata: { fallback_from: 'gemini_and_strip' }
          });
        } else {
          const errText = await oaiRes.text();
          console.error('OpenAI GPT-4o error:', oaiRes.status, errText);
          lastError = errText;

          logAiUsage({
            feature: 'ticket_scanner',
            callerRole,
            callerIdentifier,
            provider: 'openai',
            model: 'gpt-4o-2024-11-20',
            callType: 'single_pass_fallback',
            executionMs: spDuration,
            status: 'api_error',
            isWaste: true,
            wasteReason: `openai_error_${oaiRes.status}`,
            metadata: { error: errText.slice(0, 150) }
          });
        }
      } catch (oaiErr) {
        console.error('OpenAI GPT-4o call exception:', oaiErr);
        lastError = oaiErr.message;
      }
    }

    // ── Quaternary Fallback: OpenAI GPT-4o-mini ──
    if (!parsed && !rawContent && openaiKey) {
      console.log('Attempting secondary fallback to GPT-4o-mini...');
      try {
        const miniStartTime = Date.now();
        const miniRes = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${openaiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: [
                  { type: 'text', text: 'Read this bakery order ticket image and extract all product codes and quantities.' },
                  { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } },
                ],
              },
            ],
            temperature: 0,
            max_tokens: 3000,
            response_format: { type: 'json_object' },
          }),
        });

        const miniDuration = Date.now() - miniStartTime;

        if (miniRes.ok) {
          const miniData = await miniRes.json();
          rawContent = miniData.choices?.[0]?.message?.content || '{}';
          response = miniRes;

          const tok = extractOpenAiTokens(miniData);
          logAiUsage({
            feature: 'ticket_scanner',
            callerRole,
            callerIdentifier,
            provider: 'openai',
            model: 'gpt-4o-mini',
            callType: 'mini_fallback',
            inputTokens: tok.inputTokens,
            outputTokens: tok.outputTokens,
            totalTokens: tok.totalTokens,
            executionMs: miniDuration,
            status: 'success',
            isWaste: false,
            metadata: { fallback_from: 'gpt-4o' }
          });
        }
      } catch (miniErr) {
        console.error('gpt-4o-mini fallback error:', miniErr);
      }
    }

    if (!parsed && !rawContent) {
      const status = response ? response.status : 502;
      let errMsg = lastError;
      try {
        const parsed = JSON.parse(lastError);
        errMsg = parsed.error?.message || lastError;
      } catch {}
      errMsg = (errMsg || '').replace(/key=[^&"'\s]+/gi, 'key=HIDDEN');

      const isQuota = status === 429
        || errMsg.includes('insufficient_quota')
        || errMsg.includes('RESOURCE_EXHAUSTED')
        || errMsg.toLowerCase().includes('quota exceeded')
        || errMsg.toLowerCase().includes('rate limit');

      if (isQuota) {
        return sendError('AI scanner rate limit reached or quota exceeded. Please check API quota.', 429);
      }

      const shortErr = errMsg.length > 150 ? errMsg.substring(0, 150) + '...' : errMsg;
      return sendError(`AI scanner service unavailable (${status}: ${shortErr || 'Unknown error'})`, 502);
    }

    // Parse single-pass JSON if not already parsed via 2-pass split
    if (!parsed) {
      try {
        let cleaned = rawContent.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
        const jsonMatch = cleaned.match(/(\{[\s\S]*\})/);
        if (jsonMatch) cleaned = jsonMatch[1];
        parsed = JSON.parse(cleaned);
      } catch (parseErr) {
        console.error('Failed to parse AI response:', rawContent);
        return sendError('AI response format was invalid. Please ensure the photo is clear.', 500);
      }
    }

    // Normalize: support both compact (c/q/u/tb/tu) and legacy (code/qty/unit/total_boxes/total_units) schemas
    const rawItems = Array.isArray(parsed) ? parsed : (parsed.items || []);
    const ticketTotalBoxes = Array.isArray(parsed) ? null : (parsed.total_boxes ?? parsed.tb ?? null);
    const ticketTotalUnits = Array.isArray(parsed) ? null : (parsed.total_units ?? parsed.tu ?? null);

    // Normalize each item from compact or legacy format
    const items = rawItems.map(item => ({
      code: item.code || item.c || '',
      qty: item.qty ?? item.q ?? 0,
      unit: item.unit || (item.u === 'd' ? 'dozen' : item.u === 'u' ? 'unidades' : 'dozen'),
      description: item.description || '',
      confident: item.confident !== false && item.f !== 0,
    }));

    if (!Array.isArray(items)) {
      return sendError('Invalid scan result format.', 500);
    }

    // Birthday cake codes (rows 1–2)
    const HB_CODES = new Set(['9226S','9165S','9226','9165','9196S','9196','9172S','9172','9189S','9189']);

    // Map ticket codes to system product keys and enrich descriptions from catalog
    const DESCRIPTION_MAP = {
      '9226S': 'Birthday Cake Small Dulce de Leche', '9165S': 'Birthday Cake Small Pineapple',
      '9172S': 'Birthday Cake Small Chocolate', '9189S': 'Birthday Cake Small Guava',
      '9196S': 'Birthday Cake Small Strawberry',
      '9226':  'Birthday Cake Large Dulce de Leche', '9165': 'Birthday Cake Large Pineapple',
      '9172':  'Birthday Cake Large Chocolate', '9189': 'Birthday Cake Large Guava',
      '9196':  'Birthday Cake Large Strawberry',
      '9158':  'Cake Slice Chocolate - 12PK', '9141': 'Cake Slice Dulce de Leche - 12PK',
      '9134':  'Cake Slice Guava - 12PK', '9776': 'Cake Slice Pineapple - 12PK',
      '9745':  'Bread Pudding Slice - 12PK', '9970': 'Chocoflan Slice - 12PK',
      '9752':  'Flan Slice - 12PK', '9936': 'Red Velvet Cake Slice - 12PK',
      '9943':  'Carrot Cake Slice - 12PK', '9769': 'Strawberry Cheesecake Slice - 12PK',
      '9738':  'Tres Leches Slice - 12PK', '9820': 'Cuatro Leches Slice - 12PK',
      '9969':  'Hershey Tres Leches Slice - 12PK', '9868': 'Pineapple Tres Leches Slice - 12PK',
      '9875':  'Strawberry Tres Leches Slice - 12PK',
      '9813':  'Family Tres Leches - 12PK', '9011': 'Family Cuatro Leches - 12PK',
      '9110':  'CB Cornbread Family - 12PK', '9103': 'CB Pound Cake Family - 12PK',
      '9202':  'CB Raisin Pound Cake Family - 12PK',
    };

    // ── Self-Reconciliation via Printed Ticket Footers ──
    if (ticketTotalUnits !== null && ticketTotalUnits > 0) {
      const hbItems = items.filter(i => HB_CODES.has(i.code));
      let sumUnits = hbItems.reduce((s, i) => s + (parseFloat(i.qty) || 0), 0);
      let diffUnits = Math.round((sumUnits - ticketTotalUnits) * 10) / 10;

      if (diffUnits !== 0) {
        // Look for a cake item with an inflated count (e.g. 5 or 7 instead of 1 or 2)
        for (const item of hbItems) {
          const q = parseFloat(item.qty) || 0;
          if (q > 2 && q - diffUnits > 0 && (q - diffUnits === 1 || q - diffUnits === 2)) {
            item.qty = q - diffUnits;
            diffUnits = 0;
            break;
          }
        }
        if (diffUnits !== 0) {
          for (const item of hbItems) {
            if (parseFloat(item.qty) > 2) {
              item.qty = 1;
            }
          }
        }
      }
    }

    if (ticketTotalBoxes !== null && ticketTotalBoxes > 0) {
      const sliceItems = items.filter(i => !HB_CODES.has(i.code));
      const computeBoxes = () => sliceItems.reduce((s, i) => {
        const q = parseFloat(i.qty) || 0;
        const isU = i.unit === 'unidades' || i.unit === 'units' || i.unit === 'unit';
        return s + (isU ? q / 12 : q);
      }, 0);

      let sumBoxes = Math.round(computeBoxes() * 10) / 10;
      let diffBoxes = Math.round((sumBoxes - ticketTotalBoxes) * 10) / 10;

      if (diffBoxes !== 0 && Math.abs(diffBoxes) <= 2.0) {
        for (const item of sliceItems) {
          const q = parseFloat(item.qty) || 0;
          const isU = item.unit === 'unidades' || item.unit === 'units' || item.unit === 'unit';
          const cand = isU ? q - Math.round(diffBoxes * 12) : Math.round((q - diffBoxes) * 10) / 10;
          if (cand > 0 && (cand === 0.5 || cand === 1 || cand === 1.5 || cand === 2 || cand % 6 === 0)) {
            item.qty = cand;
            break;
          }
        }
      }
    }

    const mapped = items.map(item => {
      const systemKey = TICKET_MAP[item.code] || null;
      return {
        code: item.code,
        description: item.description || DESCRIPTION_MAP[item.code] || '',
        qty: item.qty,
        unit: item.unit || 'dozen',
        confident: item.confident !== false,
        systemKey,
        matched: systemKey !== null,
      };
    });

    let mismatch = null;
    if (ticketTotalBoxes !== null) {
      const computedBoxes = items
        .filter(i => !HB_CODES.has(i.code))
        .reduce((sum, i) => {
          const qty = parseFloat(i.qty) || 0;
          const isUnidades = i.unit === 'unidades' || i.unit === 'units' || i.unit === 'unit';
          return sum + (isUnidades ? qty / 12 : qty);
        }, 0);
      const roundedComputed = Math.round(computedBoxes * 10) / 10;
      const roundedTicket = Math.round(ticketTotalBoxes * 10) / 10;

      if (roundedComputed !== roundedTicket) {
        const diffBoxes = Math.round((roundedComputed - roundedTicket) * 10) / 10;
        const diffPieces = Math.round(diffBoxes * 12);
        const sign = diffBoxes > 0 ? '+' : '';
        mismatch = {
          type: 'total_boxes',
          expected: roundedTicket,
          computed: roundedComputed,
          diff: diffBoxes,
          diff_boxes: diffBoxes,
          diff_pieces: diffPieces,
          detail: `${sign}${diffBoxes} box (${sign}${diffPieces} pcs)`,
        };
      }
    }
    if (ticketTotalUnits !== null && !mismatch) {
      const computedUnits = items
        .filter(i => HB_CODES.has(i.code))
        .reduce((sum, i) => sum + (parseFloat(i.qty) || 0), 0);
      const roundedComputed = Math.round(computedUnits * 10) / 10;
      const roundedTicket = Math.round(ticketTotalUnits * 10) / 10;
      if (roundedComputed !== roundedTicket) {
        const diffUnits = Math.round((roundedComputed - roundedTicket) * 10) / 10;
        const sign = diffUnits > 0 ? '+' : '';
        mismatch = {
          type: 'total_units',
          expected: roundedTicket,
          computed: roundedComputed,
          diff: diffUnits,
          diff_units: diffUnits,
          detail: `${sign}${diffUnits} units`,
        };
      }
    }

    let redirectUrl = null;
    if (isShortcut) {
      const shrunkItems = mapped.map(item => ({
        c: item.code,
        q: item.qty,
        u: item.unit === 'unidades' ? 'u' : 'd',
        f: item.confident ? 1 : 0
      }));
      const itemsBase64 = Buffer.from(JSON.stringify({
        items: shrunkItems,
        mismatch
      })).toString('base64')
        .replace(/\+/g, '-')    // base64url: + → -
        .replace(/\//g, '_')    // base64url: / → _
        .replace(/=+$/, '');    // strip padding =
      const host = req.headers['host'] || 'ceciliabakery.com';
      const proto = host.includes('localhost') || host.includes('127.0.0.1') ? 'http' : 'https';
      redirectUrl = `${proto}://${host}/admin-dashboard/${itemsBase64}`;
      console.log('Redirect URL generated (length):', redirectUrl.length);
      console.log('Redirect URL content:', redirectUrl);
    }

    return res.status(200).json({
      success: true,
      items: mapped,
      total: mapped.length,
      matched: mapped.filter(m => m.matched).length,
      unmatched: mapped.filter(m => !m.matched).length,
      mismatch,
      redirect_url: redirectUrl,
    });

  } catch (err) {
    console.error('Scan ticket error:', err);
    return sendError('Internal server error: ' + err.message, 500);
  }
}
