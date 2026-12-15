export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método no permitido" });
  }

  const { password } = req.body || {};
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

  if (!ADMIN_PASSWORD || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Contraseña incorrecta" });
  }

  const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

  const supaHeaders = {
    apikey: SUPABASE_KEY,
    "Content-Type": "application/json",
  };
  if (SUPABASE_KEY.startsWith("eyJ")) {
    supaHeaders.Authorization = `Bearer ${SUPABASE_KEY}`;
  }

  try {
    const resp = await fetch(
      `${SUPABASE_URL}/rest/v1/consultas_log?select=id,pregunta,tramites_usados,sin_respuesta,feedback,creado_en&order=creado_en.desc&limit=200`,
      { headers: supaHeaders }
    );
    const rows = await resp.json();
    if (!resp.ok || !Array.isArray(rows)) {
      return res.status(500).json({ error: "No se pudieron leer las métricas" });
    }

    const hoyArg = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    let hoy = 0, sinRespuesta = 0, likes = 0, dislikes = 0;
    const conteoTramites = {};

    rows.forEach((r) => {
      const fechaArg = new Date(new Date(r.creado_en).getTime() - 3 * 3600 * 1000).toISOString().slice(0, 10);
      if (fechaArg === hoyArg) hoy++;
      if (r.sin_respuesta) sinRespuesta++;
      if (r.feedback === "up") likes++;
      if (r.feedback === "down") dislikes++;

      if (Array.isArray(r.tramites_usados)) {
        r.tramites_usados.forEach((t) => {
          if (t && t !== "cache") {
            conteoTramites[t] = (conteoTramites[t] || 0) + 1;
          }
        });
      }
    });

    const topTramites = Object.entries(conteoTramites)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([nombre, cantidad]) => ({ nombre, cantidad }));

    const paraMejorar = rows
      .filter((r) => r.sin_respuesta || r.feedback === "down")
      .slice(0, 15);

    return res.status(200).json({
      resumen: {
        total: rows.length,
        hoy,
        sinRespuesta,
        likes,
        dislikes,
      },
      topTramites,
      paraMejorar,
      recientes: rows.slice(0, 20),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
