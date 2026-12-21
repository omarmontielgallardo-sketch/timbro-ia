// Worker de facturación asistida por IA (Groq, gratis). NO PROBADO: revisar antes de usar en producción.
// Variables: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, AI_API_KEY, AI_BASE_URL, AI_MODEL (cualquier IA compatible con OpenAI: OpenRouter, Groq, etc.)
// Lee claves de un archivo .env local (si existe)
try { for (const l of require('fs').readFileSync(__dirname + '/.env', 'utf8').split(/\r?\n/)) { const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, ''); } } catch (_) { /* sin .env */ }
const { chromium } = require('playwright');
const { createClient } = require('@supabase/supabase-js');

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const KEY = (process.env.AI_API_KEY || process.env.GROQ_API_KEY);
const MODELS = (process.env.AI_MODEL || process.env.GROQ_MODEL || 'google/gemma-4-31b-it:free,nvidia/nemotron-3.5-super-vl:free,google/gemma-4-26b-a4b-it:free').split(',').map(s => s.trim()).filter(Boolean);
let MI = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const upd = (id, o) => sb.from('timbro_jobs').update({ ...o, updated_at: new Date().toISOString() }).eq('id', id);

const S = (props, req) => ({ type: 'OBJECT', properties: props, required: req });
const str = { type: 'STRING' };
const DECLS = [
  { name: 'rellenar', description: 'Escribe texto en un campo (selector CSS)', parameters: S({ selector: str, valor: str }, ['selector', 'valor']) },
  { name: 'click', description: 'Hace clic en un elemento (selector CSS o text=Texto visible)', parameters: S({ selector: str }, ['selector']) },
  { name: 'elegir', description: 'Elige una opción de un select (selector CSS y valor o texto de la opción)', parameters: S({ selector: str, valor: str }, ['selector', 'valor']) },
  { name: 'pedir_captcha', description: 'Hay un captcha de imagen o texto que se escribe: pide al cliente que lo escriba. selector = la imagen del captcha, campo = el input donde se escribe', parameters: S({ selector: str, campo: str }, ['selector', 'campo']) },
  { name: 'terminado', description: 'La factura se solicitó con éxito (el portal confirmó)', parameters: { type: 'OBJECT', properties: { nota: str } } },
  { name: 'imposible', description: 'No se puede continuar (reCAPTCHA invisible, error del portal, falta un dato, etc.)', parameters: S({ motivo: str }, ['motivo']) },
];

/* Camino rápido por comercio conocido: llena el formulario sin IA y luego la IA solo continúa */
async function rapido(page, url, d, hist) {
  if (!/ZNAD_PORTAL_FACTURACION/i.test(url) || !d.id_tienda || !d.folio_nota) return;
  const f = String(d.fecha || '').split('-'); if (f.length !== 3) return;
  try { await page.click('#ButtonInicialOK', { timeout: 6000 }); } catch (_) {}
  await page.fill('#oInputRFC-inner', d.rfc || '');
  await page.fill('#oDatePickerFecha-inner', f[2] + '/' + f[1] + '/' + f[0]); await page.keyboard.press('Enter');
  await page.fill('#oInputTienda-inner', String(d.id_tienda).toUpperCase());
  await page.fill('#oInputTicket-inner', String(d.folio_nota).toUpperCase());
  await page.fill('#oInputImporte-inner', String(d.total));
  await page.click('#ComboBoxMedio-arrow, #ComboBoxMedio', { timeout: 6000 });
  await page.click('text=' + (d.medio_pago || 'Tarjeta de crédito'), { timeout: 6000 });
  await page.click('#oButtonSearch', { timeout: 6000 });
  hist.push('(formulario llenado y BUSCAR pulsado sin IA; continúa con lo que veas en pantalla)');
}
let NOACT = '';
async function gemini(parts) {
  // Groq (compatible con OpenAI): gratis, sin tarjeta
  const content = parts.map(p => p.text ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: 'data:' + p.inline_data.mime_type + ';base64,' + p.inline_data.data } });
  const tools = DECLS.map(d => ({ type: 'function', function: { name: d.name, description: d.description, parameters: toJson(d.parameters) } }));
  const body = { model: MODELS[MI], messages: [{ role: 'user', content }], tools, tool_choice: 'required', temperature: 0.1, max_tokens: 600 };
  let lastErr = '';
  for (let t = 0; t < 6; t++) {
    const r = await fetch((process.env.AI_BASE_URL || 'https://api.groq.com/openai/v1') + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/vnd.github+json, application/json', 'X-GitHub-Api-Version': '2022-11-28', authorization: 'Bearer ' + String(KEY).trim() }, body: JSON.stringify(body) });
    if (r.status === 429 || r.status >= 500) { lastErr = r.status + ' ' + (await r.text().catch(() => '')).slice(0, 160); console.log('IA', lastErr); if (MODELS.length > 1) { MI = (MI + 1) % MODELS.length; body.model = MODELS[MI]; } await sleep(6000 * (t + 1)); continue; }
    const raw = await r.text().catch(() => ''); let j = {}; try { j = JSON.parse(raw); } catch (_) { NOACT = 'respuesta no JSON (' + r.status + '): ' + raw.slice(0, 150); console.log(NOACT); } if (!r.ok) { const msg = (j.error && j.error.message) || r.status; if (MI < MODELS.length - 1 && [400, 402, 404].includes(r.status)) { MI++; body.model = MODELS[MI]; console.log('Cambio de modelo a', MODELS[MI], '(', msg, ')'); continue; } throw new Error('IA: ' + r.status + ' ' + raw.replace(/\s+/g, ' ').slice(0, 220)); }
    const tc = (((j.choices || [])[0] || {}).message || {}).tool_calls;
    if (!tc || !tc[0]) { const m0 = ((j.choices || [])[0] || {}); NOACT = 'sin acción: ' + String(((m0.message || {}).content) || '').slice(0, 120) + ' [' + (m0.finish_reason || (j.error && j.error.message) || (r.status + ' ' + raw.slice(0, 150))) + ']'; console.log(NOACT); return null; }
    let args = {}; try { args = JSON.parse(tc[0].function.arguments || '{}'); } catch (_) { /* vacío */ }
    return { name: tc[0].function.name, args };
  }
  throw new Error('La IA gratuita alcanzó su límite. Intenta en unos minutos. (' + lastErr + ')');
}
const toJson = s => { const o = { type: String(s.type).toLowerCase() }; if (s.properties) { o.properties = {}; for (const k in s.properties) o.properties[k] = toJson(s.properties[k]); } if (s.required) o.required = s.required; return o; };
const CONOCIDOS = [[/carne\s*-?\s*mart/i, 'https://ux.uxserv.com.mx:4430/neptune/facturacion/ZNAD_PORTAL_FACTURACION_V2.html?sap-client=100']];
async function buscar(page, d) {
  const com = String(d.comercio || '').trim();
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  const key = norm(com), words = com.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 2);
  const bad = /wikipedia|facebook|youtube|instagram|tiktok|twitter|x\.com|reddit|pinterest|linkedin|mercadolibre|amazon\.|merriam|wordreference|rae\.es|dictionary|diccionario|definicion|significado|google\.|bing\.|duckduckgo|yelp|tripadvisor|glassdoor|indeed|computrabajo|opinion|infobae|milenio|eluniversal/i;
  const out = [];
  const add = u => { try { const h = new URL(u); if (!/^https?:$/.test(h.protocol) || bad.test(h.hostname) || out.some(x => new URL(x).hostname === h.hostname && new URL(x).pathname === h.pathname)) return; out.push(h.href); } catch (_) {} };
  const unwrap = l => { try { const x = new URL(l); if (x.searchParams.get('uddg')) return x.searchParams.get('uddg'); if (/bing\.com$/.test(x.hostname) && x.searchParams.get('u')) { const v = x.searchParams.get('u'); if (/^a1/.test(v)) return Buffer.from(v.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } } catch (_) {} return l; };
  const kn = CONOCIDOS.find(([re]) => re.test(com)); if (kn) return [kn[1]];
  const queries = ['"' + com + '" facturación electrónica', '"' + com + '" facturar ticket cfdi', '"' + com + '" portal de facturación México'];
  for (const q of queries) {
    for (const url of ['https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q), 'https://www.bing.com/search?q=' + encodeURIComponent(q)]) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const links = await page.evaluate(() => [...document.querySelectorAll('a.result__a, li.b_algo h2 a')].map(a => a.href));
        for (const l of links) add(unwrap(l));
      } catch (_) {}
    }
    if (out.length >= 6) break;
  }
  const score = u => { const h = new URL(u), t = norm(h.hostname + h.pathname); let s = 0; if (key && t.includes(key)) s += 5; words.forEach(w => { if (t.includes(w)) s += 2; }); if (/factur|cfdi|invoice/.test(t)) s += 2; return s; };
  return out.map(u => [score(u), u]).sort((p, q) => q[0] - p[0]).map(x => x[1]).slice(0, 5);
}
async function run(job) {
  await upd(job.id, { estado: 'trabajando', mensaje: 'Abriendo el portal…' });
  const br = await chromium.launch({ headless: true });
  const page = await br.newPage({ viewport: { width: 1280, height: 900 } });
  const hist = []; let fin = false;
  try {
    let cands = job.portal ? [job.portal] : [];
    if (!cands.length) { await upd(job.id, { mensaje: 'Buscando el portal de facturación de ' + (job.datos.comercio || 'el comercio') + '…' }); cands = await buscar(page, job.datos); }
    if (!cands.length) throw new Error('No encontré el portal de facturación de ' + (job.datos.comercio || 'este comercio') + '. Pega la dirección en el ticket.');
    for (let ci = 0; ci < cands.length && !fin; ci++) {
    let skip = false; hist.length = 0;
    await upd(job.id, { portal: cands[ci], estado: 'trabajando', mensaje: 'Abriendo ' + new URL(cands[ci]).hostname + '…' });
    try { await page.goto(cands[ci], { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (_) { continue; }
    try { await rapido(page, cands[ci], job.datos, hist); } catch (er) { console.log('rapido falló', String(er.message).split('\n')[0]); }
    for (let i = 0; i < 22 && !fin && !skip; i++) {
      await sleep(2200);
      const shot = (await page.screenshot({ type: 'jpeg', quality: 60 })).toString('base64');
      const html = (await page.content()).slice(0, 5000);
      const instr = 'Eres un asistente que factura un ticket de compra en el portal oficial del comercio abierto en el navegador. El comercio del ticket es: ' + (job.datos.comercio || 'desconocido') + '. Si la página NO es el portal de facturación de ese comercio (o no se puede facturar ahí), usa imposible con motivo que empiece por NO_PORTAL. Para llegar al formulario puedes dar clic en enlaces como Facturación o Factura electrónica. Datos: Datos del ticket y del contribuyente (JSON): ' + JSON.stringify(job.datos) + '\nPasos ya hechos: ' + (hist.join(' | ') || 'ninguno') + '\nElige UNA herramienta para el siguiente paso. Llena todos los campos con los datos exactos; en uso de CFDI usa el que viene en los datos. Si hay un captcha de imagen/texto usa pedir_captcha; nunca intentes saltarlo. Solo llena lo que el portal pida; si un dato falta o está incompleto (ID de tienda, hora, etc.) búscalo en la imagen o en los datos, aproxímalo razonablemente o prueba sin él, pero NO te detengas por eso: intenta enviar el formulario. Usa imposible SOLO si hay reCAPTCHA invisible que bloquea, o el portal rechaza definitivamente el ticket tras intentarlo. Cuando el portal confirme que la factura se solicitó o se envió, usa terminado.';
      const c = await gemini([{ text: instr }, { inline_data: { mime_type: 'image/jpeg', data: shot } }, { text: 'HTML parcial de la página:\n' + html }]);
      if (!c) { hist.push('(' + (NOACT || 'sin acción') + ')'); continue; }
      const a = c.args || {}; let res = '';
      try {
        if (c.name === 'rellenar') { await page.fill(a.selector, a.valor, { timeout: 8000 }); res = 'rellenó ' + a.selector; }
        else if (c.name === 'click') { await page.click(a.selector, { timeout: 8000 }); res = 'clic ' + a.selector; }
        else if (c.name === 'elegir') { await page.selectOption(a.selector, a.valor, { timeout: 8000 }); res = 'eligió ' + a.valor; }
        else if (c.name === 'pedir_captcha') {
          const img = (await page.locator(a.selector).first().screenshot()).toString('base64');
          await upd(job.id, { estado: 'captcha', captcha_img: img, captcha_txt: null, mensaje: 'Escribe el texto de la imagen' });
          let txt = null;
          for (let k = 0; k < 120 && !txt; k++) { await sleep(3000); const { data } = await sb.from('timbro_jobs').select('captcha_txt').eq('id', job.id).single(); txt = data && data.captcha_txt; }
          if (!txt) throw new Error('El cliente no respondió el captcha');
          await page.fill(a.campo, txt); await upd(job.id, { estado: 'trabajando', captcha_img: null, mensaje: 'Continuando…' }); res = 'captcha escrito';
        } else if (c.name === 'terminado') { await upd(job.id, { estado: 'listo', mensaje: 'Factura solicitada; llegará al correo del contribuyente.' }); fin = true; }
        else if (c.name === 'imposible') { if (ci < cands.length - 1) { skip = true; } else { await upd(job.id, { estado: 'error', mensaje: a.motivo || 'No se pudo continuar' }); fin = true; } }
      } catch (er) { res = 'falló ' + c.name + ': ' + String(er.message).split('\n')[0]; }
      hist.push(res); if (hist.length > 12) hist.shift();
    }
    }
    if (!fin) await upd(job.id, { estado: 'error', mensaje: 'La IA no logró terminar. Portales: ' + cands.map(u => { try { return new URL(u).hostname; } catch (_) { return u; } }).join(', ') + '. Últimos pasos: ' + hist.slice(-3).join(' | ').slice(0, 260) });
  } catch (er) {
    const n = (job.datos && job.datos.reintentos) || 0;
    if (/alcanz[oó] su l[ií]mite/.test(er.message) && n < 8) await upd(job.id, { estado: 'pendiente', mensaje: 'Esperando cupo de la IA gratuita… ' + String(er.message).slice(-200), datos: Object.assign({}, job.datos, { reintentos: n + 1 }) });
    else await upd(job.id, { estado: 'error', mensaje: er.message });
  }
  await br.close();
}

(async () => {
  if (!KEY) { console.error('Falta AI_API_KEY'); process.exit(1); }
  const once = !!process.env.ONCE, end = Date.now() + 4.5 * 60 * 1000;
  for (;;) {
    try {
      const { data } = await sb.from('timbro_jobs').select('*').eq('estado', 'pendiente').order('created_at').limit(1);
      if (data && data[0]) await run(data[0]);
      else if (once) break; else await sleep(5000);
    } catch (er) { console.error(er.message); if (once) break; await sleep(8000); }
    if (once && Date.now() > end) break;
  }
  process.exit(0);
})();