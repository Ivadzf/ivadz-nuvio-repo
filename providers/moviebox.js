/**
 * MovieBox — provider Nuvio (filmes e séries, PT-BR dublado + áudio original).
 * Porte do scraper nativo do CinemaOS (MovieBoxScraper.kt, repo público
 * cinema-os/CinemaOS-Mobile): API mobile assinada (HMAC-MD5 sobre string
 * canônica), depois o endpoint H5 de play por idioma, com fallback p/ o
 * play-info mobile e rotação de hosts.
 *
 * As chaves de assinatura (KEY_DEFAULT / KEY_ALT) são as do app oficial
 * MovieBox, embutidas no código público do CinemaOS e no APK. Uso aprovado
 * explicitamente pelo dono do repo em 2026-12-04 (elas assinam requisições
 * como o app oficial e podem ser revogadas — se pararem de funcionar, o
 * provider para de devolver fontes até as chaves serem atualizadas).
 * Nenhuma outra credencial é usada: o TMDB vem de globalThis.TMDB_API_KEY,
 * fornecida pelo app, como nos demais providers do repo.
 *
 * v1.0.1 (2026-12-04) — o teste no celular devolveu só 2 streams quando o app
 * CinemaOS mostra 13 p/ City of God. Três mudanças, sem tocar na assinatura,
 * nos hosts nem no parser de duração: (1) a busca agora tenta o título
 * localizado E o original e fica com o subject mais rico em dublagens — o app
 * busca pelo título em inglês (tmdbBrief usa language=en-US) e o provider
 * buscava só pelo título pt-BR; (2) o H5 fino não pula mais o play-info: só
 * dispensa o play-info quando o H5 trouxer resultado completo (>= 3 streams
 * na dublagem, ou 720p+ com DASH); (3) o fechamento antecipado não descarta
 * mais dublagens quando o total está fino (< 4 streams) — espera as demais
 * terminarem.
 */
var CryptoJS = require('crypto-js');

var TMDB_API_URL = 'https://api.themoviedb.org/3';
var H5_BASE = 'https://movie-box.co';
var H5_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Mobile Safari/537.36';
var APP_UA = 'com.community.mbox.in/50020130 (Linux; U; Android 14; en_IN; SM-S918B; Build/UD1A.230803.041; Cronet/145.0.7582.0)';
var REFERER = 'https://moviebox.ph/';

var HOSTS = [
  'https://api3.aoneroom.com',
  'https://api6.aoneroom.com',
  'https://api5.aoneroom.com',
  'https://api4.aoneroom.com',
  'https://api7.aoneroom.com',
  'https://api4sg.aoneroom.com',
  'https://apig.inmoviebox.com',
  'https://api.inmoviebox.com',
  'https://api-in.inmoviebox.com'
];

// Chaves de assinatura HMAC-MD5 do app oficial (base64 de base64 — ver keyOf).
var KEY_DEFAULT = 'NzZpUmwwN3MweFNOOWpxbUVXQXQ3OUVCSlp1bElRSXNWNjRGWnIyTw==';
var KEY_ALT = 'WHFuMm5uTzQxL0w5Mm8xaXVYaFNMSFRiWHZZNFo1Wlo2Mm04bVNMQQ==';

var resultCache = {};
var cachedToken = null;
var lastGoodHost = null;

// device_id aleatório (32 hex) por carregamento do plugin, como no Kotlin.
var DEVICE_ID = (function () {
  var h = '0123456789abcdef';
  var s = '';
  for (var i = 0; i < 32; i++) s += h[Math.floor(Math.random() * 16)];
  return s;
})();
var CLIENT_INFO = '{"package_name":"com.community.mbox.in","version_name":"4.0.03.0920.03","version_code":50020130,"os":"android","os_version":"14","device_id":"' + DEVICE_ID + '","install_store":"official","gaid":"1b2212c1-dadf-43c3-a0c8-bd6ce48ae22d","brand":"samsung","model":"SM-S918B","system_language":"en","net":"NETWORK_WIFI","region":"IN","timezone":"Asia/Calcutta","sp_code":""}';

// ---- base64 (via CryptoJS: funciona no QuickJS do Nuvio, sem Buffer/atob) ----

function padB64(s) {
  var b = String(s || '');
  while (b.length % 4 !== 0) b += '=';
  return b;
}

function b64DecodeToString(b64) {
  return CryptoJS.enc.Base64.parse(padB64(String(b64))).toString(CryptoJS.enc.Utf8);
}

function b64UrlDecode(s) {
  return b64DecodeToString(String(s).replace(/-/g, '+').replace(/_/g, '/'));
}

// base64 -> string utf8 -> base64 -> bytes da chave (duplo envelope).
function keyOf(b64) {
  return CryptoJS.enc.Base64.parse(padB64(b64DecodeToString(b64)));
}

var SECRET_DEFAULT = keyOf(KEY_DEFAULT);
var SECRET_ALT = keyOf(KEY_ALT);

// ---- assinatura ---------------------------------------------------------------

function md5Hex(data) {
  if (typeof data === 'string') return CryptoJS.MD5(CryptoJS.enc.Utf8.parse(data)).toString(CryptoJS.enc.Hex);
  return CryptoJS.MD5(data).toString(CryptoJS.enc.Hex);
}

// URLDecoder.decode do Java: '+' vira espaço; erro devolve a string crua.
function dec(s) {
  try {
    return decodeURIComponent(String(s).replace(/\+/g, ' '));
  } catch (e) {
    return String(s);
  }
}

function canonicalString(method, contentType, url, body, ts) {
  var m = /^https?:\/\/[^/?#]+([^?#]*)(?:\?([^#]*))?/i.exec(url);
  var path = (m && m[1]) || '/';
  var queryPart = (m && m[2]) || '';
  var pairs = [];
  queryPart.split('&').forEach(function (p) {
    if (!p) return;
    var i = p.indexOf('=');
    if (i < 0) pairs.push([dec(p), '']);
    else pairs.push([dec(p.substring(0, i)), dec(p.substring(i + 1))]);
  });
  var keys = [];
  pairs.forEach(function (pr) {
    if (keys.indexOf(pr[0]) < 0) keys.push(pr[0]);
  });
  keys.sort();
  var query = keys.map(function (k) {
    return pairs.filter(function (pr) { return pr[0] === k; })
      .map(function (pr) { return k + '=' + pr[1]; }).join('&');
  }).join('&');
  var canonicalUrl = query ? path + '?' + query : path;
  var bodyHash = '';
  var bodyLen = '';
  if (body != null) {
    var bytes = CryptoJS.enc.Utf8.parse(body);
    bodyLen = String(bytes.sigBytes);
    bodyHash = CryptoJS.MD5(bytes).toString(CryptoJS.enc.Hex);
  }
  return String(method).toUpperCase() + '\napplication/json\n' + contentType + '\n' +
    bodyLen + '\n' + ts + '\n' + bodyHash + '\n' + canonicalUrl;
}

function signature(method, contentType, url, body, ts, alt) {
  var key = alt ? SECRET_ALT : SECRET_DEFAULT;
  var mac = CryptoJS.HmacMD5(canonicalString(method, contentType, url, body, ts), key);
  return ts + '|2|' + CryptoJS.enc.Base64.stringify(mac);
}

function buildHeaders(url, method, body, alt, details, playback, token) {
  var ts = Date.now();
  var contentType = method === 'POST' ? 'application/json; charset=utf-8' : 'application/json';
  var h = {
    'User-Agent': APP_UA,
    'Accept': 'application/json',
    'Content-Type': contentType,
    'x-client-token': ts + ',' + md5Hex(String(ts).split('').reverse().join('')),
    'x-tr-signature': signature(method, contentType, url, body, ts, alt),
    'x-client-info': CLIENT_INFO,
    'x-client-status': '0'
  };
  if (details) h['x-play-mode'] = '2';
  if (playback) h['x-play-mode'] = '1';
  if (token) h['authorization'] = 'Bearer ' + token;
  return h;
}

// ---- token --------------------------------------------------------------------

function jwtExpiry(token) {
  try {
    var payload = JSON.parse(b64UrlDecode(String(token).split('.')[1]));
    return (payload.exp || 0) * 1000;
  } catch (e) {
    return 0;
  }
}

function tokenValid(t) {
  return !!t && jwtExpiry(t) > Date.now() + 60000;
}

async function getToken() {
  if (tokenValid(cachedToken)) return cachedToken;
  var hs = hosts();
  for (var hi = 0; hi < hs.length; hi++) {
    var host = hs[hi];
    var url = host + '/wefeed-mobile-bff/tab/ranking-list?tabId=0&categoryType=4516404531735022304&page=1&perPage=1';
    for (var ai = 0; ai < 2; ai++) {
      try {
        var res = await fetch(url, { headers: buildHeaders(url, 'GET', null, ai === 1, false, false, null) });
        var xu = res.headers && res.headers.get ? res.headers.get('x-user') : null;
        try { await res.text(); } catch (e) { /* só os headers interessam */ }
        var m = xu && /"token"\s*:\s*"([^"]+)"/.exec(xu);
        var token = m ? m[1] : null;
        if (tokenValid(token)) {
          cachedToken = token;
          lastGoodHost = host;
          return token;
        }
      } catch (e) { /* próximo host/chave */ }
    }
  }
  return null;
}

function hosts() {
  if (!lastGoodHost) return HOSTS;
  var out = [lastGoodHost];
  HOSTS.forEach(function (h) {
    if (h !== lastGoodHost) out.push(h);
  });
  return out;
}

// ---- chamada assinada com rotação de hosts ------------------------------------

async function call(path, opts) {
  opts = opts || {};
  var method = opts.method || 'GET';
  var body = opts.body || null;
  var token = await getToken();
  var fallback = null;
  var rejects = 0;
  var hs = hosts();
  for (var hi = 0; hi < hs.length; hi++) {
    if (rejects >= 2) break;
    var host = hs[hi];
    var url = host + path;
    for (var ai = 0; ai < 2; ai++) {
      var res;
      try {
        res = await fetch(url, {
          method: method,
          headers: buildHeaders(url, method, method === 'POST' ? (body || '') : null, ai === 1, !!opts.details, !!opts.playback, token),
          body: method === 'POST' ? (body || '') : undefined
        });
      } catch (e) {
        continue;
      }
      if (!res) continue;
      var text = '';
      try {
        text = (await res.text()).trim();
      } catch (e) {
        continue;
      }
      if (!text || text.charAt(0) !== '{') continue;
      var json = null;
      try {
        json = JSON.parse(text);
      } catch (e) {
        continue;
      }
      if (!json || json.code !== 0) continue;
      var verdict = 'ok';
      if (opts.accept) {
        try {
          verdict = opts.accept(json) || 'ok';
        } catch (e) {
          verdict = 'ok';
        }
      }
      if (verdict === 'reject') {
        rejects++;
        break;
      }
      if (verdict === 'fallback') {
        if (!fallback) fallback = { json: json, host: host };
        rejects++;
        break;
      }
      lastGoodHost = host;
      return { json: json, host: host };
    }
  }
  return fallback;
}

// ---- helpers de stream ----------------------------------------------------------

function isBrokenUrl(u) {
  var s = String(u || '');
  return s.indexOf('b164fbfb43477929') >= 0 || s.indexOf('macdn.aoneroom.com/other/') >= 0;
}

function realStreamUrl(rawUrl, signCookie) {
  var cookie = String(signCookie || '').trim().replace(/;$/, '');
  if (cookie) {
    if (cookie.indexOf('urlprefix=') >= 0) {
      try {
        var part = cookie.split('urlprefix=')[1].split(';')[0].split(':sign=')[0];
        var decoded = b64UrlDecode(part).trim();
        if (decoded.indexOf('http') === 0) {
          return (decoded.charAt(decoded.length - 1) === '/' ? decoded : decoded + '/') + 'index.mpd';
        }
      } catch (e) { /* cai p/ a URL crua */ }
    }
    if (cookie.indexOf('CloudFront-Policy=') >= 0) {
      try {
        var b64 = cookie.split('CloudFront-Policy=')[1].split(';')[0]
          .replace(/-/g, '+').replace(/_/g, '/').replace(/~/g, '=');
        var policy = JSON.parse(b64DecodeToString(padB64(b64)));
        var stmts = policy && policy.Statement;
        var resource = stmts && stmts[0] && stmts[0].Resource;
        if (resource && resource.indexOf('http') === 0) {
          var star = resource.lastIndexOf('*');
          var base = resource.substring(0, star < 0 ? resource.length - 1 : star);
          return (base.charAt(base.length - 1) === '/' ? base : base + '/') + 'index.mpd';
        }
      } catch (e) { /* cai p/ a URL crua */ }
    }
  }
  return rawUrl;
}

var LANG_LABELS = {
  pt: 'Portuguese', en: 'English', es: 'Spanish', hi: 'Hindi', ta: 'Tamil', te: 'Telugu',
  fr: 'French', de: 'German', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', ar: 'Arabic',
  ru: 'Russian', it: 'Italian', id: 'Indonesian', nl: 'Dutch', pl: 'Polish', tr: 'Turkish',
  th: 'Thai', vi: 'Vietnamese', ms: 'Malay', uk: 'Ukrainian', sv: 'Swedish', da: 'Danish',
  fi: 'Finnish', no: 'Norwegian', nb: 'Norwegian', cs: 'Czech', hu: 'Hungarian', el: 'Greek',
  he: 'Hebrew', fa: 'Persian', ur: 'Urdu', bn: 'Bengali', pa: 'Punjabi', mr: 'Marathi',
  gu: 'Gujarati', kn: 'Kannada', ml: 'Malayalam', or: 'Odia', as: 'Assamese', ne: 'Nepali',
  si: 'Sinhala', km: 'Khmer', lo: 'Lao', my: 'Burmese', ka: 'Georgian', hy: 'Armenian',
  az: 'Azerbaijani', kk: 'Kazakh', uz: 'Uzbek', mn: 'Mongolian', ro: 'Romanian',
  bg: 'Bulgarian', hr: 'Croatian', sr: 'Serbian', sk: 'Slovak', sl: 'Slovenian',
  et: 'Estonian', lv: 'Latvian', lt: 'Lithuanian', ca: 'Catalan', eu: 'Basque',
  gl: 'Galician', cy: 'Welsh', ga: 'Irish', mt: 'Maltese', is: 'Icelandic',
  sq: 'Albanian', mk: 'Macedonian', bs: 'Bosnian', sw: 'Swahili', af: 'Afrikaans',
  am: 'Amharic', yo: 'Yoruba', ig: 'Igbo', ha: 'Hausa', jv: 'Javanese',
  su: 'Sundanese', tl: 'Tagalog', la: 'Latin', eo: 'Esperanto', yi: 'Yiddish'
};

function labelOf(code) {
  var c = String(code || '').toLowerCase().split('-')[0].split('_')[0];
  return LANG_LABELS[c] || String(code || '');
}

async function fetchJson(url) {
  var res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  return await res.json();
}

function formatOf(url, declared) {
  var d = String(declared || '').toUpperCase();
  if (d === 'DASH') return 'dash';
  if (d === 'HLS') return 'hls';
  if (/\.mpd(\?|$)/.test(url) || url.indexOf('/dash/') >= 0) return 'dash';
  if (/\.m3u8(\?|$)/.test(url)) return 'hls';
  return 'mp4';
}

function qualityNum(r) {
  var n = parseInt(String(r || '').replace(/\D/g, ''), 10);
  return isNaN(n) ? 0 : n;
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function stripTags(t) {
  return norm(String(t || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\bS\d+(\s*-\s*S?\d+)?\b/gi, ' '));
}

// "ptbr dub" -> "Portuguese (BR) Dub"; rótulo desconhecido passa direto.
function niceDubLabel(raw) {
  var lower = String(raw || '').toLowerCase();
  var code = null;
  if (/ptbr|pt[-_ ]?br|portuguese|brazil|brasil/.test(lower)) code = 'pt';
  else if (/esla|latam|latino|spanish|espa/.test(lower)) code = 'es';
  else if (/hindi/.test(lower)) code = 'hi';
  else if (/english/.test(lower)) code = 'en';
  else if (/tamil/.test(lower)) code = 'ta';
  else if (/telugu/.test(lower)) code = 'te';
  else if (/french/.test(lower)) code = 'fr';
  else if (/german/.test(lower)) code = 'de';
  else if (/japanese/.test(lower)) code = 'ja';
  else if (/korean/.test(lower)) code = 'ko';
  else if (/chinese|mandarin/.test(lower)) code = 'zh';
  else if (/arabic/.test(lower)) code = 'ar';
  else if (/russian/.test(lower)) code = 'ru';
  else if (/italian/.test(lower)) code = 'it';
  else if (/indonesian/.test(lower)) code = 'id';
  if (!code) return String(raw || '');
  var region = '';
  if (/pt[-_ ]?br|brazil|brasil/.test(lower)) region = ' (BR)';
  else if (/esla|latam|latino/.test(lower)) region = ' (LatAm)';
  return labelOf(code) + region + ' Dub';
}

// ---- TMDB (chave do usuário, como os demais providers do repo) --------------

function readApiKey() {
  var key = globalThis.TMDB_API_KEY;
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error('TMDB_API_KEY indisponível: o app não forneceu a chave do TMDB ao plugin');
  }
  return key.trim();
}

async function getTmdbInfo(tmdbId, mediaType) {
  var key = readApiKey();
  var kind = mediaType === 'tv' ? 'tv' : 'movie';
  var url = TMDB_API_URL + '/' + kind + '/' + tmdbId +
    '?api_key=' + encodeURIComponent(key) + '&language=pt-BR';
  var data = await fetchJson(url);
  if (!data) throw new Error('TMDB não retornou dados para ' + kind + ' ' + tmdbId);
  var title = mediaType === 'tv' ? data.name : data.title;
  var originalTitle = mediaType === 'tv' ? data.original_name : data.original_title;
  var date = mediaType === 'tv' ? data.first_air_date : data.release_date;
  if (!title) throw new Error('TMDB não retornou título para ' + kind + ' ' + tmdbId);
  var runtimeMin = 0;
  if (kind === 'movie') {
    runtimeMin = data.runtime || 0;
  } else {
    var list = data.episode_run_time;
    if (Array.isArray(list) && list.length > 0 && list[0] > 0) runtimeMin = list[0];
    else if (data.last_episode_to_air && data.last_episode_to_air.runtime) runtimeMin = data.last_episode_to_air.runtime;
  }
  return {
    title: String(title).trim(),
    originalTitle: originalTitle ? String(originalTitle).trim() : '',
    year: date ? parseInt(String(date).slice(0, 4), 10) || null : null,
    originalLanguage: data.original_language || null,
    runtimeMin: runtimeMin
  };
}

// ---- busca -------------------------------------------------------------------

async function findSubject(title, year, type, season, episode) {
  var body = JSON.stringify({ page: 1, perPage: 20, keyword: title, restrictKid: 1 });
  var r = await call('/wefeed-mobile-bff/subject-api/search/v2', { method: 'POST', body: body });
  var results = (r && r.json && r.json.data && r.json.data.results) || [];
  var subjects = [];
  results.forEach(function (row) {
    var subs = (row && row.subjects) || [];
    subs.forEach(function (s) { if (s) subjects.push(s); });
  });
  if (type === 'tv') {
    var base = norm(title);
    var byId = {};
    var order = [];
    subjects.forEach(function (s) {
      if (s.subjectType !== 2 || stripTags(s.title || '') !== base) return;
      var sid = s.subjectId != null ? String(s.subjectId) : '';
      var prev = byId[sid];
      if (!prev || ((prev.title || '').indexOf('[') >= 0 && (s.title || '').indexOf('[') < 0)) {
        if (!prev) order.push(sid);
        byId[sid] = s;
      }
    });
    var ordered = order.map(function (sid) { return byId[sid]; })
      .sort(function (a, b) {
        var ab = (a.title || '').indexOf('[') >= 0 ? 1 : 0;
        var bb = (b.title || '').indexOf('[') >= 0 ? 1 : 0;
        return ab - bb;
      });
    var checks = await Promise.all(ordered.slice(0, 5).map(async function (cand) {
      try {
        var si = await call('/wefeed-mobile-bff/subject-api/season-info?subjectId=' + (cand.subjectId != null ? String(cand.subjectId) : ''), { details: true });
        var seasons = (si && si.json && si.json.data && si.json.data.seasons) || [];
        for (var k = 0; k < seasons.length; k++) {
          var x = seasons[k] || {};
          if (x.se === season && (x.maxEp || 0) >= episode) return true;
        }
      } catch (e) { /* este candidato não serve */ }
      return false;
    }));
    var hitIdx = checks.indexOf(true);
    if (hitIdx >= 0) return ordered[hitIdx];
  }
  var want = type === 'movie' ? 1 : 2;
  var best = null;
  var bestScore = 0;
  subjects.forEach(function (s) {
    if (s.subjectType !== want) return;
    var t = norm(s.title || '');
    var y = s.year || (s.releaseDate ? String(s.releaseDate).slice(0, 4) : '');
    var score = 0;
    if (t === norm(title)) score += 50;
    else if (t.indexOf(norm(title)) >= 0 || norm(title).indexOf(t) >= 0) score += 15;
    if (year && y && String(year) === String(y)) score += 35;
    if (score > bestScore) { bestScore = score; best = s; }
  });
  return bestScore >= 40 ? best : null;
}

// Conta as dublagens do subject pelo detalhe (o array `dubs`); devolve o
// detalhe junto p/ o chamador reutilizar sem buscar de novo.
async function countDubs(subjectId) {
  try {
    var r = await call('/wefeed-mobile-bff/subject-api/get?subjectId=' + subjectId, { details: true });
    var d = (r && r.json && r.json.data) || null;
    return { detail: d, dubs: (d && d.dubs) || [] };
  } catch (e) {
    return { detail: null, dubs: [] };
  }
}

// O app (CinemaOS) busca pelo título em inglês — o `tmdbBrief` dele usa
// language=en-US — e o provider buscava só pelo título pt-BR, tentando o
// original só quando a primeira busca não achava NADA. Se a busca em PT casa
// um subject mais pobre (menos dublagens/streams), o resultado inteiro sai
// fino. Por isso: tenta os DOIS títulos e fica com o subject com mais
// dublagens; empatou, fica o do primeiro título. Com um só título distinto,
// ou um só candidato, o comportamento é o de antes (sem chamadas extras).
async function findBestSubject(info, type, season, episode) {
  var titles = [];
  [info.title, info.originalTitle].forEach(function (t) {
    if (t && titles.indexOf(t) < 0) titles.push(t);
  });
  var cands = [];
  var seenIds = {};
  for (var i = 0; i < titles.length; i++) {
    var s = null;
    try {
      s = await findSubject(titles[i], info.year ? String(info.year) : '', type, season, episode);
    } catch (e) {
      s = null;
    }
    if (!s) continue;
    var sid = s.subjectId != null ? String(s.subjectId) : '';
    if (!sid || seenIds[sid]) continue;
    seenIds[sid] = true;
    cands.push(s);
  }
  if (!cands.length) return null;
  if (cands.length === 1) return { subject: cands[0], detail: null };
  var best = null;
  var bestDetail = null;
  var bestDubs = -1;
  for (var j = 0; j < cands.length; j++) {
    var r = await countDubs(cands[j].subjectId != null ? String(cands[j].subjectId) : '');
    if (r.dubs.length > bestDubs) {
      bestDubs = r.dubs.length;
      best = cands[j];
      bestDetail = r.detail;
    }
  }
  return { subject: best, detail: bestDetail };
}

// ---- play H5 -----------------------------------------------------------------

function h5Referer(detailPath, id) {
  return H5_BASE + '/movies/' + detailPath + '?id=' + id + '&type=/movie/detail&detailSe=&detailEp=&lang=en';
}

async function h5PlayOnce(subjectId, se, ep, detailPath) {
  var token = await getToken().catch(function () { return null; });
  var url = H5_BASE + '/wefeed-h5api-bff/subject/play?subjectId=' + subjectId + '&se=' + se + '&ep=' + ep +
    '&detailPath=' + encodeURIComponent(detailPath) + '&streamSignType=1&supportCodecs%5Bhevc%5D=1&supportCodecs%5Bh264%5D=1';
  var headers = {
    'User-Agent': H5_UA,
    Origin: H5_BASE,
    Referer: h5Referer(detailPath, subjectId),
    Accept: 'application/json',
    'x-client-info': '{"timezone":"Asia/Calcutta"}',
    'x-request-lang': 'en',
    'x-vip-restrict': '0',
    'x-no-high-risk-restrict': '0',
    'x-source': ''
  };
  if (token) headers.Authorization = 'Bearer ' + token;
  var res;
  try {
    res = await fetch(url, { headers: headers });
  } catch (e) {
    return { data: null, netFail: true };
  }
  var text = (await res.text()).trim();
  if (!text || text.charAt(0) !== '{') return { data: null, netFail: false };
  var data = null;
  try { data = JSON.parse(text).data || null; } catch (e) { data = null; }
  return { data: data, netFail: false };
}

async function h5Play(subjectId, se, ep, detailPath) {
  var first = await h5PlayOnce(subjectId, se, ep, detailPath);
  if (first.netFail) return null;
  if (first.data) return first.data;
  var second = await h5PlayOnce(subjectId, se, ep, detailPath);
  return second.netFail ? null : second.data;
}

// ---- resourceDetectors ---------------------------------------------------------

function detectorStreams(detectors, type, season, episode, language) {
  var out = [];
  if (!Array.isArray(detectors)) return out;
  detectors.forEach(function (det) {
    var list = (det && det.resolutionList) || [];
    list.forEach(function (v) {
      var url = (v && v.resourceLink) || '';
      if (!url || url.indexOf('magnet:') === 0 || isBrokenUrl(url)) return;
      if (type === 'tv') {
        var vs = v.se == null ? null : v.se;
        var ve = v.ep == null ? null : v.ep;
        if (vs !== null && ve !== null && (vs !== season || ve !== episode)) return;
      }
      var n = qualityNum(v.resolution);
      out.push({
        url: url, format: formatOf(url), quality: n > 0 ? n + 'p' : 'Auto',
        qualityNum: n, language: language,
        headers: { 'User-Agent': APP_UA }, cdnThrottled: false,
        subjectId: null, streamId: ''
      });
    });
  });
  return out;
}

// ---- legendas ------------------------------------------------------------------

async function getSubtitles(subjectId, streamId) {
  var rs = await Promise.allSettled([
    call('/wefeed-mobile-bff/subject-api/get-stream-captions?subjectId=' + subjectId + '&streamId=' + streamId),
    call('/wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=' + subjectId + '&resourceId=' + streamId + '&episode=0')
  ]);
  var out = [];
  var seen = {};
  rs.forEach(function (r) {
    if (r.status !== 'fulfilled' || !r.value) return;
    var caps = (r.value.json && r.value.json.data && r.value.json.data.extCaptions) || [];
    caps.forEach(function (cap) {
      var url = cap && cap.url;
      if (!url || seen[url]) return;
      seen[url] = true;
      out.push({ url: url, label: cap.lanName || cap.language || cap.lan || 'Subtitle' });
    });
  });
  return out;
}

// ---- sonda de duração MP4 (mvhd) ----------------------------------------------
// Descarta MP4s bem mais curtos que o título (cortes de "dublagem" de meio
// episódio). Duração desconhecida = mantém o stream. O `Range` é defensivo:
// se o servidor ignorar o Range e devolver o arquivo inteiro, não baixa.

function parseMvhdDuration(bytes) {
  function u32(o) {
    return ((bytes[o] << 24) >>> 0) + (bytes[o + 1] << 16) + (bytes[o + 2] << 8) + bytes[o + 3];
  }
  function boxType(o) {
    return String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  }
  var stack = [[0, bytes.length]];
  while (stack.length) {
    var range = stack.pop();
    var start = range[0];
    var end = range[1];
    var o = start;
    while (o + 8 <= end) {
      var size = u32(o);
      var type = boxType(o + 4);
      var header = 8;
      var payloadEnd;
      if (size === 1) {
        if (o + 16 > end) return null;
        var hi = u32(o + 8);
        var lo = u32(o + 12);
        var big = hi * 4294967296 + lo;
        header = 16;
        payloadEnd = o + big;
      } else if (size === 0) {
        payloadEnd = end;
      } else {
        payloadEnd = o + size;
      }
      if (payloadEnd > end || payloadEnd <= o + header) return null;
      if (type === 'mvhd') {
        var p = o + header;
        if (p + 4 > end) return null;
        var version = bytes[p];
        var timescale;
        var duration;
        if (version === 1) {
          if (p + 32 > end) return null;
          timescale = u32(p + 20);
          var dHi = u32(p + 24);
          var dLo = u32(p + 28);
          duration = dHi * 4294967296 + dLo;
        } else {
          if (p + 20 > end) return null;
          timescale = u32(p + 12);
          duration = u32(p + 16);
        }
        if (!timescale) return null;
        return duration / timescale;
      }
      if (type === 'moov' || type === 'trak' || type === 'mdia' || type === 'minf') {
        stack.push([o + header, payloadEnd]);
      }
      o = payloadEnd;
    }
  }
  return null;
}

async function mp4DurationSec(url, headers) {
  try {
    var h = Object.assign({}, headers, { Range: 'bytes=0-65535' });
    var res = await fetch(url, { headers: h });
    var len = Number((res.headers && res.headers.get ? res.headers.get('content-length') : null) || 0);
    if (res.status === 200 && len > 1024 * 1024) return null;
    var buf = await res.arrayBuffer();
    return parseMvhdDuration(new Uint8Array(buf));
  } catch (e) {
    return null;
  }
}

async function dropShortFiles(streams, runtimeMin) {
  var seen = {};
  var mp4Urls = [];
  streams.forEach(function (st) {
    if (st.format === 'mp4' && !seen[st.url]) { seen[st.url] = true; mp4Urls.push(st.url); }
  });
  mp4Urls = mp4Urls.slice(0, 12);
  if (!mp4Urls.length) return streams;
  var headersByUrl = {};
  streams.forEach(function (st) { headersByUrl[st.url] = st.headers; });
  var durations = {};
  await Promise.allSettled(mp4Urls.map(async function (u) {
    var d = await mp4DurationSec(u, headersByUrl[u] || {});
    if (d !== null && d !== undefined) durations[u] = d;
  }));
  var minSec = runtimeMin * 60 * 0.6;
  var kept = streams.filter(function (st) {
    var d = durations[st.url];
    return d === undefined || d >= minSec;
  });
  // Um runtime errado do TMDB nunca pode esvaziar o resultado.
  return kept.length ? kept : streams;
}

// ---- scrape por idioma ---------------------------------------------------------

async function scrapeSubject(s, type, se, ep, streams, pushCaps, isClosed) {
  var language = s.lang || 'Original';
  var path = s.path;
  if (!path) {
    try {
      var dd = await call('/wefeed-mobile-bff/subject-api/get?subjectId=' + s.id, { details: true });
      var ddd = dd && dd.json && dd.json.data;
      path = (ddd && ddd.subject && ddd.subject.detailPath) || (ddd && ddd.detailPath) ||
        (ddd && ddd.detailUrl ? ddd.detailUrl.split('/').pop().split('?')[0] : null) || null;
      if (path) s.path = path;
    } catch (e) { /* sem path, cai p/ o play-info */ }
  }
  if (path) {
    var h5 = await h5Play(s.id, se, ep, path);
    // Streams que o H5 de fato empurrou nesta dublagem (o `got` antigo
    // contava até os bloqueados pelo isClosed) — é o que decide se o
    // play-info ainda precisa rodar.
    var pushed = 0;
    var hasDash = false;
    var maxQ = 0;
    var hs = (h5 && h5.streams) || [];
    hs.forEach(function (st) {
      var url = (st && st.url) || '';
      if (!url || url.indexOf('magnet:') === 0 || isBrokenUrl(url)) return;
      var fmt = formatOf(url, st.format);
      (st.resolutions || 'Auto').split(',').forEach(function (r) {
        var n = qualityNum(r);
        if (!isClosed()) {
          streams.push({
            url: url, format: fmt, quality: n > 0 ? n + 'p' : 'Auto',
            qualityNum: n, language: language,
            headers: { Referer: H5_BASE + '/', 'User-Agent': H5_UA },
            cdnThrottled: false, subjectId: s.id, streamId: st.id != null ? String(st.id) : ''
          });
          pushed++;
          if (fmt === 'dash') hasDash = true;
          if (n > maxQ) maxQ = n;
        }
      });
    });
    var hd = (h5 && h5.dash) || [];
    hd.forEach(function (dsh) {
      var url = (dsh && dsh.url) || '';
      if (!url || isBrokenUrl(url)) return;
      var cookie = ((dsh.signCookie || '').trim()).replace(/;$/, '');
      var headers = {
        Origin: H5_BASE,
        Referer: h5Referer(path, s.id),
        'User-Agent': H5_UA
      };
      if (cookie) {
        headers.Cookie = cookie;
        headers[dsh.signHeaderKey || 'X-MB-Token'] = cookie;
      }
      (dsh.resolutions || 'Auto').split(',').forEach(function (r) {
        var n = qualityNum(r);
        if (!isClosed()) {
          streams.push({
            url: url, format: 'dash', quality: n > 0 ? n + 'p' : 'Auto',
            qualityNum: n, language: language, headers: headers,
            cdnThrottled: false, subjectId: s.id, streamId: dsh.id != null ? String(dsh.id) : ''
          });
          pushed++;
          hasDash = true;
          if (n > maxQ) maxQ = n;
        }
      });
    });
    pushCaps(h5 && h5.captions, h5 && h5.extCaptions);
    // H5 "completo" (>= 3 streams na dublagem, ou 720p+ com DASH) dispensa
    // o play-info, como antes. H5 fino (ex.: 1 stream por dublagem — o caso
    // do City of God no celular: 1080p dublado + 360p original) cai p/ o
    // play-info e mescla; o dedup final (url+qualidade+idioma) tira as
    // repetidas. Se o resultado já fechou, não há por que gastar a chamada.
    var h5Complete = pushed >= 3 || (hasDash && maxQ >= 720);
    if (h5Complete || isClosed()) return;
  }

  var r = await call(
    '/wefeed-mobile-bff/subject-api/play-info?subjectId=' + s.id + '&se=' + se + '&ep=' + ep,
    {
      playback: true,
      accept: function (json) {
        var list = (json.data && json.data.streams) || null;
        if (!list || !list.length) return 'reject';
        var allBroken = true;
        for (var i = 0; i < list.length; i++) {
          var x = list[i] || {};
          if (!isBrokenUrl(realStreamUrl(x.url || '', x.signCookie))) { allBroken = false; break; }
        }
        if (allBroken) return 'reject';
        if (json.data && json.data.cdnThrottleLevel === 1) return 'fallback';
        return 'ok';
      }
    }
  );
  var data = (r && r.json && r.json.data) || null;
  var list = (data && data.streams) || [];
  list.forEach(function (st) {
    var url = realStreamUrl((st && st.url) || '', st && st.signCookie);
    if (!url || url.indexOf('magnet:') === 0 || isBrokenUrl(url)) return;
    var cookie = ((st.signCookie || '').trim()).replace(/;$/, '');
    var headers = { 'User-Agent': APP_UA, Referer: REFERER };
    if (cookie) headers.Cookie = cookie;
    (st.resolutions || 'Auto').split(',').forEach(function (q) {
      var n = qualityNum(q);
      if (!isClosed()) {
        streams.push({
          url: url, format: formatOf(url, st.format), quality: n > 0 ? n + 'p' : 'Auto',
          qualityNum: n, language: language, headers: headers,
          cdnThrottled: data.cdnThrottleLevel === 1, subjectId: s.id,
          streamId: st.id != null ? String(st.id) : ''
        });
      }
    });
  });
  pushCaps(data && data.captions, data && data.extCaptions);
}

// Espera até `enough(done)` ou até todos terminarem. Sem timers no runtime,
// não há timeout aqui: quem trava fica p/ trás quando os outros bastam.
function parallelUntil(items, enough, fn) {
  return new Promise(function (resolve) {
    var done = {};
    var doneCount = 0;
    var remaining = items.length;
    if (remaining === 0) { resolve(done); return; }
    items.forEach(function (it, i) {
      Promise.resolve().then(function () { return fn(it); }).catch(function () {})
        .then(function () {
          done[i] = true;
          doneCount++;
          remaining--;
          if (enough(done) || remaining === 0) resolve(done);
        });
    });
  });
}

// ---- principal -----------------------------------------------------------------

async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    var isTv = mediaType === 'tv';
    var type = isTv ? 'tv' : 'movie';
    var s = Number(season) || 1;
    var e = Number(episode) || 1;
    var cacheKey = type + ':' + tmdbId + ':' + s + ':' + e;
    var cached = resultCache[cacheKey];
    if (cached && Date.now() - cached.at < 600000) return cached.streams;

    var info;
    var tokenP = getToken().catch(function () { return null; });
    try {
      info = await getTmdbInfo(tmdbId, mediaType);
    } catch (err) {
      await tokenP;
      throw err;
    }
    await tokenP;
    if (!info.title) return [];

    var found = await findBestSubject(info, type, s, e);
    if (!found) return [];
    var subject = found.subject;
    var subjectId = subject.subjectId != null ? String(subject.subjectId) : '';

    // O detalhe do vencedor já veio da comparação de riqueza (findBestSubject)
    // quando houve dois candidatos; com um só candidato, busca como antes.
    var d = found.detail;
    if (!d) {
      var detail = await call('/wefeed-mobile-bff/subject-api/get?subjectId=' + subjectId, { details: true });
      d = (detail && detail.json && detail.json.data) || null;
    }
    var originalLang = 'Original';
    var subjects = [];
    var dubs = (d && d.dubs) || [];
    dubs.forEach(function (dub) {
      var dubId = dub.subjectId != null ? String(dub.subjectId) : '';
      if (dubId === subjectId) {
        originalLang = dub.lanName || 'Original';
      } else {
        subjects.push({ id: dubId, lang: niceDubLabel(dub.lanName || ''), path: dub.detailPath || null });
      }
    });
    // O TMDB manda no rótulo do áudio original (o `dubs` é sobrescrito,
    // como no Kotlin): "<idioma> (Original Audio)".
    originalLang = info.originalLanguage
      ? labelOf(info.originalLanguage) + ' (Original Audio)'
      : 'Original Audio';
    var detailPath = (d && d.subject && d.subject.detailPath) || (d && d.detailPath) ||
      (d && d.detailUrl ? d.detailUrl.split('/').pop().split('?')[0] : null) || '';
    subjects.unshift({ id: subjectId, lang: originalLang, path: detailPath || null });

    var se = isTv ? s : 0;
    var ep = isTv ? e : 0;
    var streams = detectorStreams(d && d.resourceDetectors, type, s, e, originalLang);
    var captions = [];
    var closed = false;
    function isClosed() { return closed; }
    function pushCaps(a, b) {
      [a, b].forEach(function (list) {
        if (!Array.isArray(list)) return;
        list.forEach(function (cap) {
          var url = (cap && (cap.url || cap.file)) || '';
          if (!url || isClosed()) return;
          // O H5 e o play-info podem devolver a mesma legenda (o H5 fino
          // agora também roda o play-info) — sem dedup ela apareceria 2x.
          var dup = false;
          for (var i = 0; i < captions.length; i++) {
            if (captions[i].url === url) { dup = true; break; }
          }
          if (dup) return;
          captions.push({ url: url, label: (cap && (cap.lanName || cap.language || cap.name)) || 'Unknown' });
        });
      });
    }

    var needed = Math.min(subjects.length, Math.max(2, Math.floor((subjects.length + 1) / 2)));
    // Quando o resultado está fino no momento em que `needed` resolve, a
    // decisão é esperar TODAS as dublagens (não só até chegar a 4 streams):
    // sem o latch, a 3ª dublagem completaria o total e a 4ª seria descartada.
    var waitForAll = false;
    await parallelUntil(
      subjects.map(function (_, i) { return i; }),
      function (got) {
        var n = 0;
        for (var k in got) n++;
        if (n < needed) return false;
        if (!(got[0] || streams.length > 0)) return false;
        // Resultado fino (< 4 streams): NÃO fecha cedo — espera as demais
        // dublagens terminarem. Sem isso, o original + 1 dublado resolvem e
        // o resto (que pode trazer os 720p/DASH que faltam) é descartado
        // pelo isClosed(). O runtime não tem timers, então não há teto aqui:
        // o limite é o do próprio fetch/motor, como já é em todo o resto do
        // provider (busca, detalhe e token também aguardam sem timeout).
        if (streams.length < 4) { waitForAll = true; return false; }
        if (waitForAll) return false;
        return true;
      },
      function (idx) { return scrapeSubject(subjects[idx], type, se, ep, streams, pushCaps, isClosed); }
    );
    closed = true;

    // Uma dublagem que resolveu p/ o arquivo do original não é uma versão real.
    var origUrls = {};
    streams.forEach(function (st) {
      if (st.subjectId === subjectId || st.subjectId === null) {
        origUrls[st.url.split('?')[0]] = true;
      }
    });
    var filtered = streams.filter(function (st) {
      return !(st.subjectId !== null && st.subjectId !== subjectId && origUrls[st.url.split('?')[0]]);
    });
    filtered.sort(function (a, b) {
      if (a.cdnThrottled !== b.cdnThrottled) return a.cdnThrottled ? 1 : -1;
      return b.qualityNum - a.qualityNum;
    });

    var complete = info.runtimeMin > 0 ? await dropShortFiles(filtered, info.runtimeMin) : filtered;

    // Legendas por link (só os 4 primeiros links únicos).
    var capByUrl = {};
    var seenRef = {};
    var refs = complete.filter(function (st) {
      if (!st.subjectId || !st.streamId) return false;
      var k = st.subjectId + '|' + st.streamId;
      if (seenRef[k]) return false;
      seenRef[k] = true;
      return true;
    });
    await Promise.allSettled(refs.slice(0, 4).map(async function (st) {
      var caps = [];
      try { caps = await getSubtitles(st.subjectId, st.streamId); } catch (err) { caps = []; }
      complete.forEach(function (x) {
        if (x.subjectId === st.subjectId && x.streamId === st.streamId) {
          capByUrl[x.url + '|' + x.streamId] = caps;
        }
      });
    }));

    var shared = captions.map(function (c) {
      return { url: c.url, language: c.label, name: 'MovieBox' };
    });
    var seenKeys = {};
    var out = [];
    complete.forEach(function (st) {
      var key = st.url + '|' + st.quality + '|' + st.language;
      if (seenKeys[key]) return;
      seenKeys[key] = true;
      var own = (capByUrl[st.url + '|' + st.streamId] || []).map(function (c) {
        return { url: c.url, language: c.label, name: 'MovieBox' };
      });
      out.push({
        name: st.quality + ' · ' + st.format.toUpperCase(),
        title: 'MovieBox · ' + st.quality + ' · ' + st.language,
        url: st.url,
        quality: st.quality + ' · ' + st.language,
        language: st.language,
        provider: 'MovieBox',
        type: st.format,
        headers: st.headers,
        subtitles: own.length ? own : shared
      });
    });
    if (out.length) resultCache[cacheKey] = { at: Date.now(), streams: out };
    return out;
  } catch (error) {
    console.error('[MovieBox] Erro:', error && error.message ? error.message : error);
    return [];
  }
}

module.exports = { getStreams };

// Exportado só para testes em Node (não usado pelo Nuvio).
module.exports._test = {
  canonicalString: canonicalString,
  signature: signature,
  keyOf: keyOf,
  md5Hex: md5Hex,
  niceDubLabel: niceDubLabel,
  labelOf: labelOf,
  formatOf: formatOf,
  realStreamUrl: realStreamUrl,
  norm: norm,
  stripTags: stripTags,
  parseMvhdDuration: parseMvhdDuration,
  qualityNum: qualityNum,
  findBestSubject: findBestSubject
};
