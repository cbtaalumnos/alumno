// ============================================================================
//  PORTAL DE ALUMNOS - CBTA No. 291
//  EDGE FUNCTION "servicio-social"
// ----------------------------------------------------------------------------
//  El trámite del servicio social se lleva en el PORTAL DOCENTE (registro,
//  observaciones y aprobaciones). Los PDF se guardan AQUÍ, en el bucket
//  privado "servicio_social", para no llenar el proyecto docente.
//
//  Dos tipos de llamada:
//
//  1) Del ALUMNO (con su token de sesión). El alumno sale SIEMPRE de la
//     sesión, nunca de lo que mande el navegador.
//       estado  → su trámite (pasos, documentos, observaciones, formatos)
//       subir   → entrega el PDF del paso que le toca
//       url     → enlace temporal a un PDF SUYO o a un formato
//       vistos  → marca sus avisos de servicio social como leídos
//       elegir  → elige lugar y programa (mientras el oficio no esté aprobado)
//
//     Papás y tutores (con { padre: true, token, alumno_id }) solo pueden
//     consultar: estado y url, y únicamente de un hijo vinculado a su celular.
//
//  2) Del PORTAL DOCENTE (con la llave secreta compartida, la misma que ya
//     usa la asistencia). Solo la usan Dirección y Vinculación, a través de
//     la función "servicio-social" del portal docente.
//       guardar { ruta, b64 }   url { ruta }   borrar { rutas }
// ============================================================================
import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const BUCKET = "servicio_social";
const MAX_B64 = 7_000_000; // ≈ 5 MB de PDF

const DOCENTE_URL = "https://ieuewchtibiuttrpcrsp.supabase.co";
const DOCENTE_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlldWV3Y2h0aWJpdXR0cnBjcnNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODYyODA3NjgsImV4cCI6MjEwMTg1Njc2OH0.BgvpAekMAByEB-RxDgRRRQIfHgGmG1YglM9fBAmyNkI";
// Mismos nombres que busca "portal-alumno" para la llave del portal docente
const NOMBRES_LLAVE = [
  "LLAVE_PORTAL_DOCENTE", "PORTAL_DOCENTE_LLAVE", "LLAVE_DOCENTE", "DOCENTE_LLAVE",
  "LLAVE_AVISOS", "AVISOS_LLAVE", "AVISO_LLAVE", "LLAVE_AVISO",
  "LLAVE_ASISTENCIA", "ASISTENCIA_LLAVE", "LLAVE_ENLACE", "LLAVE_PORTAL", "LLAVE",
];
function llaveDocente(): string | null {
  for (const n of NOMBRES_LLAVE) {
    const v = Deno.env.get(n);
    if (v && v.trim()) return v.trim();
  }
  return null;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const responder = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function sha256(texto: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
}
const iguales = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
};
const bytesDe = (b64: string) => {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
};
const rutaValida = (r: string) => /^[A-Za-z0-9_\-]+\/[A-Za-z0-9_\-]+\.pdf$/.test(r);

async function alumnoDeSesion(token: unknown) {
  if (!token) return null;
  const { data } = await db.from("sesiones").select("alumno_id, tipo, expira_en")
    .eq("token_hash", await sha256(String(token))).maybeSingle();
  if (!data || data.tipo !== "ALUMNO" || new Date(data.expira_en) < new Date()) return null;
  const { data: al } = await db.from("alumnos").select("id, matricula").eq("id", data.alumno_id).maybeSingle();
  return al?.matricula ? { id: al.id, matricula: String(al.matricula) } : null;
}

// Papá/tutor: misma validación que "portal-padres" (celular vinculado y
// hijo vinculado a ese celular; los alumnos dados de baja no se muestran)
async function alumnoDePadre(token: unknown, alumnoId: unknown) {
  if (!token || String(token).length < 20) return null;
  const { data: t } = await db.from("tutores").select("id")
    .eq("token_hash", await sha256(String(token))).maybeSingle();
  if (!t) return null;
  const id = Number(alumnoId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const { data: v } = await db.from("tutor_alumno").select("id")
    .eq("tutor_id", t.id).eq("alumno_id", id).maybeSingle();
  if (!v) return null;
  const { data: al } = await db.from("alumnos").select("id, matricula, estatus").eq("id", id).maybeSingle();
  const est = String(al?.estatus ?? "");
  if (!al?.matricula || est.startsWith("BAJA") || est === "EGRESADO") return null;
  return { id: al.id, matricula: String(al.matricula) };
}

async function rpcDocente(nombre: string, args: Record<string, unknown>) {
  const r = await fetch(`${DOCENTE_URL}/rest/v1/rpc/${nombre}`, {
    method: "POST",
    headers: { apikey: DOCENTE_ANON, Authorization: `Bearer ${DOCENTE_ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`El portal docente respondió ${r.status}.`);
  return r.status === 204 ? null : await r.json();
}

async function enlace(ruta: string) {
  const { data, error } = await db.storage.from(BUCKET).createSignedUrl(ruta, 300);
  if (error || !data) throw new Error("No se encontró el archivo.");
  return data.signedUrl;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const cuerpo = await req.json();
    const { accion } = cuerpo;
    const llave = llaveDocente();
    if (!llave) return responder({ ok: false, error: "Falta configurar la llave del portal docente." }, 500);

    // ================= Llamadas del PORTAL DOCENTE =================
    if (cuerpo.llave !== undefined) {
      if (typeof cuerpo.llave !== "string" || !iguales(cuerpo.llave, llave)) {
        return responder({ error: "Llave no válida." }, 403);
      }
      if (accion === "guardar") {
        const ruta = String(cuerpo.ruta || "");
        if (!rutaValida(ruta)) return responder({ error: "Ruta no válida." }, 400);
        const b64 = String(cuerpo.b64 || "");
        if (!b64 || b64.length > MAX_B64) return responder({ error: "El PDF está vacío o supera 5 MB." }, 400);
        const bytes = bytesDe(b64);
        if (String.fromCharCode(...bytes.slice(0, 4)) !== "%PDF") return responder({ error: "El archivo no es un PDF." }, 400);
        const { error } = await db.storage.from(BUCKET).upload(ruta, bytes, { contentType: "application/pdf", upsert: true });
        if (error) return responder({ error: `No se pudo guardar: ${error.message}` }, 500);
        return responder({ ok: true });
      }
      if (accion === "url") {
        const ruta = String(cuerpo.ruta || "");
        if (!rutaValida(ruta)) return responder({ error: "Ruta no válida." }, 400);
        return responder({ ok: true, url: await enlace(ruta) });
      }
      if (accion === "borrar") {
        const rutas = (Array.isArray(cuerpo.rutas) ? cuerpo.rutas : []).map(String).filter(rutaValida);
        if (rutas.length) {
          const { error } = await db.storage.from(BUCKET).remove(rutas);
          if (error) return responder({ error: error.message }, 500);
        }
        return responder({ ok: true, borrados: rutas.length });
      }
      return responder({ error: "Acción no reconocida." }, 400);
    }

    // ================= Llamadas del ALUMNO (o de su papá/tutor) =================
    const esPadre = cuerpo.padre === true;
    if (esPadre && !["estado", "url"].includes(accion)) {
      return responder({ ok: false, error: "Solo consulta." }, 403);
    }
    const alumno = esPadre
      ? await alumnoDePadre(cuerpo.token, cuerpo.alumno_id)
      : await alumnoDeSesion(cuerpo.token);
    // (al papá nunca se le responde 401: su portal lo tomaría como celular desvinculado)
    if (!alumno && esPadre) return responder({ ok: false, error: "No disponible." }, 403);
    if (!alumno) return responder({ ok: false, error: "Sesion expirada. Vuelve a entrar." }, 401);

    if (accion === "estado") {
      const r = await rpcDocente("ss_estado_alumno", { p_matricula: alumno.matricula, p_llave: llave });
      return responder({ ok: true, ...r });
    }

    if (accion === "subir") {
      const tipo = String(cuerpo.tipo || "");
      const numero = Number(cuerpo.numero || 0);
      const nombre = String(cuerpo.nombre_archivo || "documento.pdf").slice(0, 150);
      const b64 = String(cuerpo.b64 || "");
      if (!/^[a-z_]+$/.test(tipo)) return responder({ ok: false, error: "Documento no válido." }, 400);
      if (!b64) return responder({ ok: false, error: "El archivo llegó vacío." }, 400);
      if (b64.length > MAX_B64) return responder({ ok: false, error: "El PDF supera 5 MB. Redúcelo e inténtalo de nuevo." }, 400);
      const bytes = bytesDe(b64);
      if (String.fromCharCode(...bytes.slice(0, 4)) !== "%PDF") return responder({ ok: false, error: "Solo se aceptan archivos PDF." }, 400);

      // ¿Le toca este documento? (lo decide el portal docente)
      const est = await rpcDocente("ss_estado_alumno", { p_matricula: alumno.matricula, p_llave: llave });
      const paso = est?.paso_actual;
      if (!est?.inscrito) return responder({ ok: false, error: "No estás inscrito en servicio social." }, 400);
      if (!paso || paso.quien !== "alumno" || paso.tipo !== tipo || Number(paso.numero) !== numero) {
        return responder({ ok: false, error: "Ese documento todavía no corresponde. Sigue el orden del trámite." }, 400);
      }

      const ruta = `${alumno.matricula}/${tipo}${numero ? "_" + numero : ""}_${Date.now()}.pdf`;
      const { error: eSub } = await db.storage.from(BUCKET).upload(ruta, bytes, { contentType: "application/pdf" });
      if (eSub) return responder({ ok: false, error: `No se pudo guardar: ${eSub.message}` }, 500);

      try {
        const r = await rpcDocente("ss_registrar_entrega", {
          p_matricula: alumno.matricula, p_llave: llave, p_tipo: tipo, p_numero: numero, p_ruta: ruta, p_nombre: nombre,
        });
        if (!r?.ok) {
          await db.storage.from(BUCKET).remove([ruta]);
          return responder({ ok: false, error: r?.error || "No se pudo registrar la entrega." }, 400);
        }
      } catch (e) {
        await db.storage.from(BUCKET).remove([ruta]);   // no dejar el archivo huérfano
        throw e;
      }
      return responder({ ok: true });
    }

    if (accion === "url") {
      const ruta = String(cuerpo.ruta || "");
      if (!rutaValida(ruta)) return responder({ ok: false, error: "Ruta no válida." }, 400);
      // Solo sus propios documentos o los formatos generales
      if (!ruta.startsWith(alumno.matricula + "/") && !ruta.startsWith("formatos/")) {
        return responder({ ok: false, error: "No tienes acceso a ese archivo." }, 403);
      }
      return responder({ ok: true, url: await enlace(ruta) });
    }

    if (accion === "elegir") {
      const r = await rpcDocente("ss_elegir_destino", {
        p_matricula: alumno.matricula, p_llave: llave,
        p_lugar: String(cuerpo.lugar || ""), p_lugar_otro: String(cuerpo.lugar_otro || "").slice(0, 120),
        p_programa: String(cuerpo.programa || ""),
      });
      if (!r?.ok) return responder({ ok: false, error: r?.error || "No se pudo guardar." }, 400);
      return responder({ ok: true });
    }

    if (accion === "vistos") {
      await rpcDocente("ss_avisos_vistos", { p_matricula: alumno.matricula, p_llave: llave });
      return responder({ ok: true });
    }

    return responder({ ok: false, error: "Acción no reconocida." }, 400);
  } catch (e) {
    return responder({ ok: false, error: (e as Error).message || "Error inesperado." }, 500);
  }
});
