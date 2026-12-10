export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método no permitido" });
  }

  const { id, feedback } = req.body || {};
  if (!id || !["up", "down"].includes(feedback)) {
    return res.status(400).json({ error: "Datos inválidos" });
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

  await fetch(`${SUPABASE_URL}/rest/v1/consultas_log?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: supaHeaders,
    body: JSON.stringify({ feedback }),
  });

  return res.status(200).json({ ok: true });
}