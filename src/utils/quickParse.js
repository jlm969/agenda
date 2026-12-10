// Interpreta una línea escrita o dictada, por ejemplo:
//   "Jimena Gonzales jueves 15:30 toxina"
// y devuelve el paciente, la fecha, la hora y el tratamiento que reconoció.
// No usa inteligencia artificial: son reglas simples, y el resultado siempre se revisa antes de guardar.

const pad = (n) => String(n).padStart(2, "0");
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
};
const startOfDay = (d) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

// Minúsculas, sin acentos y sin espacios de más
export const normalizeText = (s) =>
  String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();

// Distancia de edición (para tolerar "Gonzales" / "González")
const lev = (a, b) => {
  if (a === b) return 0;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
};

const WEEKDAYS = {
  domingo: 0, dom: 0, lunes: 1, lun: 1, martes: 2, mar: 2, miercoles: 3, mie: 3,
  jueves: 4, jue: 4, viernes: 5, vie: 5, sabado: 6, sab: 6,
};
const MONTHS = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8,
  septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};
const STOPWORDS = new Set([
  "el", "la", "los", "las", "un", "una", "a", "al", "de", "del", "con", "para", "por", "favor", "turno", "turnos",
  "agendar", "agenda", "anotar", "paciente", "tratamiento", "sesion", "hs", "hrs", "hr", "h", "hora", "horas", "dia",
  "proximo", "proxima", "que", "viene", "este", "esta", "en", "y", "e", "o", "se", "quiere", "tiene",
]);

const SLOT_MINUTES = 30;

export function parseQuickText(text, { now = new Date(), patients = [], treatments = [] } = {}) {
  const orig = String(text || "");
  // Texto sin tildes y en minúsculas, con el mismo largo que el original (para ubicar cada palabra)
  let work = orig
    .split("")
    .map((c) => (c.normalize("NFD")[0] || " ").toLowerCase())
    .join("");

  const blank = (i, len) => {
    work = work.slice(0, i) + " ".repeat(len) + work.slice(i + len);
  };

  // Primera coincidencia que no sea parte de una fecha u otro número
  const firstMatch = (re, valid) => {
    const g = new RegExp(re.source, "g");
    let m;
    while ((m = g.exec(work))) {
      const before = work[m.index - 1] || " ";
      if (/[\d/:.\-]/.test(before)) continue;
      if (!valid || valid(m)) return m;
    }
    return null;
  };
  const consume = (m) => blank(m.index, m[0].length);

  // ---------- HORA ----------
  let hour = null;
  let minute = 0;
  let period = "";
  let hourHint = false;

  // "a las 3": indica que lo que sigue es una hora
  work = work.replace(/\ba\s+las?(?=\s*\d)/g, (m) => {
    hourHint = true;
    return " ".repeat(m.length);
  });

  const takeTrailing = (end) => {
    const tail = /^\s*(?:(?:hs|hrs|hr|horas|h)\b)?\s*(?:(am|pm)\b|de\s+la\s+(manana|tarde|noche)\b)?/.exec(work.slice(end));
    if (tail && tail[0].length > 0) {
      period = tail[1] || tail[2] || period;
      blank(end, tail[0].length);
    }
  };

  let m;
  if ((m = firstMatch(/(\d{1,2})\s*:\s*(\d{2})(?!\d)/, (x) => +x[1] <= 23 && +x[2] <= 59))) {
    hour = +m[1]; minute = +m[2]; consume(m); takeTrailing(m.index + m[0].length);
  } else if ((m = firstMatch(/(\d{1,2})h(\d{2})(?!\d)/, (x) => +x[1] <= 23 && +x[2] <= 59))) {
    hour = +m[1]; minute = +m[2]; consume(m); takeTrailing(m.index + m[0].length);
  } else if ((m = firstMatch(/(\d{1,2})\.(\d{2})(?![\d.])/, (x) => +x[1] <= 23 && +x[2] <= 59 && +x[2] % 5 === 0))) {
    hour = +m[1]; minute = +m[2]; consume(m); takeTrailing(m.index + m[0].length);
  } else if ((m = firstMatch(/(\d{1,2})\s+de\s+la\s+(manana|tarde|noche)\b/, (x) => +x[1] <= 12))) {
    hour = +m[1]; period = m[2]; consume(m);
  } else if ((m = firstMatch(/(\d{1,2})\s*(hs|hrs|hr|horas|h)\b/, (x) => +x[1] <= 23))) {
    hour = +m[1]; consume(m);
  } else if ((m = firstMatch(/(\d{1,2})\s*(am|pm)\b/, (x) => +x[1] >= 1 && +x[1] <= 12))) {
    hour = +m[1]; period = m[2]; consume(m);
  }

  // ---------- FECHA ----------
  let rel = null; // días desde hoy
  let explicit = null; // {d, mo, y}
  let weekday = null;
  let dayOfMonth = null;

  if ((m = firstMatch(/pasado\s+manana\b/))) { rel = 2; consume(m); }
  else if ((m = firstMatch(/\bmanana\b/))) { rel = 1; consume(m); }
  else if ((m = firstMatch(/\bhoy\b/))) { rel = 0; consume(m); }

  const monthNames = Object.keys(MONTHS).join("|");
  if ((m = firstMatch(new RegExp(`(?:(?:el|dia)\\s+)?(\\d{1,2})\\s+de\\s+(${monthNames})(?:\\s+de\\s+(\\d{4}))?\\b`)))) {
    explicit = { d: +m[1], mo: MONTHS[m[2]], y: m[3] ? +m[3] : null };
    consume(m);
  } else if ((m = firstMatch(/(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?(?!\d)/, (x) => +x[1] >= 1 && +x[1] <= 31 && +x[2] >= 1 && +x[2] <= 12))) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : null;
    explicit = { d: +m[1], mo: +m[2], y };
    consume(m);
  }

  const dayNames = Object.keys(WEEKDAYS).join("|");
  if ((m = firstMatch(new RegExp(`(?:(?:el|proximo|proxima)\\s+)?\\b(${dayNames})\\b(?:\\s+que\\s+viene)?`)))) {
    weekday = WEEKDAYS[m[1]];
    consume(m);
  }
  if (!explicit && (m = firstMatch(/\b(?:el|dia)\s+(\d{1,2})\b/, (x) => +x[1] >= 1 && +x[1] <= 31))) {
    dayOfMonth = +m[1];
    consume(m);
  }

  // Números sueltos que quedan: una hora (8 a 20, o cualquiera después de "a las") o un día del mes (21 a 31)
  if (hour === null && (m = firstMatch(/\b(\d{1,2})\b/, (x) => (hourHint ? +x[1] <= 23 : +x[1] >= 8 && +x[1] <= 20)))) {
    hour = +m[1];
    consume(m);
  }
  if (!explicit && dayOfMonth === null && (m = firstMatch(/\b(\d{1,2})\b/, (x) => +x[1] >= 21 && +x[1] <= 31))) {
    dayOfMonth = +m[1];
    consume(m);
  }

  // ---------- Hora final (formato 24 h, turnos de 30 minutos) ----------
  let time = "";
  let timeAdjusted = false;
  let h24 = null;
  if (hour !== null) {
    if (period === "pm" || period === "tarde" || period === "noche") h24 = hour < 12 ? hour + 12 : hour;
    else if (period === "am" || period === "manana") h24 = hour;
    else h24 = hour >= 1 && hour <= 7 ? hour + 12 : hour;
    let mi = minute;
    if (mi % SLOT_MINUTES !== 0) {
      timeAdjusted = true;
      const rounded = Math.round(mi / SLOT_MINUTES) * SLOT_MINUTES;
      if (rounded === 60) { h24 += 1; mi = 0; } else mi = rounded;
    }
    if (h24 >= 0 && h24 <= 23) time = `${pad(h24)}:${pad(mi)}`;
    else { h24 = null; timeAdjusted = false; }
    minute = mi;
  }

  // ---------- Fecha final ----------
  const today0 = startOfDay(now);
  let date = null;
  if (explicit) {
    let y = explicit.y;
    if (!y) {
      y = today0.getFullYear();
      const cand = new Date(y, explicit.mo - 1, explicit.d);
      if (cand.getTime() < addDays(today0, -60).getTime()) y += 1;
    }
    const cand = new Date(y, explicit.mo - 1, explicit.d);
    if (cand.getMonth() === explicit.mo - 1 && cand.getDate() === explicit.d) date = cand;
  } else if (dayOfMonth !== null) {
    for (let k = 0; k < 13 && !date; k++) {
      const cand = new Date(today0.getFullYear(), today0.getMonth() + k, dayOfMonth);
      if (cand.getDate() === dayOfMonth && cand.getTime() >= today0.getTime()) date = cand;
    }
  } else if (rel !== null) {
    date = addDays(today0, rel);
  } else if (weekday !== null) {
    for (let i = 0; i <= 7 && !date; i++) {
      const cand = addDays(today0, i);
      if (cand.getDay() !== weekday) continue;
      if (i === 0 && h24 !== null) {
        const t = new Date(cand);
        t.setHours(h24, minute, 0, 0);
        if (t.getTime() <= now.getTime()) continue; // hoy, pero esa hora ya pasó: la próxima semana
      }
      date = cand;
    }
  }

  // ---------- Palabras que quedan: tratamiento y paciente ----------
  const tokens = [];
  const re = /\S+/g;
  let t;
  while ((t = re.exec(work))) {
    const norm = t[0].replace(/[^a-z0-9]/g, "");
    const raw = orig.slice(t.index, t.index + t[0].length).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!norm || /^\d+$/.test(norm) || STOPWORDS.has(norm) || norm.length < 2) continue;
    tokens.push({ raw, norm, used: false });
  }

  // Tratamiento
  const tokenMatchesWord = (tok, word) => tok.length >= 3 && (word === tok || word.startsWith(tok) || (tok.length >= 5 && word.length >= 5 && lev(tok, word) <= 1));
  const scored = treatments
    .map((tr) => {
      const words = normalizeText(tr.name).split(" ").filter((w) => w.length >= 3);
      const hits = tokens.map((tok, i) => (words.some((w) => tokenMatchesWord(tok.norm, w)) ? i : -1)).filter((i) => i >= 0);
      const covered = words.length > 0 && words.every((w) => tokens.some((tok) => tokenMatchesWord(tok.norm, w)));
      return { tr, hits, score: hits.length + (covered ? 0.5 : 0) };
    })
    .filter((x) => x.hits.length > 0)
    .sort((a, b) => b.score - a.score || a.tr.name.localeCompare(b.tr.name, "es"));
  let treatment = null;
  let treatmentCandidates = [];
  if (scored.length > 0) {
    const top = scored.filter((x) => x.score === scored[0].score);
    top.forEach((x) => x.hits.forEach((i) => (tokens[i].used = true)));
    if (top.length === 1) treatment = top[0].tr;
    else treatmentCandidates = top.slice(0, 5).map((x) => x.tr);
  }

  // Paciente
  const rest = tokens.filter((tk) => !tk.used);
  const patientQuery = rest
    .map((tk) => (tk.raw === tk.raw.toLowerCase() ? tk.raw.charAt(0).toUpperCase() + tk.raw.slice(1) : tk.raw))
    .join(" ");
  let patient = null;
  let patientCandidates = [];
  if (rest.length > 0) {
    const q = rest.map((tk) => tk.norm);
    let matches = [];
    // Primero se busca que coincidan todas las palabras; si no hay ninguno y hay 3 o más palabras,
    // se tolera una de más (por ejemplo un tratamiento que no está en la lista, como "botox")
    const findMatches = (allowOneExtra) => {
    const found = [];
    patients.forEach((p) => {
      const pTokens = normalizeText(p.name).split(" ").filter(Boolean);
      const taken = new Set();
      let score = 0;
      for (const qt of q) {
        let best = -1;
        let bestScore = 0;
        pTokens.forEach((pt, j) => {
          if (taken.has(j)) return;
          let s = 0;
          if (pt === qt) s = 3;
          else if (qt.length >= 2 && pt.startsWith(qt)) s = 2;
          else if (qt.length >= 5 && pt.length >= 5 && lev(qt, pt) <= 1) s = 2;
          if (s > bestScore) { bestScore = s; best = j; }
        });
        if (best < 0) continue;
        taken.add(best);
        score += bestScore;
      }
      const enough = allowOneExtra ? taken.size >= 2 && taken.size === q.length - 1 : taken.size === q.length;
      if (enough) found.push({ p, score, extra: pTokens.length - taken.size });
    });
    return found;
    };
    matches = findMatches(false);
    if (matches.length === 0 && q.length >= 3) matches = findMatches(true);
    matches.sort((a, b) => b.score - a.score || a.extra - b.extra || a.p.name.localeCompare(b.p.name, "es"));
    if (matches.length === 1 || (matches.length > 1 && (matches[0].score > matches[1].score || (matches[0].score === matches[1].score && matches[0].extra < matches[1].extra)))) {
      patient = matches[0].p;
    }
    patientCandidates = matches.slice(0, 5).map((x) => x.p);
  }

  return {
    date: date ? dateKey(date) : "",
    time,
    timeAdjusted,
    treatment,
    treatmentCandidates,
    patient,
    patientCandidates,
    patientQuery,
  };
}
