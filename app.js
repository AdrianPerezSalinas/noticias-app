/* Plural — lector de noticias agrupadas por historia.
 * App web instalable (PWA): funciona igual en Android y en iOS.
 * Lee los JSON que genera el pipeline (data/indice.json, data/AAAA/MM/DD.json).
 */
"use strict";

const CLAVE_AJUSTES = "plural.ajustes";
const CLAVE_REVELADOS = "plural.revelados";   // { idNoticia: true }
const CLAVE_VOTOS = "plural.votos";           // { idNoticia: {medio, signo, fecha, sync} }
const RUTA_ENCUESTA = "votos/encuesta.json";  // archivo del repositorio con los resultados
const SIGNOS = { izquierda: "Izquierda", derecha: "Derecha" };
const CACHE_DATOS = "plural-datos-v1";
const AMBITOS = ["Nacional", "Internacional"];
const TEMAS = ["Política", "Economía", "Sociedad", "Cultura", "Deportes", "Ciencia y tecnología", "Opinión"];
const PALETA_LINEAS = ["#5f8f3a", "#8a5cb0", "#c08a2a", "#2f8f86", "#b0487a", "#6b7280"];
const COLOR_PENDIENTE = "#a9a39a";
// Signo de un medio según la encuesta (misma regla que pipeline/noticias/encuesta.py)
const REGLA_SIGNO = { minVotos: 20, umbral: 0.67 };
const COLORES_SIGNO = { izquierda: "#c0503a", derecha: "#3b6fb6", neutral: "#a9a39a" };

const estado = {
  ajustes: cargarAjustes(),
  indice: null,
  docs: {},          // fecha -> documento del día
  fecha: null,       // día mostrado
  filtro: "Todas",
  busqueda: "",
  desdeCache: false,
  revelados: leerLocal(CLAVE_REVELADOS, {}),
  votos: leerLocal(CLAVE_VOTOS, {}),
  encuesta: null,        // último archivo de resultados leído del repositorio
  msgEncuesta: "",
  abiertos: new Set(),   // noticias con el texto completo desplegado
  textos: {},            // idNoticia -> texto completo ya descargado
};

function leerLocal(clave, defecto) {
  try { return JSON.parse(localStorage.getItem(clave) || "null") ?? defecto; } catch { return defecto; }
}
function guardarLocal(clave, valor) {
  try { localStorage.setItem(clave, JSON.stringify(valor)); } catch { /* sin espacio */ }
}

// ---------------------------------------------------------------- utilidades
function cargarAjustes() {
  const base = { modo: null, repo: "", rama: "main", token: "", urlBase: "", ocultos: [], soloVarios: false, imagenes: true, ocultarFuentes: true };
  try { return { ...base, ...JSON.parse(localStorage.getItem(CLAVE_AJUSTES) || "{}") }; }
  catch { return base; }
}
function guardarAjustes() {
  try { localStorage.setItem(CLAVE_AJUSTES, JSON.stringify(estado.ajustes)); } catch { /* almacenamiento lleno o bloqueado */ }
}
const $ = (sel) => document.querySelector(sel);
function esc(t) {
  return String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function urlSegura(u) {
  try { const p = new URL(u); return p.protocol === "https:" || p.protocol === "http:" ? p.href : null; }
  catch { return null; }
}
function normalizar(t) { return String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, ""); }
const fmtDia = new Intl.DateTimeFormat("es-ES", { weekday: "long", day: "numeric", month: "long" });
const fmtDiaCorto = new Intl.DateTimeFormat("es-ES", { weekday: "short", day: "numeric", month: "short" });
const fmtHora = new Intl.DateTimeFormat("es-ES", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Madrid" });
const diaFecha = (f) => new Date(`${f}T12:00:00`);
const hora = (iso) => { try { return fmtHora.format(new Date(iso)); } catch { return ""; } };
function hoyMadrid() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid" }).format(new Date());
}
function nombreDia(f) {
  const hoy = hoyMadrid();
  const ayer = new Date(diaFecha(hoy).getTime() - 864e5).toISOString().slice(0, 10);
  if (f === hoy) return "Hoy";
  if (f === ayer) return "Ayer";
  return fmtDia.format(diaFecha(f));
}

// ------------------------------------------------------------------- datos
function peticion(ruta) {
  const a = estado.ajustes;
  if (a.modo === "github") {
    const repo = a.repo.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
    const url = `https://api.github.com/repos/${repo}/contents/data/${ruta}?ref=${encodeURIComponent(a.rama || "main")}`;
    const headers = { Accept: "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28" };
    if (a.token) headers.Authorization = `Bearer ${a.token.trim()}`;
    return { url, headers };
  }
  const base = a.modo === "demo" ? "demo" : a.urlBase.trim().replace(/\/$/, "");
  return { url: `${base}/${ruta}`, headers: {} };
}

async function obtener(ruta) {
  const { url, headers } = peticion(ruta);
  const clave = new Request(`${location.origin}/__datos/${estado.ajustes.modo}/${ruta}`);
  let cache = null;
  try { cache = await caches.open(CACHE_DATOS); } catch { /* sin Cache API */ }
  try {
    const r = await fetch(url, { headers, cache: "no-store" });
    if (!r.ok) {
      const err = new Error(r.status === 404 ? "No encontrado (revisa el repositorio, la rama o el token)" :
        r.status === 401 || r.status === 403 ? "Acceso denegado (revisa el token)" : `Error ${r.status}`);
      err.http = r.status;
      throw err;
    }
    const texto = await r.text();
    const datos = JSON.parse(texto);
    if (cache) cache.put(clave, new Response(texto, { headers: { "Content-Type": "application/json" } })).catch(() => {});
    estado.desdeCache = false;
    return datos;
  } catch (e) {
    if (e.http) throw e;
    const guardado = cache && await cache.match(clave);
    if (guardado) { estado.desdeCache = true; return guardado.json(); }
    throw new Error(navigator.onLine ? `No se pudo conectar (${e.message})` : "Sin conexión y sin copia guardada");
  }
}

async function cargarIndice(forzar = false) {
  if (estado.indice && !forzar) return estado.indice;
  estado.indice = await obtener("indice.json");
  return estado.indice;
}
async function cargarDia(fecha, forzar = false) {
  if (estado.docs[fecha] && !forzar) return estado.docs[fecha];
  const indice = await cargarIndice(forzar);
  const entrada = indice.dias.find((d) => d.fecha === fecha);
  if (!entrada) throw new Error(`No hay noticias guardadas del ${fecha}`);
  estado.docs[fecha] = await obtener(entrada.archivo);
  return estado.docs[fecha];
}

// ------------------------------------------------ fuentes ocultas y encuesta
function fuenteOculta(idNoticia) {
  return estado.ajustes.ocultarFuentes && !estado.revelados[idNoticia];
}
function revelar(ids) {
  ids.forEach((id) => { estado.revelados[id] = true; });
  guardarLocal(CLAVE_REVELADOS, estado.revelados);
}
function votar(noticia, signo) {
  if (!fuenteOculta(noticia.id)) return; // la encuesta solo existe antes de revelar
  const previo = estado.votos[noticia.id];
  if (previo && previo.signo === signo) {
    delete estado.votos[noticia.id];       // pulsar otra vez el mismo botón anula el voto
    if (previo.sync) estado.votos[noticia.id] = { ...previo, signo: null, sync: false };
  } else {
    estado.votos[noticia.id] = { medio: noticia.medio, signo, fecha: noticia.publicado.slice(0, 10), sync: false };
  }
  guardarLocal(CLAVE_VOTOS, estado.votos);
  programarSincronizacion();
}
const votosPendientes = () => Object.entries(estado.votos).filter(([, v]) => !v.sync);

function repoLimpio() {
  return estado.ajustes.repo.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
}
function puedeGuardarVotos() {
  const a = estado.ajustes;
  return a.modo === "github" && a.token && repoLimpio();
}
function utf8aBase64(texto) {
  const bytes = new TextEncoder().encode(texto);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function base64aUtf8(b64) {
  return new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
}

// Recuento: un punto para el signo votado en el periódico de cada noticia
function recuento(votos) {
  const medios = {};
  for (const v of Object.values(votos)) {
    if (!v.signo || !SIGNOS[v.signo]) continue;
    medios[v.medio] ??= { izquierda: 0, derecha: 0 };
    medios[v.medio][v.signo] += 1;
  }
  return medios;
}

let temporizadorSync = null;
function programarSincronizacion(ms = 4000) {
  clearTimeout(temporizadorSync);
  if (puedeGuardarVotos()) temporizadorSync = setTimeout(() => sincronizarVotos().catch(() => {}), ms);
}

async function sincronizarVotos(intentos = 2) {
  if (!puedeGuardarVotos()) throw new Error("Los votos solo se guardan en el repositorio en modo GitHub con token.");
  const pendientes = votosPendientes();
  const url = `https://api.github.com/repos/${repoLimpio()}/contents/${RUTA_ENCUESTA}`;
  const cab = { Accept: "application/vnd.github+json", Authorization: `Bearer ${estado.ajustes.token.trim()}`,
    "X-GitHub-Api-Version": "2022-11-28" };
  const rama = estado.ajustes.rama || "main";

  // 1. Leer el archivo actual (si existe) para conservar los votos de otros dispositivos
  let doc = { version: 1, medios: {}, votos: {} };
  let sha;
  const r = await fetch(`${url}?ref=${encodeURIComponent(rama)}`, { headers: cab, cache: "no-store" });
  if (r.ok) {
    const j = await r.json();
    sha = j.sha;
    doc = { ...doc, ...JSON.parse(base64aUtf8(j.content)) };
  } else if (r.status !== 404) {
    throw new Error(r.status === 401 || r.status === 403 ? "El token no tiene acceso al repositorio." : `Error ${r.status} al leer la encuesta`);
  }
  if (!pendientes.length) { estado.encuesta = doc; return 0; }

  // 2. Aplicar los votos pendientes (un voto por noticia; cambiarlo sustituye al anterior)
  for (const [id, v] of pendientes) {
    if (v.signo) doc.votos[id] = { medio: v.medio, signo: v.signo, fecha: v.fecha };
    else delete doc.votos[id];
  }
  doc.medios = recuento(doc.votos);
  doc.signos = Object.fromEntries(Object.entries(doc.medios).map(([m, c]) => [m, signoPorVotos(c.izquierda, c.derecha)]));
  doc.regla = `${Math.round(REGLA_SIGNO.umbral * 100)} % de al menos ${REGLA_SIGNO.minVotos} votos; si no, neutral`;
  doc.actualizado = new Date().toISOString();

  // 3. Escribir
  const w = await fetch(url, {
    method: "PUT", headers: { ...cab, "Content-Type": "application/json" },
    body: JSON.stringify({ message: `Encuesta: ${pendientes.length} voto(s)`, content: utf8aBase64(JSON.stringify(doc, null, 1)), sha, branch: rama }),
  });
  if (w.status === 409 && intentos > 1) return sincronizarVotos(intentos - 1); // otro cambio a la vez
  if (!w.ok) {
    throw new Error(w.status === 403 || w.status === 404
      ? "El token no tiene permiso de escritura (Contents: Read and write)." : `Error ${w.status} al guardar la encuesta`);
  }
  for (const [id, v] of pendientes) {
    if (v.signo) estado.votos[id] = { ...v, sync: true }; else delete estado.votos[id];
  }
  guardarLocal(CLAVE_VOTOS, estado.votos);
  estado.encuesta = doc;
  return pendientes.length;
}

// ------------------------------------------------------- líneas editoriales
function signoPorVotos(iz, de) {
  const total = iz + de;
  if (total < REGLA_SIGNO.minVotos) return "neutral";
  if (iz / total >= REGLA_SIGNO.umbral) return "izquierda";
  if (de / total >= REGLA_SIGNO.umbral) return "derecha";
  return "neutral";
}
// Votos del repositorio con los de este móvil aún sin guardar encima
function votosCombinados() {
  const votos = { ...(estado.encuesta?.votos || {}) };
  for (const [id, v] of Object.entries(estado.votos)) {
    if (v.signo) votos[id] = v; else delete votos[id];
  }
  return votos;
}
function lineaDe(doc, medio) {
  const info = doc.medios?.[medio] || {};
  const l = String(info.linea || "").trim();
  if (info.linea_fuente === "manual" && l) return l;
  if (estado.encuesta) {            // cálculo al momento con la encuesta más reciente
    const c = recuento(votosCombinados())[medio] || { izquierda: 0, derecha: 0 };
    return signoPorVotos(c.izquierda, c.derecha);
  }
  return !l || l.toLowerCase() === "pendiente" ? "neutral" : l;
}
function coloresLineas(doc) {
  const mapa = { ...COLORES_SIGNO };
  const otras = [...new Set(Object.keys(doc.medios || {}).map((m) => lineaDe(doc, m)))].filter((l) => !mapa[l]).sort();
  otras.forEach((l, i) => { mapa[l] = PALETA_LINEAS[i % PALETA_LINEAS.length]; });
  return mapa;
}
function cobertura(doc, medios) {
  const colores = coloresLineas(doc);
  const cuenta = {};
  medios.forEach((m) => { const l = lineaDe(doc, m) || "sin asignar"; cuenta[l] = (cuenta[l] || 0) + 1; });
  return Object.entries(cuenta)
    .sort((a, b) => (a[0] === "sin asignar") - (b[0] === "sin asignar") || b[1] - a[1])
    .map(([linea, n]) => ({ linea, n, color: colores[linea] || COLOR_PENDIENTE }));
}

// ------------------------------------------------------------ filtrado
function historiasVisibles(doc) {
  const ocultos = new Set(estado.ajustes.ocultos);
  const q = normalizar(estado.busqueda);
  const res = [];
  for (const h of doc.historias || []) {
    const noticias = h.noticias.filter((n) => !ocultos.has(n.medio));
    if (!noticias.length) continue;
    const medios = [...new Set(noticias.map((n) => n.medio))];
    if (estado.ajustes.soloVarios && medios.length < 2) continue;
    if (estado.filtro !== "Todas" && !(h.etiquetas || []).includes(estado.filtro)) continue;
    if (q && !noticias.some((n) => normalizar(`${n.titular} ${n.resumen}`).includes(q))) continue;
    res.push({ ...h, noticias, medios, n_medios: medios.length });
  }
  return res;
}

// ------------------------------------------------------------- vistas
const vista = () => $("#vista");

function pintarChips(mostrar) {
  const chips = $("#chips");
  chips.hidden = !mostrar;
  if (!mostrar) return;
  chips.innerHTML = ["Todas", ...AMBITOS, ...TEMAS]
    .map((c) => `<button class="chip" aria-pressed="${c === estado.filtro}" data-filtro="${esc(c)}">${esc(c)}</button>`)
    .join("");
}

function pendientesHistoria(h) {
  if (!estado.ajustes.ocultarFuentes) return "";
  const votadas = h.noticias.filter((n) => estado.votos[n.id]?.signo).length;
  return votadas ? `<span class="pastilla">${votadas}/${h.noticias.length} votadas</span>` : "";
}

function tarjetaHistoria(doc, h, destacada) {
  const nombres = h.medios.map((m) => doc.medios?.[m]?.nombre || m);
  const lista = nombres.length > 3 ? `${nombres.slice(0, 3).join(", ")} y ${nombres.length - 3} más` : nombres.join(", ");
  const barra = cobertura(doc, h.medios).map((c) => `<i style="width:${(100 * c.n) / h.medios.length}%;background:${c.color}"></i>`).join("");
  const img = destacada && estado.ajustes.imagenes && urlSegura(h.imagen)
    ? `<img class="imagen" src="${esc(urlSegura(h.imagen))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
  return `<button class="historia${destacada ? " destacada" : ""}" data-ir="#/historia/${esc(doc.fecha)}/${esc(h.id)}">
    ${img}
    <div class="etiquetas">${(h.etiquetas || []).map((e) => `<span>${esc(e)}</span>`).join("")}</div>
    <h2 class="titular">${esc(h.titular)}</h2>
    ${h.resumen ? `<p class="resumen">${esc(h.resumen)}</p>` : ""}
    <div class="pie">
      ${estado.ajustes.ocultarFuentes ? "" : `<span class="cobertura-mini" aria-hidden="true">${barra}</span>`}
      <span><strong>${h.n_medios}</strong> ${h.n_medios === 1 ? "medio" : "medios"}</span>
      <span>· ${hora(h.ultima)}</span>
      ${pendientesHistoria(h)}
      ${estado.ajustes.ocultarFuentes ? "" : `<span class="medios-lista">${esc(lista)}</span>`}
    </div>
  </button>`;
}

async function vistaDia(fecha) {
  pintarChips(true);
  if (!estado.ajustes.modo) return vistaBienvenida();
  vista().innerHTML = '<div class="cargando"></div><div class="cargando"></div><div class="cargando"></div>';
  try {
    const indice = await cargarIndice();
    if (!indice.dias?.length) throw new Error("Todavía no hay ningún día guardado. Ejecuta la tarea programada una vez.");
    estado.fecha = fecha || indice.dias[0].fecha;
    const doc = await cargarDia(estado.fecha);
    $("#fechaActual").textContent = nombreDia(estado.fecha);
    const hs = historiasVisibles(doc);
    const varias = hs.filter((h) => h.n_medios > 1).length;
    vista().innerHTML = `
      ${estado.ajustes.modo === "demo" ? '<div class="aviso">Datos de demostración inventados. Configura tu repositorio en Ajustes.</div>' : ""}
      ${estado.desdeCache ? '<div class="aviso">Sin conexión: se muestra la última copia guardada.</div>' : ""}
      <div class="filtro-fila">
        <span>${hs.length} historias · ${varias} con varios medios · act. ${hora(doc.generado)}</span>
        <button class="icono" data-accion="recargar" aria-label="Actualizar">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>
        </button>
      </div>
      ${hs.length ? hs.map((h, i) => tarjetaHistoria(doc, h, i === 0 && !estado.busqueda)).join("")
        : `<div class="vacio"><h2>Nada por aquí</h2><p>No hay historias con este filtro.</p></div>`}`;
  } catch (e) {
    vistaError(e);
  }
}

async function vistaHistoria(fecha, id, mantenerScroll = false) {
  pintarChips(false);
  const y = window.scrollY;
  if (!mantenerScroll) vista().innerHTML = '<div class="cargando"></div>';
  try {
    const doc = await cargarDia(fecha);
    const h = (doc.historias || []).find((x) => x.id === id);
    if (!h) throw new Error("Esta historia ya no existe (el día se ha reagrupado). Vuelve a la lista.");
    const ocultos = new Set(estado.ajustes.ocultos);
    // Orden por hora de publicación: no agrupa por línea para no dar pistas
    const noticias = h.noticias.filter((n) => !ocultos.has(n.medio)).sort((a, b) => a.publicado.localeCompare(b.publicado));
    const medios = [...new Set(noticias.map((n) => n.medio))];
    const colores = coloresLineas(doc);
    const algunaOculta = noticias.some((n) => fuenteOculta(n.id));
    const cob = cobertura(doc, medios);
    const paises = [...new Set(medios.map((m) => doc.medios?.[m]?.pais).filter(Boolean))];

    vista().innerHTML = `
      <article class="detalle" data-fecha="${esc(fecha)}" data-historia="${esc(id)}">
        <button class="volver" data-accion="volver">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg> ${esc(nombreDia(fecha))}
        </button>
        <div class="etiquetas">${(h.etiquetas || []).map((e) => `<span>${esc(e)}</span>`).join("")}</div>
        <h1>${esc(h.titular)}</h1>
        <div class="datos">${medios.length} ${medios.length === 1 ? "medio" : "medios"}${algunaOculta ? "" : ` · ${esc(paises.join(", "))}`} · de ${hora(h.primera)} a ${hora(h.ultima)}</div>

        ${algunaOculta ? `
          <div class="aviso-ciego">
            <span>Las fuentes están ocultas. Lee cada versión y, si quieres, indica qué signo político le atribuyes antes de revelarla.</span>
            <button class="boton secundario pequeno" data-accion="revelar-todas">Revelar todas</button>
          </div>` : `
          <div class="seccion-titulo">Cobertura por línea editorial</div>
          <div class="barra-cobertura">${cob.map((c) => `<i style="width:${(100 * c.n) / medios.length}%;background:${c.color}"></i>`).join("")}</div>
          <div class="leyenda">${cob.map((c) => `<span><b style="background:${c.color}"></b>${esc(c.linea)} (${c.n})</span>`).join("")}</div>`}

        <div class="seccion-titulo">Cómo lo cuenta cada medio</div>
        ${noticias.map((n, i) => versionHTML(doc, n, i, colores)).join("")}
      </article>`;
    window.scrollTo(0, mantenerScroll ? y : 0);
  } catch (e) {
    vistaError(e);
  }
}

function textoCompletoHTML(n) {
  const abierto = estado.abiertos.has(n.id);
  if (!n.texto) {
    const motivo = { pago: "Artículo de pago: solo se guarda el resumen.", robots: "El periódico no permite descargar este artículo.",
      corto: "No se pudo extraer el texto del artículo.", error: "No se pudo descargar el artículo." }[n.texto_estado]
      || "El texto completo se descargará en la próxima actualización.";
    return `<p class="sin-texto">${esc(motivo)}</p>`;
  }
  const t = estado.textos[n.id];
  const cuerpo = !abierto ? "" : t === undefined ? '<p class="cargando-texto">Cargando…</p>'
    : t === null ? '<p class="sin-texto">No se pudo cargar el texto. Inténtalo de nuevo con conexión.</p>'
    : `<div class="texto-completo">${t.split(/\n+/).filter(Boolean).map((p) => `<p>${esc(p)}</p>`).join("")}</div>`;
  return `${cuerpo}<button class="desplegar" data-texto="${esc(n.id)}" aria-expanded="${abierto}">
    ${abierto ? "Ocultar texto completo" : "Leer la noticia completa"}</button>`;
}

async function abrirTexto(n, repintar) {
  if (estado.abiertos.has(n.id)) { estado.abiertos.delete(n.id); repintar(); return; }
  estado.abiertos.add(n.id);
  if (estado.textos[n.id]) { repintar(); return; }
  delete estado.textos[n.id];
  repintar();
  try { estado.textos[n.id] = (await obtener(n.texto)).texto || null; }
  catch { estado.textos[n.id] = null; }
  repintar();
}

function versionHTML(doc, n, i, colores) {
  const url = urlSegura(n.url);
  const voto = estado.votos[n.id]?.signo;
  if (fuenteOculta(n.id)) {
    return `<section class="version oculta" data-noticia="${esc(n.id)}">
      <div class="version-cab">
        <span class="version-medio">Versión ${i + 1}</span>
        <span class="version-meta">${hora(n.publicado)}</span>
        ${n.tema === "Opinión" ? '<span class="pastilla">Opinión</span>' : ""}
      </div>
      <h3>${esc(n.titular)}</h3>
      ${n.resumen ? `<p>${esc(n.resumen)}</p>` : ""}
      ${textoCompletoHTML(n)}
      <div class="encuesta" role="group" aria-label="Signo político que atribuyes a esta versión">
        <span class="encuesta-pregunta">¿Qué signo le atribuyes?</span>
        ${Object.entries(SIGNOS).map(([k, txt]) =>
          `<button class="voto voto-${k}" data-votar="${k}" aria-pressed="${voto === k}">${txt}</button>`).join("")}
      </div>
      <div class="acciones">
        <button class="revelar" data-revelar="${esc(n.id)}">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>
          Revelar fuente</button>
        ${url ? `<a class="leer secundario" data-leer="${esc(n.id)}" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Leer el original (revela la fuente) ↗</a>` : ""}
      </div>
    </section>`;
  }
  const m = doc.medios?.[n.medio] || {};
  const linea = lineaDe(doc, n.medio);
  return `<section class="version" style="--color-linea:${linea ? colores[linea] : COLOR_PENDIENTE}">
    <div class="version-cab">
      <span class="version-medio">${esc(m.nombre || n.medio)}</span>
      <span class="version-meta">${esc(m.pais || "")} · ${hora(n.publicado)}</span>
      <span class="pastilla" style="color:${colores[linea] || COLOR_PENDIENTE}">${esc(linea)}${doc.medios?.[n.medio]?.linea_fuente === "manual" ? "" : " · encuesta"}</span>
      ${n.tema === "Opinión" ? '<span class="pastilla">Opinión</span>' : ""}
    </div>
    <h3>${esc(n.titular)}</h3>
    ${n.resumen ? `<p>${esc(n.resumen)}</p>` : ""}
    ${textoCompletoHTML(n)}
    ${estado.ajustes.ocultarFuentes ? `<div class="voto-final">${voto ? `Tu voto antes de revelar: <strong>${SIGNOS[voto]}</strong>` : "Sin voto antes de revelar"}</div>` : ""}
    ${url ? `<a class="leer" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Leer en ${esc(m.nombre || n.medio)} ↗</a>` : ""}
  </section>`;
}

async function vistaDias() {
  pintarChips(false);
  if (!estado.ajustes.modo) return vistaBienvenida();
  vista().innerHTML = '<div class="cargando"></div>';
  try {
    const indice = await cargarIndice(true);
    vista().innerHTML = `<h2 class="titulo-vista">Hemeroteca</h2>
      <div class="lista">${indice.dias.map((d) => `
        <button data-ir="#/dia/${esc(d.fecha)}">
          <span><span class="dia-nombre">${esc(nombreDia(d.fecha) === "Hoy" || nombreDia(d.fecha) === "Ayer" ? `${nombreDia(d.fecha)}, ${fmtDiaCorto.format(diaFecha(d.fecha))}` : nombreDia(d.fecha))}</span><br>
          <small>${d.historias} historias · ${d.noticias} noticias</small></span>
          <small>${d.fecha.slice(0, 4)}</small>
        </button>`).join("")}</div>`;
  } catch (e) {
    vistaError(e);
  }
}

function vistaBienvenida() {
  pintarChips(false);
  $("#fechaActual").textContent = "";
  vista().innerHTML = `<div class="vacio">
    <h2>Bienvenido a Plural</h2>
    <p>Las noticias del día, agrupadas por historia, para comparar cómo las cuenta cada periódico.</p>
    <p>Para empezar, conecta el repositorio donde se guardan los feeds diarios.</p>
    <div class="fila-botones" style="justify-content:center">
      <button class="boton" data-ir="#/ajustes">Configurar</button>
      <button class="boton secundario" data-accion="demo">Ver demostración</button>
    </div></div>`;
}

function vistaError(e) {
  vista().innerHTML = `<div class="vacio"><h2>No se pudieron cargar las noticias</h2>
    <p>${esc(e.message)}</p>
    <div class="fila-botones" style="justify-content:center">
      <button class="boton" data-accion="recargar">Reintentar</button>
      <button class="boton secundario" data-ir="#/ajustes">Ajustes</button>
    </div></div>`;
}

async function vistaAjustes() {
  pintarChips(false);
  const a = estado.ajustes;
  const doc = estado.fecha && estado.docs[estado.fecha];
  vista().innerHTML = `
    <h2 class="titulo-vista">Ajustes</h2>

    <div class="seccion-titulo">Origen de los datos</div>
    <form id="formOrigen">
      <label class="campo"><span>Tipo</span>
        <select name="modo">
          <option value="github" ${a.modo === "github" ? "selected" : ""}>Repositorio de GitHub (privado o público)</option>
          <option value="url" ${a.modo === "url" ? "selected" : ""}>Dirección web (carpeta data publicada)</option>
          <option value="demo" ${a.modo === "demo" ? "selected" : ""}>Demostración</option>
        </select></label>
      <div data-modo="github">
        <label class="campo"><span>Repositorio</span><input name="repo" placeholder="usuario/noticias" value="${esc(a.repo)}" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
        <label class="campo"><span>Rama</span><input name="rama" value="${esc(a.rama || "main")}" autocapitalize="off"></label>
        <label class="campo"><span>Token de acceso (solo lectura)</span><input name="token" type="password" value="${esc(a.token)}" autocomplete="off" placeholder="github_pat_…"></label>
        <p class="ayuda">Se guarda solo en este dispositivo. Crea un token "fine-grained" solo para este repositorio con permiso Contents: <em>Read and write</em> (la escritura es para guardar la encuesta; con <em>Read-only</em> la app funciona pero los votos se quedan en el móvil).</p>
      </div>
      <div data-modo="url">
        <label class="campo"><span>Dirección de la carpeta data</span><input name="urlBase" placeholder="https://…/data" value="${esc(a.urlBase)}" autocapitalize="off"></label>
      </div>
      <div class="fila-botones"><button class="boton" type="submit">Guardar y probar</button></div>
      <div class="mensaje" id="msgOrigen" role="status"></div>
    </form>

    <div class="seccion-titulo">Preferencias</div>
    <div class="lista">
      <label class="medio-fila"><span>Ocultar la fuente de cada noticia hasta revelarla<br><small>La encuesta de signo político solo está disponible con las fuentes ocultas.</small></span><input type="checkbox" data-pref="ocultarFuentes" ${a.ocultarFuentes ? "checked" : ""}></label>
      <label class="medio-fila"><span>Solo historias con varios medios</span><input type="checkbox" data-pref="soloVarios" ${a.soloVarios ? "checked" : ""}></label>
      <label class="medio-fila"><span>Mostrar imagen en la historia principal</span><input type="checkbox" data-pref="imagenes" ${a.imagenes ? "checked" : ""}></label>
    </div>

    <div class="seccion-titulo">Medios</div>
    ${doc ? `<div class="lista">${Object.entries(doc.medios || {}).map(([id, m]) => `
      <label class="medio-fila"><span>${esc(m.nombre)}<br><small>${esc(m.pais)} · ${esc(lineaDe(doc, id))}</small></span>
      <input type="checkbox" data-medio="${esc(id)}" ${a.ocultos.includes(id) ? "" : "checked"}></label>`).join("")}</div>`
      : '<p class="ayuda">Abre primero un día para ver la lista de medios.</p>'}

    <div class="seccion-titulo">Encuesta de signo político</div>
    <div id="encuesta"></div>

    <div class="seccion-titulo">Estado de las fuentes</div>
    <div id="estadoFuentes"><p class="ayuda">${a.modo ? "Cargando…" : "Configura el origen de datos."}</p></div>

    <div class="seccion-titulo">Instalar en el móvil</div>
    <p class="ayuda" style="margin:0 0 6px"><strong>Android (Chrome):</strong> menú ⋮ → Instalar aplicación.<br>
    <strong>iPhone (Safari):</strong> botón Compartir → Añadir a pantalla de inicio.</p>

    <div class="seccion-titulo">Datos guardados</div>
    <div class="fila-botones"><button class="boton secundario" data-accion="borrar">Borrar copia sin conexión</button></div>
    <p class="ayuda" style="margin-top:24px">Las noticias de pago se leen en la web del periódico con tu propia suscripción. Plural solo guarda el titular y la entradilla que cada medio publica en su RSS.</p>`;

  const form = $("#formOrigen");
  const actualizarCampos = () => {
    const modo = form.modo.value;
    form.querySelectorAll("[data-modo]").forEach((d) => { d.hidden = d.dataset.modo !== modo; });
  };
  form.modo.addEventListener("change", actualizarCampos);
  actualizarCampos();
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = $("#msgOrigen");
    Object.assign(estado.ajustes, {
      modo: form.modo.value, repo: form.repo.value.trim(), rama: form.rama.value.trim() || "main",
      token: form.token.value.trim(), urlBase: form.urlBase.value.trim(),
    });
    if (estado.ajustes.modo === "github" && !/^[\w.-]+\/[\w.-]+$/.test(estado.ajustes.repo.replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, ""))) {
      msg.className = "mensaje error"; msg.textContent = "Escribe el repositorio como usuario/nombre."; return;
    }
    if (estado.ajustes.modo === "url" && !urlSegura(estado.ajustes.urlBase)) {
      msg.className = "mensaje error"; msg.textContent = "Escribe una dirección que empiece por https://"; return;
    }
    guardarAjustes();
    estado.indice = null; estado.docs = {}; estado.encuesta = null; estado.msgEncuesta = "";
    msg.className = "mensaje"; msg.textContent = "Probando…";
    try {
      const indice = await cargarIndice(true);
      msg.className = "mensaje ok";
      msg.textContent = `Conectado: ${indice.dias.length} ${indice.dias.length === 1 ? "día guardado" : "días guardados"}.`;
      pintarEstado();
    } catch (e) {
      msg.className = "mensaje error"; msg.textContent = e.message;
    }
  });
  vista().querySelectorAll("[data-pref]").forEach((c) => c.addEventListener("change", () => {
    estado.ajustes[c.dataset.pref] = c.checked; guardarAjustes();
  }));
  vista().querySelectorAll("[data-medio]").forEach((c) => c.addEventListener("change", () => {
    const set = new Set(estado.ajustes.ocultos);
    if (c.checked) set.delete(c.dataset.medio); else set.add(c.dataset.medio);
    estado.ajustes.ocultos = [...set]; guardarAjustes();
  }));
  if (a.modo) pintarEstado();
  pintarEncuesta();
  if (puedeGuardarVotos() && !estado.encuesta) {
    sincronizarVotos().then(pintarEncuesta).catch((e) => { estado.msgEncuesta = e.message; estado.msgEncuestaError = true; pintarEncuesta(); });
  }
}

function pintarEncuesta() {
  const caja = $("#encuesta");
  if (!caja) return;
  const tabla = recuento(votosCombinados());
  const nombres = {};
  Object.values(estado.docs).forEach((d) => Object.entries(d.medios || {}).forEach(([k, m]) => { nombres[k] = m.nombre; }));
  Object.keys(nombres).forEach((m) => { tabla[m] ??= { izquierda: 0, derecha: 0 }; });
  const filas = Object.entries(tabla).sort((x, y) => (y[1].izquierda + y[1].derecha) - (x[1].izquierda + x[1].derecha)
    || (nombres[x[0]] || x[0]).localeCompare(nombres[y[0]] || y[0]));
  const pend = votosPendientes().length;
  const pct = Math.round(REGLA_SIGNO.umbral * 100);
  caja.innerHTML = `
    <p class="ayuda" style="margin:0 0 8px">Un medio es <strong>izquierda</strong> o <strong>derecha</strong> cuando ese signo
      reúne al menos el ${pct} % de los votos y hay al menos ${REGLA_SIGNO.minVotos} votos. Si no, es <strong>neutral</strong>.</p>
    ${filas.length ? `<div class="lista">${filas.map(([m, c]) => {
      const total = c.izquierda + c.derecha;
      const s = signoPorVotos(c.izquierda, c.derecha);
      const faltan = REGLA_SIGNO.minVotos - total;
      const detalle = faltan > 0 ? `faltan ${faltan} votos para clasificar`
        : `izq. ${Math.round((100 * c.izquierda) / total)} % · der. ${Math.round((100 * c.derecha) / total)} %`;
      return `<div><span><strong>${esc(nombres[m] || m)}</strong><br><small>${total} ${total === 1 ? "voto" : "votos"} · ${detalle}</small></span>
        <span class="resultado">
          <span class="signo-medio" style="color:${COLORES_SIGNO[s]}">${s}</span>
          <span class="barra-voto" aria-hidden="true"><i class="i" style="width:${total ? (100 * c.izquierda) / total : 0}%"></i><i class="d" style="width:${total ? (100 * c.derecha) / total : 0}%"></i></span>
          <small>Izq. ${c.izquierda} · Der. ${c.derecha}</small></span></div>`;
    }).join("")}</div>` : '<p class="ayuda" style="margin:0">Todavía no hay votos. Vota en cada noticia antes de revelar su fuente.</p>'}
    <p class="ayuda" style="margin:8px 0">${pend ? `${pend} voto(s) pendientes de guardar en el repositorio.` : "Todos los votos están guardados."}
      ${puedeGuardarVotos() ? `Se guardan en <code>${RUTA_ENCUESTA}</code>.` : "En este modo los votos solo se guardan en el móvil."}</p>
    ${puedeGuardarVotos() ? '<div class="fila-botones"><button class="boton secundario" data-accion="sincronizar">Sincronizar ahora</button></div>' : ""}
    <div class="mensaje ${estado.msgEncuestaError ? "error" : "ok"}" id="msgEncuesta" role="status">${esc(estado.msgEncuesta || "")}</div>`;
}

async function pintarEstado() {
  const caja = $("#estadoFuentes");
  if (!caja) return;
  try {
    const est = await obtener("estado.json");
    const malos = est.feeds.filter((f) => !f.ok);
    const sinNoticias = est.feeds.filter((f) => f.ok && f.noticias === 0);
    caja.innerHTML = `<p class="ayuda" style="margin:0 0 8px">Última ejecución: ${esc(new Date(est.generado).toLocaleString("es-ES"))}.
      <span class="estado-ok">${est.feeds.length - malos.length} feeds correctos</span>${malos.length ? ` · <span class="estado-error">${malos.length} con error</span>` : ""}${sinNoticias.length ? ` · ${sinNoticias.length} sin noticias recientes` : ""}.</p>
      ${malos.length ? `<div class="lista">${malos.map((f) => `<div><span><strong>${esc(f.medio)}</strong><br><span class="url-feed">${esc(f.url)}</span><br><small>${esc(f.error || "")}</small></span></div>`).join("")}</div>` : ""}`;
  } catch (e) {
    caja.innerHTML = `<p class="ayuda">${esc(e.message)}</p>`;
  }
}

// ------------------------------------------------------------ navegación
function router() {
  const partes = (location.hash || "#/").slice(2).split("/");
  document.querySelectorAll(".pestanas button").forEach((b) => b.removeAttribute("aria-current"));
  const marcar = (p) => document.querySelector(`[data-pestana="${p}"]`)?.setAttribute("aria-current", "page");
  $("#buscador").hidden = !estado.busqueda || !["", "dia"].includes(partes[0]);
  switch (partes[0]) {
    case "historia": marcar("hoy"); return vistaHistoria(partes[1], partes[2]);
    case "dia": marcar("hoy"); return vistaDia(partes[1]);
    case "dias": marcar("dias"); return vistaDias();
    case "ajustes": marcar("ajustes"); return vistaAjustes();
    default: marcar("hoy"); return vistaDia(null); // "#/" = el día más reciente
  }
}

document.addEventListener("click", async (ev) => {
  const ir = ev.target.closest("[data-ir]");
  if (ir) { ev.preventDefault(); if (location.hash === ir.dataset.ir) router(); else location.hash = ir.dataset.ir; return; }
  const chip = ev.target.closest("[data-filtro]");
  if (chip) { estado.filtro = chip.dataset.filtro; vistaDia(estado.fecha); chip.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }); return; }
  const art = ev.target.closest(".detalle");
  const repintar = () => art && vistaHistoria(art.dataset.fecha, art.dataset.historia, true);
  const noticiaDe = (idN) => {
    const h = estado.docs[art.dataset.fecha]?.historias.find((x) => x.id === art.dataset.historia);
    return h?.noticias.find((n) => n.id === idN);
  };
  const botonVoto = ev.target.closest("[data-votar]");
  if (botonVoto && art) {
    const n = noticiaDe(botonVoto.closest("[data-noticia]").dataset.noticia);
    if (n) { votar(n, botonVoto.dataset.votar); repintar(); }
    return;
  }
  const botonTexto = ev.target.closest("[data-texto]");
  if (botonTexto && art) {
    const n = noticiaDe(botonTexto.dataset.texto);
    if (n) abrirTexto(n, repintar);
    return;
  }
  const botonRevelar = ev.target.closest("[data-revelar]");
  if (botonRevelar) { revelar([botonRevelar.dataset.revelar]); repintar(); return; }
  const enlaceLeer = ev.target.closest("[data-leer]");
  if (enlaceLeer) { revelar([enlaceLeer.dataset.leer]); setTimeout(repintar, 300); return; } // el enlace se abre igualmente
  const acc = ev.target.closest("[data-accion]");
  if (!acc) return;
  switch (acc.dataset.accion) {
    case "recargar":
      estado.indice = null; delete estado.docs[estado.fecha]; router(); break;
    case "volver":
      if (history.length > 1) history.back(); else location.hash = `#/dia/${estado.fecha || ""}`; break;
    case "demo":
      estado.ajustes.modo = "demo"; guardarAjustes(); estado.indice = null; estado.docs = {}; location.hash = "#/"; router(); break;
    case "revelar-todas": {
      const h = estado.docs[art?.dataset.fecha]?.historias.find((x) => x.id === art.dataset.historia);
      if (h) { revelar(h.noticias.map((n) => n.id)); repintar(); }
      break;
    }
    case "sincronizar": {
      const msg = $("#msgEncuesta");
      if (msg) { msg.className = "mensaje"; msg.textContent = "Sincronizando…"; }
      try {
        const n = await sincronizarVotos();
        estado.msgEncuesta = n ? `Guardados ${n} voto(s) en el repositorio.` : "Todo al día.";
        estado.msgEncuestaError = false;
      } catch (e) { estado.msgEncuesta = e.message; estado.msgEncuestaError = true; }
      pintarEncuesta();
      break;
    }
    case "borrar":
      try { await caches.delete(CACHE_DATOS); } catch { /* nada */ }
      acc.textContent = "Copia borrada"; break;
  }
});

$("#botonBuscar").addEventListener("click", () => {
  const b = $("#buscador");
  b.hidden = !b.hidden;
  if (!b.hidden) $("#campoBuscar").focus();
  else if (estado.busqueda) { estado.busqueda = ""; $("#campoBuscar").value = ""; vistaDia(estado.fecha); }
});
$("#campoBuscar").addEventListener("input", (e) => {
  estado.busqueda = e.target.value;
  if (!/^#\/(dia\/|$)|^$/.test(location.hash) && location.hash !== "#/") location.hash = "#/";
  else vistaDia(estado.fecha);
});

window.addEventListener("hashchange", router);
document.addEventListener("visibilitychange", () => {
  // Al salir de la app, intenta guardar los votos pendientes
  if (document.visibilityState === "hidden" && votosPendientes().length) programarSincronizacion(0);
  // Al volver a la app tras un rato, recarga el día en curso
  if (document.visibilityState === "visible" && estado.fecha === hoyMadrid() && /^#\/?$/.test(location.hash || "#/")) {
    estado.indice = null; delete estado.docs[estado.fecha]; router();
  }
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
router();
// Lee la encuesta del repositorio (y envía los votos pendientes) para calcular el signo de cada medio
if (puedeGuardarVotos()) setTimeout(() => sincronizarVotos().catch(() => {}), 800);
