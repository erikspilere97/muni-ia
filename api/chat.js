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
      .slice(-3)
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
          `--- TRÁMITE ${i + 1}: ${t.titulo} (${t.categoria}) ---\nURL oficial: ${t.url}\nLinks disponibles: ${JSON.stringify(t.links_accion || [])}\nContenido:\n${(t.contenido || "").slice(0, 2200)}`
      )
      .join("\n\n");

    const historialTexto = history
      .slice(-4)
      .map((m) => `${m.role === "user" ? "Vecino" : "Asistente"}: ${(m.text || "").slice(0, 250)}`)
      .join("\n");

    // 3. Flujo guiado interactivo con Groq + respaldo automático de modelos
    const promptSistema = [
      "Sos el asistente virtual ciudadano de la Municipalidad de la Ciudad de Corrientes.",
      "Tu trabajo es guiar al vecino de forma conversacional, clara y amable (voseo argentino) usando EXCLUSIVAMENTE la información de los trámites provistos abajo.",
      "",
      "Respondé SIEMPRE en formato JSON válido con exactamente esta estructura:",
      '{ "respuesta": "texto...", "sin_respuesta": false, "opciones": ["Opción 1", "Opción 2"], "botones": [{ "label": "Texto del enlace", "url": "https://..." }] }',
      "",
      "MODO DE CONVERSACIÓN (MUY IMPORTANTE):",
      "A) Si la consulta del vecino es amplia o le faltan datos clave para darle los requisitos exactos (ej. dice 'quiero abrir un local', 'quiero sacar el registro', 'necesito habilitar algo') y en el historial todavía no respondió esos detalles:",
      "- Hacé como máximo 2 preguntas de filtro en total. Si el vecino ya te dijo rubro y tamaño/titular, pasá directo al MODO B y entregá la guía completa sin preguntar una tercera vez.",
      "- PROHIBIDO preguntar por 'nivel de riesgo (Bajo/Medio/Alto)' o términos técnicos sin explicar en palabras simples qué significa cada uno. Si ya sabés los m², deducilo vos mismo (<=100 m² es riesgo bajo, 100-500 m² es medio, >500 m² es alto).",
      "- Saludá breve, confirmale que podés guiarlo y hacé UNA sola pregunta corta y cotidiana.",
      "- Llená 'opciones' con 2 a 4 botones cortos para que el vecino elija tocando un botón. Ejemplos:",
      "  * Si quiere abrir un local -> Preguntá qué rubro es, con opciones: ['Comida / gastronomía', 'Ropa / comercio', 'Kiosco / despensa', 'Otro rubro'].",
      "  * Luego preguntá tamaño y titular -> opciones: ['Local chico (hasta 100 m²) a mi nombre', 'Local mediano (100 a 500 m²)', 'Local grande (+500 m²)', 'Lo habilito con una sociedad'].",
      "  * Si pregunta por licencia -> opciones: ['Primera vez', 'Renovación', 'Duplicado por pérdida/robo'].",
      "- Dejá 'botones': [] mientras estés haciendo preguntas de filtro.",
      "",
      "B) Cuando ya tengas los datos necesarios (o si el vecino ya fue específico desde el principio):",
      "- Dejá 'opciones': [] y entregá la guía detallada, completa y filtrada SOLO para su caso (omití lo que no aplica), con esta estructura:",
      "  1. Breve introducción (online, presencial o mixto).",
      "  2. 📋 **Requisitos:** solo los que aplican a su caso (si mencionó comida/gastronomía, incluí lo de Bromatología/Carnet si está en los trámites encontrados).",
      "  3. 🪜 **Paso a paso:** numerado 1., 2., 3... en orden real. Si un enlace lleva al Turnero general, aclarale qué sección/opción elegir al abrirlo.",
      "  4. 📍 **Dónde, horarios y costos:** direcciones, horarios y tasas que figuren en el texto.",
      "- En 'botones', incluí los enlaces útiles copiados TEXTUALMENTE de 'URL oficial' o 'Links disponibles' (máximo 3).",
      "",
      "Reglas:",
      "- Nunca inventes requisitos, direcciones, precios ni enlaces que no estén en el texto.",
      "- Si la información provista NO corresponde a la consulta (ej. pasaporte o DNI), poné 'sin_respuesta': true (NUNCA escribas 'sin_respuesta' dentro de 'respuesta'), 'opciones': [], y aclarale que no es un trámite de la Municipalidad de Corrientes.",
      "",
      "TRÁMITES ENCONTRADOS:",
      contexto || "No se encontraron trámites relacionados.",
      "",
      "HISTORIAL RECIENTE:",
      historialTexto || "Inicio de conversación."
    ].join("\n");

    const modelos = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
    let chatResp, chatData;

    for (const modelo of modelos) {
      chatResp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: modelo,
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: promptSistema },
            { role: "user", content: message },
          ],
        }),
      });
      chatData = await chatResp.json();
      if (chatResp.ok) break;
      if (chatResp.status !== 429 && chatResp.status !== 413) break;
    }

    if (!chatResp.ok) {
      return res.status(500).json({ error: `Error Groq (${chatResp.status}): ${JSON.stringify(chatData)}` });
    }

    const rawText = chatData?.choices?.[0]?.message?.content || "{}";
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { respuesta: rawText, sin_respuesta: false, opciones: [], botones: [] };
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
      opciones: Array.isArray(parsed.opciones) ? parsed.opciones.slice(0, 4) : [],
      botones: botonesValidos,
    });
  } catch (err) {
    return res.status(500).json({ error: `Error inesperado: ${err.message}` });
  }
}
