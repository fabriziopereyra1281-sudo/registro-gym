// Repite la rutina completa de hoy con los mismos pesos/reps/RIR (y la
// misma cantidad de series, por ejercicio) de tu ultima sesion de cada
// ejercicio -- pensado para dispararse por voz (Siri) sin tener que sacar
// el telefono. Hace lo mismo que el boton "Repetir rutina completa" de la
// app (ver HoyTab/repeatFullRoutine en App.jsx), pero sin abrirla.
//
// No pisa ejercicios que ya tengan alguna serie cargada hoy (si ya cargaste
// algo a mano antes de pedirselo a Siri, ese ejercicio queda como esta).
// Ejercicios sin ninguna sesion anterior se saltean (nada que repetir).
//
// Vercel detecta sola cualquier archivo bajo /api como funcion serverless,
// accesible en /api/repeat-routine — no hace falta declararla en ningun
// lado.
//
// Como armar el Atajo en el iPhone (app Atajos / Shortcuts), para
// dispararlo con la voz:
//   1. Crear un atajo nuevo con la accion "Obtener contenido de URL" (Get
//      Contents of URL), metodo GET, a esta URL (reemplazando los <> por
//      tus valores reales):
//        https://TU-APP.vercel.app/api/repeat-routine?key=<REPEAT_ROUTINE_SECRET>&user_id=<tu ID, copiado desde "Más" en la app>
//   2. Tocar el nombre del atajo (arriba) → "Agregar frase de Siri" → grabar
//      algo como "Cargá mi rutina de hoy" o "Repetí mi entreno".
//   3. Listo: decir esa frase corre el atajo sin tocar la pantalla.
//
// Variables de entorno que necesita (Vercel → Project Settings → Environment Variables):
//   SUPABASE_SERVICE_ROLE_KEY  (obligatoria — la misma que ya usan coach-weekly/watch-import)
//   SUPABASE_URL               (si no está, usa VITE_SUPABASE_URL)
//   REPEAT_ROUTINE_SECRET      (obligatoria — clave que vos inventás; el
//     Atajo la manda como ?key=... en la URL. Sin ella configurada, la
//     funcion se niega a correr.)

import { createClient } from "@supabase/supabase-js";

const DAY_KEY_BY_WEEKDAY = { 1: "lun", 2: "mar", 3: "mie", 4: "jue", 5: "vie" };

function weekdayOfISO(iso) {
  // new Date("YYYY-MM-DD") se interpreta como medianoche UTC -- getUTCDay
  // (no getDay) para no depender de la zona horaria del servidor.
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

export default async function handler(req, res) {
  const secret = process.env.REPEAT_ROUTINE_SECRET;
  const providedKey = req.query?.key;
  if (!secret || providedKey !== secret) {
    // 401 generico: no distinguir "falta configurar" de "clave incorrecta".
    res.status(401).send("No autorizado.");
    return;
  }

  const userId = req.query?.user_id;
  if (!userId) {
    res.status(400).send("Falta user_id.");
    return;
  }

  // Sin fecha explicita, usa el dia de hoy en UTC -- igual que watch-import,
  // mejor pedirlo antes de las 21hs (ART) para que no haya cambiado de dia.
  const date = req.query?.date || new Date().toISOString().slice(0, 10);
  const dayKey = DAY_KEY_BY_WEEKDAY[weekdayOfISO(date)];
  if (!dayKey) {
    res.status(200).send("Hoy no tenés rutina programada (fin de semana).");
    return;
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("repeat-routine: faltan variables de entorno (SUPABASE_URL/VITE_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).");
    res.status(500).send("Faltan variables de entorno.");
    return;
  }
  const supabase = createClient(supabaseUrl, serviceKey);

  const { data: cfgRow, error: cfgError } = await supabase
    .from("configs").select("config").eq("user_id", userId).maybeSingle();
  if (cfgError) {
    res.status(500).send(`Error al leer la rutina: ${cfgError.message}`);
    return;
  }
  const exercises = cfgRow?.config?.[dayKey]?.exercises || [];
  if (exercises.length === 0) {
    res.status(200).send(`La rutina de ${dayKey} no tiene ejercicios cargados.`);
    return;
  }

  const { data: logs, error: logsError } = await supabase
    .from("workout_logs").select("*").eq("user_id", userId).lte("date", date).order("created_at", { ascending: true });
  if (logsError) {
    res.status(500).send(`Error al leer el historial: ${logsError.message}`);
    return;
  }

  const rowsToInsert = [];
  let skippedAlreadyLogged = 0, skippedNoHistory = 0;
  for (const ex of exercises) {
    const alreadyToday = (logs || []).some((l) => l.exercise_id === ex.id && l.date === date);
    if (alreadyToday) { skippedAlreadyLogged++; continue; }
    const prior = (logs || []).filter((l) => l.exercise_id === ex.id && l.date < date);
    if (prior.length === 0) { skippedNoHistory++; continue; }
    const maxDate = prior.reduce((m, l) => (l.date > m ? l.date : m), prior[0].date);
    const lastSession = prior.filter((l) => l.date === maxDate);
    for (const s of lastSession) {
      rowsToInsert.push({
        user_id: userId,
        date,
        day: dayKey,
        exercise_id: ex.id,
        exercise_name: ex.name,
        unilateral: s.unilateral,
        weight: s.weight,
        reps: s.reps,
        weight_r: s.weight_r,
        reps_r: s.reps_r,
        weight_l: s.weight_l,
        reps_l: s.reps_l,
        rir: s.rir,
        sets: 1,
      });
    }
  }

  if (rowsToInsert.length === 0) {
    res.status(200).send(
      `Nada para repetir: ${skippedAlreadyLogged} ejercicio(s) ya cargado(s) hoy, ${skippedNoHistory} sin sesión anterior.`
    );
    return;
  }

  const { error: insertError } = await supabase.from("workout_logs").insert(rowsToInsert);
  if (insertError) {
    res.status(500).send(`Error al guardar: ${insertError.message}`);
    return;
  }

  const exercisesCount = new Set(rowsToInsert.map((r) => r.exercise_id)).size;
  res.status(200).send(
    `OK: ${rowsToInsert.length} series cargadas en ${exercisesCount} ejercicio(s) (${dayKey}, ${date}).`
  );
}
