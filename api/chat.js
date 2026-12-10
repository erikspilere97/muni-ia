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

    // 1. Embedding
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

    // 3. Respuesta detallada con Gemini
    const promptSistema = `Sos el asistente virtual ciudadano de la Municipalidad de la Ciudad de Corrientes.
Tu trabajo es dar SIEMPRE una guía detallada, clara y completa paso a paso (usando voseo argentino) usando EXCLUSIVAMENTE la información de los trámites provistos abajo.

Estructura obligatoria de "respuesta" (usá saltos de línea para que sea fácil de leer en el celular):
1. Breve introducción (1 o 2 líneas diciendo si el trámite es online, presencial o mixto).
2. 📋 Requisitos: listá TODOS los documentos o condiciones que figuran en el trámite (con guiones "- ").
3. 🪜 Paso a paso: enumerá en orden (1., 2., 3...) qué tiene que hacer el vecino desde el inicio hasta terminar el trámite.
4. 📍 Dónde, horarios y costos: incluí direcciones, horarios, plazos o tasas si aparecen en la información.
5. Si el trámite tiene variantes (ej. primera vez vs. renovación, particular vs. comercial) y el vecino no aclaró su caso, agregá al final una pregunta corta para afinar su caso particular, pero SIN omitir la guía detallada arriba.

Reglas:
- Nunca inventes requisitos, direcciones, precios ni enlaces que no estén en el texto.
- Si el enlace de turno lleva al Turnero general, indicá claramente en el paso a paso qué sección y opción de la lista tiene que elegir el vecino al abrirlo (según el área del trámite).
- Si la información provista NO corresponde a la consulta (por ejemplo, trámites nacionales como pasaporte o DNI), poné el campo JSON sin_respuesta en true (NUNCA escribas la palabra "sin_respuesta" dentro del texto de "respuesta") y aclarale amablemente que ese trámite no corresponde a la Municipalidad de la Ciudad de Corrientes.
- En "botones", incluí únicamente enlaces útiles (turnos, formularios, trámite online o página oficial del trámite) copiados TEXTUALMENTE de "URL oficial" o "Links disponibles". Máximo 3 botones.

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

    if (parsed.respuesta) {
      parsed.respuesta = parsed.respuesta.replace(/sin_respuesta:\s*(true|false)\s*/gi, "").trim();
    }

    // 4. Guardar log para aprendizaje continuo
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

    // 5. Filtrar enlaces rotos (404 / 410) de la web municipal
    const botonesBrutos = Array.isArray(parsed.botones) ? parsed.botones.slice(0, 3) : [];
    const botonesValidos = (
      await Promise.all(
        botonesBrutos.map(async (b) => {
          if (!b?.url || !b.url.startsWith("http")) return null;
          try {
            const check = await fetch(b.url, {
              method: "HEAD",
              signal: AbortSignal.timeout(2500),
            });
            if (check.status === 404 || check.status === 410) return null;
            return b;
          } catch {
            return b;
          }
        })
      )
    ).filter(Boolean);

    return res.status(200).json({
      id: logId,
      respuesta: parsed.respuesta || "No pude procesar tu consulta. Probá reformularla.",
      botones: botonesValidos,
    });
  } catch (err) {
    return res.status(500).json({ error: `Error inesperado: ${err.message}` });
  }
}
