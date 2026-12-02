// Local PII anonymizer - runs fully in the browser, no network access.
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-web/wasm";
import JSZip from "jszip";
import { renderAsync as renderDocx } from "docx-preview";

// ---------------------------------------------------------------- regex rules
// [entity, regex source, score] - edit or extend as needed
const PATTERNS = [
  ["LV_PERSONAS_KODS", String.raw`(?<![\d-])(?:[0-2]\d|3[0-2])\d{4}-?\d{5}(?![\d-])`, 0.9],
  ["EMAIL_ADDRESS", String.raw`(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+`, 1.0],
  ["IBAN_CODE", String.raw`\b(?!LV\d{11}\b)[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?\b`, 0.9],
  ["PHONE_NUMBER", String.raw`(?<![\d+])(?:\+|00)371[\s-]?\d{2}[\s-]?\d{3}[\s-]?\d{3}(?!\d)`, 0.95],
  ["PHONE_NUMBER", String.raw`(?<![\d+])\+\d{1,3}[\s-]?\d[\d\s-]{6,12}\d(?!\d)`, 0.7],
  ["PHONE_NUMBER", String.raw`(?<![\d-])[26]\d{3}[ ]?\d{4}(?![\d-])`, 0.5],
  ["PHONE_NUMBER", String.raw`(?<![\d-])[26]\d(?:[ ]\d{2}){3}(?![\d-])`, 0.5],
  ["VAT_NUMBER", String.raw`\bLV[ ]?\d{11}\b`, 0.9],                       // organisation data
  ["LV_REG_NUMBER", String.raw`(?<![\d-])[45]\d{10}(?![\d-])`, 0.6],          // organisation data
  ["IP_ADDRESS", String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`, 0.6],
].map(([label, src, score]) => ({ label, re: new RegExp(src, "gu"), score }));

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};
const isWordChar = (ch) => /[\p{L}\p{N}]/u.test(ch);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// embedded, gzip-compressed WebAssembly binaries
async function asset(id) {
  const b64 = $(id).textContent.trim();
  let bin;
  if (Uint8Array.fromBase64) bin = Uint8Array.fromBase64(b64);
  else {
    const s = atob(b64);
    bin = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bin[i] = s.charCodeAt(i);
  }
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------------------------------------------------------------- model
const M = { tok: null, session: null, id2label: {}, bos: 0, eos: 0, name: "" };
const MAX_TOKENS = 510, STRIDE = 128;

async function loadModel(fileList) {
  const files = [...fileList];
  const pick = (name) => files.find((f) => f.name === name);
  const tokJson = pick("tokenizer.json"), cfg = pick("config.json");
  const onnx = pick("model_quantized.onnx") || pick("model.onnx") || files.find((f) => f.name.endsWith(".onnx"));
  if (!tokJson || !cfg || !onnx)
    throw new Error("The folder must contain tokenizer.json, config.json and an .onnx file (see the setup notes).");
  const tokCfg = pick("tokenizer_config.json");
  M.tok = new Tokenizer(JSON.parse(await tokJson.text()), tokCfg ? JSON.parse(await tokCfg.text()) : {});
  M.id2label = JSON.parse(await cfg.text()).id2label || {};
  const labs = Object.values(M.id2label).map((l) => String(l).replace(/^[BIESLU]-/, "").toUpperCase().replace(/[^A-Z0-9]+/g, "_"));
  M.personLabel = ["PERSON_NAME", "PERSON", "PER", "NAME", "FULL_NAME"].find((l) => labs.includes(l)) || labs.find((l) => /PERSON/.test(l)) || "PERSON_NAME";
  const probe = M.tok.encode("a").ids;
  if (probe.length < 3) throw new Error("Tokenizer does not add start/end tokens - unsupported model type.");
  M.bos = probe[0]; M.eos = probe[probe.length - 1];

  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  if (!ort.env.wasm.wasmBinary) ort.env.wasm.wasmBinary = (await asset("wasm-ort")).buffer;
  const opts = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
  const ext = files.filter((f) => f.name.startsWith(onnx.name) && f.name !== onnx.name);
  if (ext.length) {
    opts.externalData = [];
    for (const f of ext) opts.externalData.push({ path: f.name, data: new Uint8Array(await f.arrayBuffer()) });
  }
  M.session = await ort.InferenceSession.create(new Uint8Array(await onnx.arrayBuffer()), opts);
  M.name = `${onnx.name} (${(onnx.size / 1048576).toFixed(0)} MB)`;
}

function tokenizeWords(text) {
  // tokenise word by word so every token keeps its character position
  const out = [];
  for (const m of text.matchAll(/\S+/gu)) {
    const w = m[0], enc = M.tok.encode(w, { add_special_tokens: false });
    const clean = enc.tokens.map((t) => t.replace(/^(▁|##|Ġ)/, ""));
    const joined = clean.join("");
    const exact = joined.length === w.length && joined.toLowerCase() === w.toLowerCase();
    let pos = m.index;
    enc.ids.forEach((id, i) => {
      if (exact) { out.push({ id, s: pos, e: pos + clean[i].length }); pos += clean[i].length; }
      else out.push({ id, s: m.index, e: m.index + w.length });
    });
  }
  return out;
}

async function runWindow(ids) {
  const n = ids.length + 2;
  const input = new BigInt64Array(n);
  input[0] = BigInt(M.bos); input[n - 1] = BigInt(M.eos);
  ids.forEach((id, i) => (input[i + 1] = BigInt(id)));
  const feeds = {};
  for (const name of M.session.inputNames) {
    if (name === "input_ids") feeds[name] = new ort.Tensor("int64", input, [1, n]);
    else if (name === "attention_mask") feeds[name] = new ort.Tensor("int64", new BigInt64Array(n).fill(1n), [1, n]);
    else feeds[name] = new ort.Tensor("int64", new BigInt64Array(n), [1, n]); // token_type_ids
  }
  const out = (await M.session.run(feeds))[M.session.outputNames[0]];
  const C = out.dims[2], d = out.data, res = [];
  for (let t = 1; t < n - 1; t++) {
    let max = -Infinity, arg = 0, sum = 0;
    for (let c = 0; c < C; c++) if (d[t * C + c] > max) { max = d[t * C + c]; arg = c; }
    for (let c = 0; c < C; c++) sum += Math.exp(d[t * C + c] - max);
    res.push({ arg, score: 1 / sum });
  }
  return res;
}

async function modelSpans(text) {
  const toks = tokenizeWords(text);
  if (!toks.length) return [];
  const preds = new Array(toks.length).fill(null);
  for (let ws = 0; ; ws += MAX_TOKENS - STRIDE) {
    const we = Math.min(ws + MAX_TOKENS, toks.length);
    const r = await runWindow(toks.slice(ws, we).map((t) => t.id));
    r.forEach((p, i) => {
      const margin = Math.min(i, we - ws - 1 - i);
      if (!preds[ws + i] || margin > preds[ws + i].margin) preds[ws + i] = { ...p, margin };
    });
    if (we >= toks.length) break;
  }
  const spans = [];
  let cur = null;
  toks.forEach((t, i) => {
    if (t.e <= t.s) return;
    const raw = String(M.id2label[preds[i].arg] ?? "O");
    if (raw === "O") { cur = null; return; }
    const label = raw.replace(/^[BIESLU]-/, "").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    if (cur && cur.label === label && t.s - cur.e <= 1 && !(raw.startsWith("B-") && t.s > cur.e)) {
      cur.e = Math.max(cur.e, t.e); cur.score = Math.max(cur.score, preds[i].score);
    } else {
      cur = { s: t.s, e: t.e, label, score: preds[i].score, src: "model" };
      spans.push(cur);
    }
  });
  for (const sp of spans) { // grow to whole words so Latvian endings are not left behind
    while (sp.s > 0 && isWordChar(text[sp.s - 1])) sp.s--;
    while (sp.e < text.length && isWordChar(text[sp.e])) sp.e++;
    if (isOrg(sp.label)) { // take the quotes and the legal form (SIA, AS ...) with the company name
      if (sp.s > 0 && QUOTES.includes(text[sp.s - 1])) sp.s--;
      if (sp.e < text.length && QUOTES.includes(text[sp.e])) sp.e++;
      const m = text.slice(0, sp.s).match(LEGAL_BEFORE);
      if (m) sp.s -= m[1].length;
    }
  }
  return spans;
}

const QUOTES = "\"'“”„«»‘’";
const LEGAL = "SIA|AS|A/S|VSIA|VAS|IK|PS|KS|ZS|UAB|OÜ|AB";
const LEGAL_BEFORE = new RegExp(`(?:^|[^\\p{L}\\p{N}])((?:${LEGAL})\\s+)$`, "u");
// ---------------------------------------------------------------- Latvian name rules (work without the model)
const personLabel = () => M.personLabel || "PERSON_NAME";
const isPersonLabel = (l) => l === personLabel() || (/PERSON|SURNAME|(^|_)NAME/.test(l) && !isOrg(l));
// words that typically introduce a person's name
const CUES = ["pārstāvis", "pārstāve", "pārstāvja", "pārstāves", "kontaktpersona", "vārds,? uzvārds", "vārds un uzvārds", "direktors", "direktore",
  "valdes loceklis", "valdes locekle", "valdes priekšsēdētājs", "valdes priekšsēdētāja", "prokūrists", "prokūriste", "pilnvarotā persona",
  "paraksttiesīgā persona", "atbildīgā persona", "atbildīgais", "atbildīgā", "sagatavoja", "sastādīja", "apstiprināja", "pārbaudīja", "saskaņoja",
  "izpildītājs", "pasūtītājs", "pircējs", "pārdevējs", "iznomātājs", "nomnieks", "īrnieks", "izīrētājs", "darbinieks", "darbiniece", "darba ņēmējs",
  "saņēmējs", "iesniedzējs", "autors", "autore", "vadītājs", "vadītāja", "grāmatvedis", "grāmatvede", "jurists", "juriste", "auditors", "auditore",
  "īpašnieks", "īpašniece", "kungs", "kundze", "k-gs", "k-dze", "personā"];
const CUE_RE = new RegExp(`(?<![\\p{L}])(?:${CUES.join("|")})(?:\\s*[:\\-–—]\\s*|[ \\t]+)`, "giu");
const NAME_AT = /(?:\p{Lu}\.\s?){1,2}\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)?|\p{Lu}\p{Ll}+(?:[ -]\p{Lu}\p{Ll}+){1,2}/yu;
const NAME_STOP = new Set(["Latvijas", "Rīgas", "Valsts", "Republikas", "Eiropas", "Līguma", "Puses", "Pircējs", "Pārdevējs", "Pasūtītājs", "Izpildītājs"]);
// common Latvian first names; all case forms are generated below
const FIRST_NAMES = `Jānis Juris Andris Aivars Pēteris Mārtiņš Edgars Kārlis Kristaps Artūrs Raivis Roberts Rihards Gatis Guntis Uldis Valdis Ivars
Aigars Ainārs Normunds Māris Oskars Dainis Dzintars Edmunds Ēriks Gints Ģirts Imants Ingus Intars Kaspars Lauris Mareks Miks Mikus Modris Nauris
Niks Ojārs Reinis Renārs Ritvars Rolands Sandis Toms Uģis Viesturs Viktors Vilnis Vladimirs Aleksandrs Sergejs Andrejs Igors Dmitrijs Aleksejs
Jevgēnijs Nikolajs Oļegs Maksims Artjoms Daniels Emīls Gustavs Markuss Ralfs Henrijs Arnis Atis Agris Ainis Alvis Armands Arvis Didzis Elvis Ernests
Jēkabs Krišjānis Matīss Raimonds Salvis Valters Zigmārs Ziedonis Haralds Harijs Laimonis Leonīds Staņislavs Vitālijs Jurijs Mihails Pāvels Romāns
Ruslans Vadims Valērijs Deniss Edijs Tālis Voldemārs Andis Egils Eduards Elmārs Gunārs Indulis Jāzeps Linards Visvaldis Arturs Janis Martins
Anna Ilze Inese Līga Kristīne Ieva Laura Linda Zane Dace Inga Sandra Baiba Agnese Aija Anita Antra Daiga Diāna Evija Elīna Gunta Ināra Inta Iveta
Jolanta Jūlija Katrīna Laima Lāsma Liene Madara Maija Māra Marta Monta Rasma Rita Rūta Sanita Santa Signe Sintija Solvita Vita Zanda Zaiga Vija Velta
Valentīna Tatjana Svetlana Olga Natālija Jeļena Irina Ludmila Marina Oksana Viktorija Anastasija Alise Amanda Elza Emīlija Marija Paula Sofija Una
Undīne Aiga Aiva Alda Ilona Ineta Ingrīda Ingūna Lelde Lolita Lilita Mairita Nora Olita Sarmīte Silvija Skaidrīte Vineta Dzintra Ausma Ārija Biruta
Edīte Gita Guna Kitija Krista Kristiāna Laila Ligita Marika Mārīte Renāte Ruta Samanta Sabīne Vanda Žanna Egija Elita Ginta Karīna Kate Ksenija
Luīze Megija Nikola Patrīcija Simona Terēze Vera`.split(/\s+/);
const PALATAL = { n: "ņ", l: "ļ", d: "ž", s: "š", t: "š" };
function caseForms(name) {
  const forms = (stem, ends) => ends.map((e) => stem + e);
  if (name.endsWith("is")) {
    const st = name.slice(0, -2), pal = st.slice(0, -1) + (PALATAL[st.at(-1)] || st.at(-1));
    return [...forms(st, ["is", "i", "ī", "im"]), pal + "a", st + "a"];
  }
  if (name.endsWith("us")) return forms(name.slice(0, -2), ["us", "u", "um", "ū"]);
  if (/[sš]$/.test(name)) return [name, ...forms(name.slice(0, -1), ["a", "am", "u", "ā"])];
  if (name.endsWith("a")) return forms(name.slice(0, -1), ["a", "as", "ai", "u", "ā"]);
  if (name.endsWith("e")) return forms(name.slice(0, -1), ["e", "es", "ei", "i", "ē"]);
  return [name];
}
const FIRSTNAME_RE = new RegExp(`(?<![\\p{L}])(?:${[...new Set(FIRST_NAMES.flatMap(caseForms))].sort((a, b) => b.length - a.length).join("|")})[ \\t]+\\p{Lu}\\p{Ll}+(?:-\\p{Lu}\\p{Ll}+)?(?![\\p{L}])`, "gu");
function nameRules(text) {
  const out = [], label = personLabel();
  for (const m of text.matchAll(CUE_RE)) {             // "Pārstāvis: Juris Pūce", "valdes loceklis J. Pūce"
    NAME_AT.lastIndex = m.index + m[0].length;
    const n = NAME_AT.exec(text);
    if (n && !NAME_STOP.has(n[0].split(/[\s-]/)[0])) out.push({ s: n.index, e: n.index + n[0].length, label, score: 0.85, src: "rule" });
  }
  for (const m of text.matchAll(FIRSTNAME_RE))          // known first name + capitalised surname
    out.push({ s: m.index, e: m.index + m[0].length, label, score: 0.8, src: "rule" });
  return out;
}
// a full name found once is then searched for everywhere, in all case forms and as "J. Surname"
function stemPat(w) {
  let stem = w.replace(ENDINGS, "");
  if (stem.length < 3) stem = w;
  const last = stem.at(-1), alt = PALATAL[last] ? `[${last}${PALATAL[last]}]` : escRe(last);
  return escRe(stem.slice(0, -1)) + alt + "\\p{Ll}{0,4}";
}
function refreshKnown() {
  const seen = new Set(), res = [];
  for (const f of S.files)
    (f.raw || []).forEach((spans, i) => {
      for (const r of spans) {
        if (!isPersonLabel(r.label) || (r.src === "model" && r.score < S.threshold)) continue;
        const t = f.units[i].text.slice(r.s, r.e).trim();
        if (S.disabled.has(keyOf(r.label, t))) continue;
        const words = t.split(/\s+/).map((w) => w.replace(/[^\p{L}-]/gu, "")).filter(Boolean);
        if (words.length < 2 || words.length > 4 || !words.every((w) => w.length >= 3 && /^\p{Lu}\p{Ll}/u.test(w))) continue;
        const k = words.join(" ").toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        const parts = words.map(stemPat);
        res.push(new RegExp(`(?<![\\p{L}])(?:${parts.join("\\s+")}|${escRe(words[0][0])}\\.\\s?${parts.at(-1)})(?![\\p{L}])`, "gu"));
      }
    });
  S.knownRes = res;
}

const detectCache = new Map();
async function detect(text, regexOnly) {
  if (!text || !text.trim()) return [];
  const key = (regexOnly ? "r|" : "m|") + text;
  if (detectCache.has(key)) return detectCache.get(key);
  const spans = [];
  for (const p of PATTERNS)
    for (const m of text.matchAll(p.re))
      spans.push({ s: m.index, e: m.index + m[0].length, label: p.label, score: p.score, src: "regex" });
  spans.push(...nameRules(text));
  if (!regexOnly && M.session) {
    let pos = 0;
    for (const part of text.split(/(\n\s*\n)/)) { // paragraph by paragraph
      if (part.trim()) for (const sp of await modelSpans(part)) spans.push({ ...sp, s: sp.s + pos, e: sp.e + pos });
      pos += part.length;
    }
  }
  detectCache.set(key, spans);
  return spans;
}

// ---------------------------------------------------------------- state + span resolution
const S = { files: [], cur: -1, disabled: new Set(), terms: [], threshold: 0.5, busy: false,
  scope: "personal", asked: false, types: new Map(), numbered: true, ids: new Map(), counters: new Map() };

// entity types treated as organisation data (matched on the type name)
const ORG_RE = /ORG|COMPAN|BUSINESS|INSTITUTION|EMPLOYER|LV_REG|VAT_/;
const isOrg = (label) => ORG_RE.test(label);
const typeOn = (label) => (S.types.has(label) ? S.types.get(label) : S.scope === "all" || !isOrg(label));

// the same item gets the same numbered placeholder everywhere (PERSON_1, PERSON_2 ...)
const ENDINGS = /(?:ajam|ajai|iem|ām|ās|ēm|ēs|am|as|ai|es|ei|em|is|im|us|um|os|s|š|a|ā|e|ē|i|ī|u|ū|o)$/u;
function normEntity(label, text) {
  if (/PHONE|IBAN|KODS|LV_REG|VAT_|EMAIL|IP_/.test(label)) return text.replace(/[\s-]/g, "").toLowerCase();
  if (isOrg(label)) text = text.replace(new RegExp(`(?:^|\\s)(?:${LEGAL})(?=\\s|$)`, "giu"), " "); // "SIA Analytica" = "Analytica"
  return text.toLowerCase().split(/\s+/).map((w) => {
    const bare = w.replace(/[^\p{L}\p{N}]/gu, ""), stem = bare.replace(ENDINGS, ""); // ignore Latvian case endings
    return stem.length >= 3 ? stem : bare;
  }).filter(Boolean).join(" ");
}
function tagFor(sp) {
  if (!S.numbered) return sp.label;
  const k = sp.label + "|" + normEntity(sp.label, sp.text);
  if (!S.ids.has(k)) {
    const n = (S.counters.get(sp.label) || 0) + 1;
    S.counters.set(sp.label, n); S.ids.set(k, n);
  }
  return sp.label + "_" + S.ids.get(k);
}
const keyOf = (label, text) => label + "|" + text.trim().toLowerCase();

function candidates(text, raw) {
  // model + regex spans above the threshold, plus user terms; overlaps merged
  const all = raw.filter((r) => (r.src !== "model" || r.score >= S.threshold) && typeOn(r.label)).map((r) => ({ ...r }));
  if (typeOn(personLabel()))
    for (const re of S.knownRes || [])
      for (const m of text.matchAll(re)) all.push({ s: m.index, e: m.index + m[0].length, label: personLabel(), score: 1, src: "known" });
  for (const term of S.terms) {
    const re = new RegExp(escRe(term), "giu");
    for (const m of text.matchAll(re)) {
      let s = m.index, e = m.index + m[0].length;
      while (s > 0 && isWordChar(text[s - 1])) s--;
      while (e < text.length && isWordChar(text[e])) e++;
      if (typeOn("CUSTOM")) all.push({ s, e, label: "CUSTOM", score: 1, src: "term" });
    }
  }
  all.sort((a, b) => a.s - b.s || b.e - a.e);
  const merged = [];
  for (const r of all) {
    const last = merged[merged.length - 1];
    if (last && r.s < last.e) { last.e = Math.max(last.e, r.e); last.score = Math.max(last.score, r.score); }
    else merged.push(r);
  }
  for (const r of merged) { r.text = text.slice(r.s, r.e); r.key = keyOf(r.label, r.text); }
  return merged;
}
const redactText = (text, spans) => {
  for (const sp of [...spans].reverse()) text = text.slice(0, sp.s) + `<${sp.tag || sp.label}>` + text.slice(sp.e);
  return text;
};

// ---------------------------------------------------------------- format: plain text
const textFmt = {
  async collect(f) {
    const bytes = new Uint8Array(f.buf);
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder("windows-1257").decode(bytes); }
    return text.replace(/^﻿/, "").split(/(\n\s*\n)/).map((t) => ({ text: t }));
  },
  async build(f, spans) {
    return new Blob([f.units.map((u, i) => redactText(u.text, spans[i])).join("")], { type: "text/plain;charset=utf-8" });
  },
  async previewIn(f, box, spans) {
    const pre = el("pre", { className: "txt" });
    f.units.forEach((u, i) => {
      let pos = 0;
      for (const sp of spans[i]) {
        pre.append(u.text.slice(pos, sp.s), el("mark", { className: "pii", title: sp.label }, u.text.slice(sp.s, sp.e)));
        pos = sp.e;
      }
      pre.append(u.text.slice(pos));
    });
    box.replaceChildren(pre);
  },
  async previewOut(f, box) {
    const pre = el("pre", { className: "txt" }, await f.out.text());
    box.replaceChildren(pre);
    markTags(box);
  },
};

// ---------------------------------------------------------------- XML helpers (docx / xlsx)
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const X = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const parseXml = (s) => {
  const d = new DOMParser().parseFromString(s, "application/xml");
  return d.getElementsByTagName("parsererror").length ? null : d;
};
const serializeXml = (d) => {
  const s = new XMLSerializer().serializeToString(d);
  return s.startsWith("<?xml") ? s : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' + s;
};
function redactNodes(nodes, spans, offs) {
  // replace PII across several text nodes while keeping the formatting of each run
  if (!offs) {
    offs = [];
    let pos = 0;
    for (const n of nodes) { offs.push([pos, pos + n.textContent.length]); pos += n.textContent.length; }
  }
  for (const sp of [...spans].reverse())
    for (let i = nodes.length - 1; i >= 0; i--) {
      const [ns, ne] = offs[i];
      if (ne <= sp.s || ns >= sp.e) continue;
      const t = nodes[i].textContent, ls = Math.max(sp.s, ns) - ns, le = Math.min(sp.e, ne) - ns;
      nodes[i].textContent = t.slice(0, ls) + (ns <= sp.s ? `<${sp.tag || sp.label}>` : "") + t.slice(le);
      nodes[i].setAttribute("xml:space", "preserve");
    }
}
const blankTags = (xml, tags) =>
  tags.reduce((s, t) => s.replace(new RegExp(`(<${t}(?:\\s[^>]*)?>)[\\s\\S]*?(</${t}>)`, "g"), "$1$2"), xml);
async function cleanProps(zip) {
  const core = zip.file("docProps/core.xml"), app = zip.file("docProps/app.xml");
  if (core) zip.file("docProps/core.xml", blankTags(await core.async("string"),
    ["dc:creator", "cp:lastModifiedBy", "dc:title", "dc:subject", "dc:description", "cp:keywords", "cp:category"]));
  if (app) zip.file("docProps/app.xml", blankTags(await app.async("string"), ["Company", "Manager"]));
}

// ---------------------------------------------------------------- format: docx
async function docxWalk(buf, spans) {
  const zip = await JSZip.loadAsync(buf), units = [];
  const names = Object.keys(zip.files).filter((n) => /^word\/[^/]+\.xml$/.test(n)).sort();
  for (const name of names) {
    const dom = parseXml(await zip.file(name).async("string"));
    if (!dom) continue;
    let changed = false;
    for (const p of dom.getElementsByTagNameNS(W, "p")) {
      const nodes = [], offs = [];
      let text = "";
      for (const n of p.getElementsByTagNameNS(W, "*")) {
        if (n.closest("p") !== p) continue;
        // line breaks and tabs separate words even though they hold no text
        if (n.localName === "br" || n.localName === "cr") { if (text) text += "\n"; }
        else if (n.localName === "tab" && n.parentNode.localName === "r") { if (text) text += "\t"; }
        else if ((n.localName === "t" || n.localName === "delText") && n.textContent) {
          nodes.push(n); offs.push([text.length, text.length + n.textContent.length]); text += n.textContent;
        }
      }
      if (!nodes.length) continue;
      const idx = units.push({ text }) - 1;
      if (spans && spans[idx].length) { redactNodes(nodes, spans[idx], offs); changed = true; }
    }
    if (spans) {
      for (const tag of ["comment", "ins", "del", "moveFrom", "moveTo"])
        for (const n of dom.getElementsByTagNameNS(W, tag))
          for (const a of ["author", "initials"])
            if (n.hasAttributeNS(W, a)) { n.setAttributeNS(W, "w:" + a, ""); changed = true; }
      if (changed) zip.file(name, serializeXml(dom));
    }
  }
  if (!spans) return units;
  await cleanProps(zip);
  return zip.generateAsync({ type: "blob", compression: "DEFLATE",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
}
const docxFmt = {
  collect: (f) => docxWalk(f.buf),
  build: (f, spans) => docxWalk(f.buf, spans),
  async previewIn(f, box, spans) {
    if (box.dataset.file !== f.id) {
      box.replaceChildren();
      await renderDocx(new Blob([f.buf]), box, null, { inWrapper: false, ignoreLastRenderedPageBreak: true });
      box.dataset.file = f.id;
    }
    markNeedles(box, spans.flat().map((s) => s.text));
  },
  async previewOut(f, box) {
    box.replaceChildren();
    await renderDocx(f.out, box, null, { inWrapper: false, ignoreLastRenderedPageBreak: true });
    markTags(box);
  },
};

// ---------------------------------------------------------------- format: xlsx
const numFile = (n) => parseInt(n.match(/(\d+)\.xml$/)?.[1] || "0", 10);
async function xlsxWalk(buf, spans) {
  const zip = await JSZip.loadAsync(buf), units = [];
  const take = (nodes, regexOnly = false) => {
    if (!nodes.length) return;
    const idx = units.push({ text: nodes.map((n) => n.textContent).join(""), regexOnly }) - 1;
    if (spans && spans[idx].length) { redactNodes(nodes, spans[idx]); return true; }
  };
  const tNodes = (root) => [...root.getElementsByTagNameNS(X, "t")].filter((n) => n.textContent && !n.closest("rPh"));
  const edit = async (name, fn) => {
    const dom = parseXml(await zip.file(name).async("string"));
    if (dom && fn(dom) && spans) zip.file(name, serializeXml(dom));
  };
  const all = Object.keys(zip.files);
  if (zip.file("xl/sharedStrings.xml"))
    await edit("xl/sharedStrings.xml", (dom) => {
      let ch = false;
      for (const si of dom.getElementsByTagNameNS(X, "si")) ch = take(tNodes(si)) || ch;
      return ch;
    });
  for (const name of all.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => numFile(a) - numFile(b)))
    await edit(name, (dom) => {
      let ch = false;
      for (const c of [...dom.getElementsByTagNameNS(X, "c")]) {
        const t = c.getAttribute("t");
        if (t === "inlineStr") { ch = take(tNodes(c)) || ch; continue; }
        const v = c.getElementsByTagNameNS(X, "v")[0];
        // numbers: regex identifiers only (phone, personal code) - never the model
        if (t && t !== "n" || !v || c.getElementsByTagNameNS(X, "f").length || !/^\d{8,11}$/.test(v.textContent)) continue;
        const idx = units.push({ text: v.textContent, regexOnly: true }) - 1;
        if (spans && spans[idx].length) {
          const is = dom.createElementNS(X, "is"), tn = dom.createElementNS(X, "t");
          tn.textContent = redactText(v.textContent, spans[idx]);
          is.append(tn); v.replaceWith(is); c.setAttribute("t", "inlineStr"); ch = true;
        }
      }
      return ch;
    });
  for (const name of all.filter((n) => /^xl\/comments[^/]*\.xml$|^xl\/comments\/[^/]+\.xml$/.test(n)).sort())
    await edit(name, (dom) => {
      let ch = false;
      for (const c of dom.getElementsByTagNameNS(X, "comment")) ch = take(tNodes(c)) || ch;
      if (spans) for (const a of dom.getElementsByTagNameNS(X, "author")) { a.textContent = ""; ch = true; }
      return ch;
    });
  for (const name of all.filter((n) => /^xl\/threadedComments\/.+\.xml$/.test(n)).sort())
    await edit(name, (dom) => {
      let ch = false;
      for (const t of dom.getElementsByTagNameNS("*", "text")) ch = take(t.textContent ? [t] : []) || ch;
      return ch;
    });
  if (!spans) return units;
  for (const name of all.filter((n) => /^xl\/persons\/.+\.xml$/.test(n)))
    zip.file(name, (await zip.file(name).async("string")).replace(/\b(displayName|userId)="[^"]*"/g, '$1=""'));
  await cleanProps(zip);
  return zip.generateAsync({ type: "blob", compression: "DEFLATE",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}
async function xlsxTable(buf, box) {
  const zip = await JSZip.loadAsync(buf), MAXR = 300, MAXC = 40;
  const shared = [];
  if (zip.file("xl/sharedStrings.xml")) {
    const d = parseXml(await zip.file("xl/sharedStrings.xml").async("string"));
    for (const si of d.getElementsByTagNameNS(X, "si"))
      shared.push([...si.getElementsByTagNameNS(X, "t")].filter((n) => !n.closest("rPh")).map((n) => n.textContent).join(""));
  }
  let names = [];
  if (zip.file("xl/workbook.xml"))
    names = [...parseXml(await zip.file("xl/workbook.xml").async("string")).getElementsByTagNameNS(X, "sheet")].map((s) => s.getAttribute("name"));
  const sheets = Object.keys(zip.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => numFile(a) - numFile(b));
  box.replaceChildren();
  for (const [si, name] of sheets.entries()) {
    const d = parseXml(await zip.file(name).async("string"));
    if (!d) continue;
    box.append(el("h4", {}, names.length === sheets.length ? names[si] : `Sheet ${si + 1}`));
    const table = el("table", { className: "grid" });
    const rows = [...d.getElementsByTagNameNS(X, "row")];
    for (const row of rows.slice(0, MAXR)) {
      const tr = el("tr", {}, el("th", {}, row.getAttribute("r") || ""));
      let col = 0;
      for (const c of row.getElementsByTagNameNS(X, "c")) {
        const ref = (c.getAttribute("r") || "").replace(/\d+/g, "");
        let ci = col;
        if (ref) ci = [...ref].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        if (ci >= MAXC) break;
        while (col < ci) { tr.append(el("td")); col++; }
        const t = c.getAttribute("t"), v = c.getElementsByTagNameNS(X, "v")[0]?.textContent ?? "";
        const text = t === "s" ? shared[+v] ?? "" : t === "inlineStr" ? [...c.getElementsByTagNameNS(X, "t")].map((n) => n.textContent).join("") : v;
        tr.append(el("td", {}, text)); col++;
      }
      table.append(tr);
    }
    box.append(table);
    if (rows.length > MAXR) box.append(el("p", { className: "note" }, `Preview shows the first ${MAXR} of ${rows.length} rows; the whole sheet is processed.`));
  }
}
const xlsxFmt = {
  collect: (f) => xlsxWalk(f.buf),
  build: (f, spans) => xlsxWalk(f.buf, spans),
  async previewIn(f, box, spans) {
    if (box.dataset.file !== f.id) { await xlsxTable(f.buf, box); box.dataset.file = f.id; }
    markNeedles(box, spans.flat().map((s) => s.text));
  },
  async previewOut(f, box) { await xlsxTable(await f.out.arrayBuffer(), box); markTags(box); },
};

// ---------------------------------------------------------------- format: pdf (MuPDF WebAssembly)
let mupdf = null;
async function mu() {
  if (!mupdf) {
    globalThis.$libmupdf_wasm_Module = { wasmBinary: await asset("wasm-mupdf") };
    mupdf = await import("mupdf");
  }
  return mupdf;
}
const PDF_PREVIEW_PAGES = 25, PDF_SCALE = 1.4;
const needlesOf = (spans) => [...new Set(spans.flatMap((s) => s.text.split("\n").map((p) => p.trim()).filter((p) => p.length >= 2)))];
async function pdfPages(bytes, box, hits) {
  const m = await mu(), doc = m.Document.openDocument(bytes, "application/pdf"), n = doc.countPages();
  box.replaceChildren();
  for (let i = 0; i < Math.min(n, PDF_PREVIEW_PAGES); i++) {
    const page = doc.loadPage(i), [x0, y0, x1, y1] = page.getBounds();
    const pix = page.toPixmap(m.Matrix.scale(PDF_SCALE, PDF_SCALE), m.ColorSpace.DeviceRGB, false, true);
    const wrap = el("div", { className: "pdfpage" }, el("img", { src: URL.createObjectURL(new Blob([pix.asPNG()], { type: "image/png" })) }));
    wrap.dataset.page = i; wrap.dataset.w = x1 - x0; wrap.dataset.h = y1 - y0;
    box.append(wrap);
    pix.destroy(); page.destroy();
  }
  if (n > PDF_PREVIEW_PAGES) box.append(el("p", { className: "note" }, `Preview shows the first ${PDF_PREVIEW_PAGES} of ${n} pages; all pages are processed.`));
  doc.destroy();
}
const pdfFmt = {
  async collect(f) {
    const m = await mu(), doc = m.Document.openDocument(f.buf, "application/pdf"), units = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i), text = page.toStructuredText("preserve-whitespace").asText();
      if (!text.trim()) f.warnings.push(`Page ${i + 1} has no text layer (scan?) and was NOT checked. Run OCR on it first.`);
      units.push({ text });
      page.destroy();
    }
    doc.destroy();
    return units;
  },
  async build(f, spans) {
    const m = await mu(), doc = m.Document.openDocument(f.buf.slice(0), "application/pdf").asPDF();
    f.quads = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i), quads = [];
      for (const needle of needlesOf(spans[i]))
        for (const hit of page.search(needle)) for (const q of hit) quads.push(q);
      for (const q of quads) page.createAnnotation("Redact").setQuadPoints([q]);
      if (quads.length) page.applyRedactions(true);   // removes the text under the black boxes
      f.quads.push(quads);
      page.destroy();
    }
    for (const k of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"]) doc.setMetaData("info:" + k, "");
    try { doc.getTrailer().get("Root").delete("Metadata"); } catch {}
    const out = new Blob([doc.saveToBuffer("garbage=4,compress=yes").asUint8Array().slice()], { type: "application/pdf" });
    doc.destroy();
    return out;
  },
  async previewIn(f, box) {
    if (box.dataset.file !== f.id) { await pdfPages(f.buf.slice(0), box, null); box.dataset.file = f.id; }
    for (const wrap of box.querySelectorAll(".pdfpage")) {
      wrap.querySelectorAll(".hl").forEach((n) => n.remove());
      const w = +wrap.dataset.w, h = +wrap.dataset.h;
      for (const q of f.quads?.[+wrap.dataset.page] || []) {
        const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
        const d = el("div", { className: "hl" });
        d.style.cssText = `left:${(Math.min(...xs) / w) * 100}%;top:${(Math.min(...ys) / h) * 100}%;width:${((Math.max(...xs) - Math.min(...xs)) / w) * 100}%;height:${((Math.max(...ys) - Math.min(...ys)) / h) * 100}%`;
        wrap.append(d);
      }
    }
  },
  async previewOut(f, box) { await pdfPages(await f.out.arrayBuffer(), box, null); },
};

const FORMATS = { txt: textFmt, md: textFmt, csv: textFmt, docx: docxFmt, xlsx: xlsxFmt, pdf: pdfFmt };
const LEGACY = { doc: ".docx", rtf: ".docx", odt: ".docx", xls: ".xlsx", ods: ".xlsx", xlsm: ".xlsx" };

// ---------------------------------------------------------------- preview highlighting
function unmark(box) {
  for (const m of box.querySelectorAll("mark.pii, mark.tag")) m.replaceWith(...m.childNodes);
  box.normalize();
}
function markRegex(box, re, cls) {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT), nodes = [];
  while (walker.nextNode()) if (!walker.currentNode.parentElement.closest("style,script,mark")) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue, parts = [];
    let pos = 0;
    for (const m of text.matchAll(re)) {
      if (!m[0]) continue;
      parts.push(text.slice(pos, m.index), el("mark", { className: cls }, m[0]));
      pos = m.index + m[0].length;
    }
    if (parts.length) node.replaceWith(...parts, text.slice(pos));
  }
}
function markNeedles(box, needles) {
  unmark(box);
  const uniq = [...new Set(needles.map((n) => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!uniq.length) return;
  markRegex(box, new RegExp(uniq.map(escRe).join("|"), "gu"), "pii");
  // text split across differently formatted runs: fall back to marking its words
  const words = [...new Set(uniq.flatMap((n) => (/\s/.test(n) ? n.split(/\s+/) : [])).filter((w) => w.length >= 3 && /\p{L}/u.test(w)))];
  if (words.length) markRegex(box, new RegExp(words.sort((a, b) => b.length - a.length).map(escRe).join("|"), "gu"), "pii");
}
const markTags = (box) => markRegex(box, /<[A-Z][A-Z0-9_]*>/g, "tag");

// ---------------------------------------------------------------- pipeline
const status = (msg) => ($("status").textContent = msg);

async function scan(f) {
  f.status = "scanning"; f.warnings = []; renderFiles();
  f.units = await f.fmt.collect(f);
  f.raw = [];
  const total = f.units.length;
  let last = 0;
  for (let i = 0; i < total; i++) {
    f.raw.push(await detect(f.units[i].text, f.units[i].regexOnly));
    if (performance.now() - last > 150) {
      status(`Scanning ${f.name}: ${i + 1} / ${total} text blocks`);
      await new Promise((r) => setTimeout(r));
      last = performance.now();
    }
  }
  f.model = !!M.session;
  await rebuild(f);
}
async function rebuild(f) {
  refreshKnown();
  f.cands = f.units.map((u, i) => candidates(u.text, f.raw[i]));
  f.spans = f.cands.map((c) => c.filter((s) => !S.disabled.has(s.key)));
  for (const sp of f.spans.flat()) sp.tag = tagFor(sp);
  f.out = await f.fmt.build(f, f.spans);
  f.count = f.spans.reduce((a, s) => a + s.length, 0);
  f.status = "done";
}
async function guarded(fn) {
  if (S.busy) return;
  S.busy = true; document.body.classList.add("busy");
  try { await fn(); } catch (e) { console.error(e); status("Error: " + e.message); }
  S.busy = false; document.body.classList.remove("busy");
  renderFiles();
}
function askScope() {
  return new Promise((resolve) => {
    const dlg = $("ask");
    dlg.onclose = () => resolve(dlg.returnValue === "all" ? "all" : "personal");
    dlg.showModal();
  });
}
function renderTypes() {
  const counts = new Map();
  for (const f of S.files) for (const r of (f.raw || []).flat())
    if (r.src !== "model" || r.score >= S.threshold) counts.set(r.label, (counts.get(r.label) || 0) + 1);
  if (S.terms.length) counts.set("CUSTOM", counts.get("CUSTOM") || 0);
  $("types").replaceChildren(...[...counts.keys()].sort().map((label) => {
    const cb = el("input", { type: "checkbox", checked: typeOn(label) });
    cb.onchange = () => { S.types.set(label, cb.checked); settingsChanged(); };
    return el("label", { className: "type" + (isOrg(label) ? " org" : "") }, cb, ` ${label} `, el("span", { className: "note" }, isOrg(label) ? `org · ${counts.get(label)}` : String(counts.get(label))));
  }));
  if (!counts.size) $("types").append(el("span", { className: "note" }, "Types appear here after the first scan."));
}
async function addFiles(list) {
  if (!list.length || S.busy) return;
  if (!S.asked) {
    S.scope = await askScope(); S.asked = true;
    document.querySelector(`input[name=scope][value=${S.scope}]`).checked = true;
  }
  await guarded(async () => {
    for (const file of list) {
      const ext = file.name.split(".").pop().toLowerCase();
      if (LEGACY[ext]) { alert(`${file.name}: old or unsupported format. Open it and save as ${LEGACY[ext]} first.`); continue; }
      if (!FORMATS[ext]) { alert(`${file.name}: unsupported file type.`); continue; }
      const f = { id: crypto.randomUUID(), name: file.name, ext, fmt: FORMATS[ext], buf: await file.arrayBuffer(), status: "queued", warnings: [] };
      S.files.push(f);
      try { await scan(f); } catch (e) { console.error(e); f.status = "error"; f.error = e.message; }
      if (S.cur < 0 || S.files.length === 1) S.cur = S.files.indexOf(f);
      renderFiles();
      if (S.files[S.cur] === f) await show();
    }
    for (const g of S.files) if (g.units) await rebuild(g);
    await show();
    status(M.session ? "Done." : "Done - regex rules only. Load the model to also find names, addresses and other free-text data.");
  });
}
async function rescanAll() {
  await guarded(async () => {
    for (const f of S.files) { try { await scan(f); } catch (e) { f.status = "error"; f.error = e.message; } }
    for (const g of S.files) if (g.units) await rebuild(g);
    status("Done.");
    await show();
  });
}
let timer;
function settingsChanged() {
  clearTimeout(timer);
  timer = setTimeout(() => guarded(async () => {
    for (const f of S.files) if (f.units) await rebuild(f);
    await show();
  }), 250);
}

// ---------------------------------------------------------------- UI
function renderFiles() {
  $("files").replaceChildren(...S.files.map((f, i) => {
    const li = el("li", { className: i === S.cur ? "sel" : "" },
      el("span", { className: "fname", title: f.name }, f.name),
      el("span", { className: "badge " + f.status }, f.status === "done" ? String(f.count) : f.status));
    const del = el("button", { className: "trash", title: "Remove from this session", ariaLabel: `Remove ${f.name}` });
    del.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/></svg>';
    del.onclick = (e) => { e.stopPropagation(); removeFile(f); };
    li.append(del);
    li.onclick = () => { S.cur = i; renderFiles(); guarded(show); };
    return li;
  }));
  renderTypes();
  $("dl-all").disabled = !S.files.some((f) => f.out);
  $("dl-csv").disabled = !S.files.some((f) => f.cands);
}
function removeFile(f) {
  if (S.busy) return;
  const i = S.files.indexOf(f);
  if (i < 0) return;
  const wasCurrent = i === S.cur;
  S.files.splice(i, 1);
  if (i < S.cur || S.cur >= S.files.length) S.cur--;
  if (S.cur < 0 && S.files.length) S.cur = 0;
  if (wasCurrent || !S.files.length) {
    for (const id of ["pv-in", "pv-out"]) { $(id).replaceChildren(); delete $(id).dataset.file; }
  }
  renderFiles();
  status(`Removed ${f.name} from this session.`);
  guarded(show);
}
async function show() {
  const f = S.files[S.cur];
  $("empty").hidden = !!f; $("work").hidden = !f;
  if (!f) return;
  $("cur-name").textContent = f.name;
  const warns = f.error ? [f.error] : [...f.warnings];
  if (f.status === "done" && !f.model) warns.unshift("Model not loaded: only regex and name rules ran. Click “Load model folder” (needed each time the page is opened).");
  $("warn").replaceChildren(...warns.map((w) => el("div", {}, "⚠ " + w)));
  if (f.status !== "done") return;
  $("mode").textContent = f.model ? "model + regex rules" : "regex rules only (model not loaded)";
  renderFindings(f);
  await f.fmt.previewOut(f, $("pv-out"));
  await f.fmt.previewIn(f, $("pv-in"), f.spans);
}
function renderFindings(f) {
  const groups = new Map();
  for (const c of f.cands.flat()) {
    const g = groups.get(c.key) || { ...c, n: 0 };
    g.n++; g.score = Math.max(g.score, c.score);
    groups.set(c.key, g);
  }
  const rows = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label) || a.text.localeCompare(b.text));
  $("f-count").textContent = `${f.count} replaced, ${rows.filter((g) => S.disabled.has(g.key)).length} kept by you`;
  $("findings").replaceChildren(...rows.map((g) => {
    const cb = el("input", { type: "checkbox", checked: !S.disabled.has(g.key), title: "Untick to keep this text in all files" });
    cb.onchange = () => { cb.checked ? S.disabled.delete(g.key) : S.disabled.add(g.key); settingsChanged(); };
    return el("tr", { className: cb.checked ? "" : "off" }, el("td", {}, cb), el("td", {}, el("span", { className: "lab" }, g.label)),
      el("td", { className: "ftext" }, g.text), el("td", { className: "rep" }, cb.checked ? `<${g.tag || g.label}>` : "kept"), el("td", {}, String(g.n)), el("td", {}, g.src === "model" ? g.score.toFixed(2) : g.src));
  }));
  if (!rows.length) $("findings").append(el("tr", {}, el("td", { colSpan: 6, className: "note" }, "Nothing found in this file.")));
}
function renderTerms() {
  $("terms").replaceChildren(...S.terms.map((t) => {
    const x = el("button", { className: "chip", title: "Remove" }, t + " ✕");
    x.onclick = () => { S.terms = S.terms.filter((v) => v !== t); renderTerms(); settingsChanged(); };
    return x;
  }));
}
function download(blob, name) {
  const a = el("a", { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const outName = (f) => f.name.replace(/\.[^.]+$/, "") + "_anon." + f.ext;

async function onModel(files) {
  if (!files.length) return;
  await guarded(async () => {
    status("Loading model ...");
    $("model-state").textContent = "loading ...";
    try {
      await loadModel(files);
      detectCache.clear();
      $("model-state").textContent = "loaded: " + M.name;
      $("model-state").className = "ok";
      status("Model loaded.");
    } catch (e) {
      $("model-state").textContent = "not loaded";
      throw e;
    }
  });
  if (M.session && S.files.length) await rescanAll();
}

function init() {
  $("model-dir").onchange = (e) => onModel(e.target.files);
  $("model-files").onchange = (e) => onModel(e.target.files);
  $("pick").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
  const drop = $("drop");
  ["dragover", "dragenter"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => addFiles([...e.dataTransfer.files]));
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => e.preventDefault());
  $("thr").oninput = (e) => { S.threshold = +e.target.value; $("thr-v").textContent = S.threshold.toFixed(2); settingsChanged(); };
  for (const r of document.querySelectorAll("input[name=scope]"))
    r.onchange = () => { S.scope = r.value; S.asked = true; for (const l of [...S.types.keys()]) if (isOrg(l)) S.types.delete(l); settingsChanged(); };
  $("numbered").onchange = (e) => { S.numbered = e.target.checked; settingsChanged(); };
  $("term-form").onsubmit = (e) => {
    e.preventDefault();
    const v = $("term").value.trim();
    if (v.length >= 2 && !S.terms.includes(v)) { S.terms.push(v); renderTerms(); settingsChanged(); }
    $("term").value = "";
  };
  $("dl-one").onclick = () => { const f = S.files[S.cur]; if (f?.out) download(f.out, outName(f)); };
  $("dl-all").onclick = async () => {
    const zip = new JSZip();
    for (const f of S.files) if (f.out) zip.file(outName(f), f.out);
    download(await zip.generateAsync({ type: "blob" }), "anonymized.zip");
  };
  $("dl-csv").onclick = () => {
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
    const lines = ["file,entity,source,score,replaced,replacement,text"];
    for (const f of S.files) for (const c of (f.cands || []).flat())
      lines.push([f.name, c.label, c.src, c.score.toFixed(2), S.disabled.has(c.key) ? "no" : "yes", S.disabled.has(c.key) || f.ext === "pdf" ? "" : `<${c.tag || c.label}>`, c.text].map(q).join(","));
    download(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv" }), "findings.csv");
  };
  renderFiles();
  status("Ready. Nothing you open here leaves this computer.");
}
init();
