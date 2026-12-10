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

  const supaHeaders = {
    apikey: SUPABASE_KEY,
    "Content-Type": "application/json",
  };
  if (SUPABASE_KEY.startsWith("eyJ")) {
    supaHeaders.Authorization = `Bearer ${SUPABASE_KEY}`;
  }

  try {
    // 1. Combinamos últimas preguntas del usuario para mantener contexto al buscar
    const ultimosMensajes = history
      .filter((m) => m.role === "user")
      .slice(-2)
      .map((m) => m.text)
      .concat(message)
      .join(" ");

    // 2. Generar embedding de la consulta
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
    const queryEmbedding = embData.embedding.values;

    // 3. Buscar los 4 trámites más parecidos en Supabase
    const searchResp = await fetch(`${SUPABASE_URL}/rest/v1/rpc/buscar_tramites`, {
      method: "POST",
      headers: supaHeaders,
      body: JSON.stringify({ query_embedding: queryEmbedding, match_count: 4 }),
    });
    const tramites = await searchResp.json();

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

    // 4. Consultar a Gemini con respuesta estructurada en JSON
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
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent?key=${GEMINI_API_KEY}`,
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
    const rawText = chatData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const parsed = JSON.parse(rawText);

    // 5. Guardar en consultas_log para aprendizaje y mejora continua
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
    const logId = Array.isArray(logData) && logData[0] ? logData[0].id : null;

    return res.status(200).json({
      id: logId,
      respuesta: parsed.respuesta || "No pude procesar tu consulta. Probá reformularla.",
      botones: Array.isArray(parsed.botones) ? parsed.botones.slice(0, 3) : [],
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Error interno al consultar el asistente." });
  }
}