export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método no permitido" });
  }

  const { message, history = [] } = req.body || {};
  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "Falta la pregunta" });
  }

  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

  if (!GEMINI_API_KEY || !SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({
      error: `Faltan variables en Vercel: GEMINI=${Boolean(GEMINI_API_KEY)}, URL=${Boolean(SUPABASE_URL)}, KEY=${Boolean(SUPABASE_KEY)}`
    });
  }

  const supaHeaders = {
    apikey: SUPABASE_KEY,
    "Content-Type": "application/json",
  };
  if (SUPABASE_KEY.startsWith("eyJ")) {
    supaHeaders.Authorization = `Bearer ${SUPABASE_KEY}`;
  }

  try {
    const ultimosMensajes = history
      .filter((m) => m.role === "user")
      .slice(-2)
      .map((m) => m.text)
      .concat(message)
      .join(" ");

    // 1. Embedding (usa :embedContent)
    const embResp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "models/gemini-embedding-001",
          content: { parts: [{ text: ultimosMensajes.slice(0, 2000) }] },
          outputDimensionality: 768,
        }),
      }
    );
    const embData = await embResp.json();
    if (!embResp.ok || !embData?.embedding?.values) {
      return res.status(500).json({ error: `Error Embedding (${embResp.status}): ${JSON.stringify(embData)}` });
    }
    const queryEmbedding = embData.embedding.values;

    // 2. Búsqueda en Supabase
    const searchResp = await fetch(`${SUPABASE_URL}/rest/v1/rpc/buscar_tramites`, {
      method: "POST",
      headers: supaHeaders,
      body: JSON.stringify({ query_embedding: queryEmbedding, match_count: 4 }),
    });
    const tramites = await searchResp.json();
    if (!searchResp.ok) {
      return res.status(500).json({ error: `Error Supabase (${searchResp.status}): ${JSON.stringify(tramites)}` });
    }

    const contexto = (Array.isArray(tramites) ? tramites : [])
      .map(
        (t, i) =>
          `--- TRÁMITE ${i + 1}: ${t.titulo} (${t.categoria}) ---\nURL oficial: ${t.url}\nLinks disponibles: ${JSON.stringify(t.links_accion || [])}\nContenido:\n${t.contenido}`
      )
      .join("\n\n");

    const historialTexto = history
      .slice(-6)
      .map((m) => `${m.role === "user" ? "Vecino" : "Asistente"}: ${m.text}`)
      .join("\n");

    // 3. Respuesta con Gemini (usa :generateContent y gemini-3.5-flash-lite)
    const promptSistema = `Sos el asistente virtual ciudadano de la Municipalidad de la Ciudad de Corrientes.
Tu trabajo es guiar al vecino paso a paso de forma clara, amable y sencilla (usando voseo argentino) usando EXCLUSIVAMENTE la información de los trámites provistos abajo.

Reglas:
1. Si el trámite tiene distintas opciones (por ejemplo: primera vez vs. renovación, particular vs. comercial) y el vecino no aclaró su caso, dale una orientación breve y hacele 1 o 2 preguntas cortas para ser más específico.
2. Si la información provista NO responde la pregunta del vecino, poné "sin_respuesta": true y decile con honestidad que no tenés ese dato exacto cargado todavía, sugiriéndole revisar ciudaddecorrientes.gov.ar.
3. En "botones", incluí únicamente enlaces útiles (turnos, formularios, trámite online o página oficial del trámite) copiados TEXTUALMENTE de "URL oficial" o "Links disponibles". Nunca inventes URLs. Máximo 3 botones.

TRÁMITES ENCONTRADOS:
${contexto || "No se encontraron trámites relacionados."}

HISTORIAL RECIENTE:
${historialTexto || "Inicio de conversación."}

PREGUNTA ACTUAL DEL VECINO:
${message}`;

    const chatResp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: promptSistema }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                respuesta: { type: "STRING" },
                sin_respuesta: { type: "BOOLEAN" },
                botones: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      label: { type: "STRING" },
                      url: { type: "STRING" },
                    },
                    required: ["label", "url"],
                  },
                },
              },
              required: ["respuesta", "sin_respuesta", "botones"],
            },
          },
        }),
      }
    );

    const chatData = await chatResp.json();
    if (!chatResp.ok) {
      return res.status(500).json({ error: `Error Gemini Chat (${chatResp.status}): ${JSON.stringify(chatData)}` });
    }

    const rawText = chatData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { respuesta: rawText, sin_respuesta: false, botones: [] };
    }

    // 4. Guardar log
    let logId = null;
    try {
      const logResp = await fetch(`${SUPABASE_URL}/rest/v1/consultas_log`, {
        method: "POST",
        headers: { ...supaHeaders, Prefer: "return=representation" },
        body: JSON.stringify({
          pregunta: message,
          respuesta: parsed.respuesta || "",
          tramites_usados: (Array.isArray(tramites) ? tramites : []).map((t) => t.titulo),
          sin_respuesta: Boolean(parsed.sin_respuesta),
        }),
      });
      const logData = await logResp.json();
      if (Array.isArray(logData) && logData[0]) logId = logData[0].id;
    } catch {}

    return res.status(200).json({
      id: logId,
      respuesta: parsed.respuesta || "No pude procesar tu consulta. Probá reformularla.",
      botones: Array.isArray(parsed.botones) ? parsed.botones.slice(0, 3) : [],
    });
  } catch (err) {
    return res.status(500).json({ error: `Error inesperado: ${err.message}` });
  }
}
