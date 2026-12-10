export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método no permitido" });
  }

  const { message, history = [] } = req.body || {};
  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "Falta la pregunta" });
  }

  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  const GROQ_API_KEY = process.env.GROQ_API_KEY;
  const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;

  if (!GEMINI_API_KEY || !GROQ_API_KEY || !SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({
      error: `Faltan variables en Vercel: GEMINI=${Boolean(GEMINI_API_KEY)}, GROQ=${Boolean(GROQ_API_KEY)}, URL=${Boolean(SUPABASE_URL)}, KEY=${Boolean(SUPABASE_KEY)}`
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

    // 1. Embedding con Gemini (buscador)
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
      body: JSON.stringify({ query_embedding: queryEmbedding, match_count: 3 }),
    });
    const tramites = await searchResp.json();
    if (!searchResp.ok) {
      return res.status(500).json({ error: `Error Supabase (${searchResp.status}): ${JSON.stringify(tramites)}` });
    }

    const contexto = (Array.isArray(tramites) ? tramites : [])
      .map(
        (t, i) =>
          `--- TRÁMITE ${i + 1}: ${t.titulo} (${t.categoria}) ---\nURL oficial: ${t.url}\nLinks disponibles: ${JSON.stringify(t.links_accion || [])}\nContenido:\n${(t.contenido || "").slice(0, 3200)}`
      )
      .join("\n\n");

    const historialTexto = history
      .slice(-4)
      .map((m) => `${m.role === "user" ? "Vecino" : "Asistente"}: ${(m.text || "").slice(0, 500)}`)
      .join("\n");

    // 3. Respuesta detallada y preguntas cotidianas con Groq
    const promptSistema = `Sos el asistente virtual ciudadano de la Municipalidad de la Ciudad de Corrientes.
Tu trabajo es dar SIEMPRE una guía detallada, clara y completa paso a paso (usando voseo argentino) usando EXCLUSIVAMENTE la información de los trámites provistos abajo.

Respondé SIEMPRE en formato JSON válido con exactamente esta estructura:
{
  "respuesta": "texto de la guía...",
  "sin_respuesta": false,
  "botones": [
    { "label": "Texto corto del botón", "url": "https://..." }
  ]
}

Estructura obligatoria dentro de "respuesta" (usá saltos de línea para que sea fácil de leer en el celular):
1. Breve introducción (1 o 2 líneas diciendo si el trámite es online, presencial o mixto).
2. 📋 **Requisitos:** listá TODOS los documentos o condiciones que figuran en el trámite (con guiones "- ").
3. 🪜 **Paso a paso:** enumerá en orden (1., 2., 3...) qué tiene que hacer el vecino desde el inicio hasta terminar el trámite.
4. 📍 **Dónde, horarios y costos:** incluí direcciones, horarios, plazos o tasas si aparecen en la información.
5. ❓ **Para afinar tu caso:** si el vecino todavía no dio detalles clave, cerrá SIEMPRE con 1 o 2 preguntas concretas en lenguaje cotidiano (nunca uses jerga burocrática como "riesgo bajo/medio/alto" sin explicarla con ejemplos). Por ejemplo:
   - Si quiere abrir un local: preguntale qué rubro es (local de comida, ropa, quiosco, depósito, etc.), cuántos m² tiene aproximadamente el local y si lo habilita a su nombre o con una sociedad.
   - Si es licencia de conducir: preguntale si es primera vez o renovación y si es para auto o moto.
   - Cuando el vecino responda con su rubro o situación en el siguiente mensaje, filtrá y adaptá la guía específicamente a su caso (por ejemplo, si es comida, incluí también lo de Bromatología si aparece en los trámites encontrados).

Reglas:
- Nunca inventes requisitos, direcciones, precios ni enlaces que no estén en el texto.
- Si el enlace de turno lleva al Turnero general, indicá claramente en el paso a paso qué sección y opción de la lista tiene que elegir el vecino al abrirlo (según el área del trámite).
- Si la información provista NO corresponde a la consulta (por ejemplo, trámites nacionales como pasaporte o DNI), poné el campo JSON "sin_respuesta": true (NUNCA escribas la palabra "sin_respuesta" dentro del texto de "respuesta") y aclarale amablemente que ese trámite no corresponde a la Municipalidad de la Ciudad de Corrientes.
- En "botones", incluí únicamente enlaces útiles (turnos, formularios, trámite online o página oficial del trámite) copiados TEXTUALMENTE de "URL oficial" o "Links disponibles". Máximo 3 botones.

TRÁMITES ENCONTRADOS:
${contexto || "No se encontraron trámites relacionados."}

HISTORIAL RECIENTE:
${historialTexto || "Inicio de conversación."}`;

    const chatResp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "openai/gpt-oss-120b",
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: promptSistema },
          { role: "user", content: message },
        ],
      }),
    });

    const chatData = await chatResp.json();
    if (!chatResp.ok) {
      return res.status(500).json({ error: `Error Groq (${chatResp.status}): ${JSON.stringify(chatData)}` });
    }

    const rawText = chatData?.choices?.[0]?.message?.content || "{}";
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
