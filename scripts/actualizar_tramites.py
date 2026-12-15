import os
import time
import urllib.parse
import requests
from bs4 import BeautifulSoup

GEMINI_API_KEY = os.environ["GEMINI_API_KEY"].strip()
SUPABASE_URL = os.environ["SUPABASE_URL"].strip().rstrip("/").replace("/rest/v1", "")
if not SUPABASE_URL.startswith("http"):
    SUPABASE_URL = f"https://{SUPABASE_URL}"
SUPABASE_SERVICE_KEY = os.environ["SUPABASE_SERVICE_KEY"].strip()

BASE_URL = "https://ciudaddecorrientes.gov.ar"
HEADERS = {"User-Agent": "Mozilla/5.0"}

PALABRAS_BOTON = (
    "turno", "turnero", "formulario", "digital", "online",
    "iniciar", "solicitar", "descargar", "pdf", "pago", "consulta"
)

def supa_headers():
    h = {
        "apikey": SUPABASE_SERVICE_KEY,
        "Content-Type": "application/json",
    }
    if SUPABASE_SERVICE_KEY.startswith("eyJ"):
        h["Authorization"] = f"Bearer {SUPABASE_SERVICE_KEY}"
    return h

def obtener_existentes():
    endpoint = f"{SUPABASE_URL}/rest/v1/tramites?select=url,contenido&limit=1000"
    resp = requests.get(endpoint, headers=supa_headers(), timeout=20)
    resp.raise_for_status()
    return {row["url"]: row["contenido"] for row in resp.json()}

def limpiar_cache():
    try:
        endpoint = f"{SUPABASE_URL}/rest/v1/cache_chat?clave=neq.__none__"
        resp = requests.delete(endpoint, headers=supa_headers(), timeout=20)
        if resp.ok:
            print("Caché (cache_chat) limpiado para regenerar respuestas actualizadas.")
    except Exception as e:
        print(f"No se pudo limpiar cache_chat: {e}")

def obtener_soup(url):
    resp = requests.get(url, headers=HEADERS, timeout=20)
    resp.raise_for_status()
    return BeautifulSoup(resp.text, "html.parser")

def recolectar_urls_tramites():
    visitadas = set()
    por_visitar = [f"{BASE_URL}/tramites"]
    tramites_urls = set()

    while por_visitar:
        url = por_visitar.pop(0)
        if url in visitadas:
            continue
        visitadas.add(url)

        try:
            soup = obtener_soup(url)
        except Exception as e:
            print(f"No se pudo leer {url}: {e}")
            continue

        for a in soup.find_all("a", href=True):
            href = a["href"].strip()
            full_url = urllib.parse.urljoin(BASE_URL, href).split("#")[0].rstrip("/")
            if not full_url.startswith(f"{BASE_URL}/tramites") or full_url == f"{BASE_URL}/tramites":
                continue

            ruta = full_url.replace(f"{BASE_URL}/tramites/", "")
            if "/" in ruta:
                tramites_urls.add(full_url)
            elif full_url not in visitadas:
                por_visitar.append(full_url)

        time.sleep(0.15)

    return sorted(tramites_urls)

def extraer_tramite(url):
    soup = obtener_soup(url)
    h1 = soup.find("h1")
    titulo = h1.get_text(" ", strip=True) if h1 else url.split("/")[-1].replace("-", " ").title()

    partes = url.replace(f"{BASE_URL}/tramites/", "").split("/")
    categoria = partes[0].replace("-", " ").title() if len(partes) > 1 else "General"

    cuerpo = (
        soup.find("article")
        or soup.find("main")
        or soup.find("div", class_="region-content")
        or soup.body
    )

    links_accion = []
    urls_vistas = set()
    if cuerpo:
        for a in cuerpo.find_all("a", href=True):
            texto_link = a.get_text(" ", strip=True)
            href = urllib.parse.urljoin(url, a["href"].strip())
            texto_lower = (texto_link + " " + href).lower()
            if any(p in texto_lower for p in PALABRAS_BOTON) and href not in urls_vistas:
                if len(texto_link) >= 3:
                    urls_vistas.add(href)
                    links_accion.append({"label": texto_link[:60], "url": href})

        for tag in cuerpo(["script", "style", "nav", "header", "footer"]):
            tag.decompose()
        texto = cuerpo.get_text("\n", strip=True)
    else:
        texto = ""

    return {
        "titulo": titulo,
        "categoria": categoria,
        "url": url,
        "contenido": texto[:6000],
        "links_accion": links_accion[:8],
    }

def generar_embedding(texto):
    endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key={GEMINI_API_KEY}"
    payload = {
        "model": "models/gemini-embedding-001",
        "content": {"parts": [{"text": texto[:5000]}]},
        "outputDimensionality": 768,
    }
    resp = requests.post(endpoint, json=payload, timeout=20)
    resp.raise_for_status()
    return resp.json()["embedding"]["values"]

def guardar_en_supabase(registro):
    endpoint = f"{SUPABASE_URL}/rest/v1/tramites?on_conflict=url"
    headers = {**supa_headers(), "Prefer": "resolution=merge-duplicates"}
    resp = requests.post(endpoint, json=registro, headers=headers, timeout=20)
    resp.raise_for_status()

def main():
    existentes = obtener_existentes()
    urls = recolectar_urls_tramites()
    print(f"Encontrados {len(urls)} trámites en la web. En Supabase ya hay {len(existentes)}.")

    actualizados = 0
    sin_cambios = 0

    for i, url in enumerate(urls, 1):
        try:
            datos = extraer_tramite(url)
            if len(datos["contenido"]) < 40:
                continue

            if existentes.get(url) == datos["contenido"]:
                sin_cambios += 1
                continue

            texto_buscar = f"Trámite: {datos['titulo']}\nCategoría: {datos['categoria']}\n{datos['contenido']}"
            datos["embedding"] = generar_embedding(texto_buscar)
            guardar_en_supabase(datos)
            actualizados += 1
            print(f"[{i}/{len(urls)}] Actualizado/Nuevo: {datos['titulo']}")
            time.sleep(0.35)
        except Exception as e:
            print(f"[{i}/{len(urls)}] Error en {url}: {e}")

    print(f"Resumen: {actualizados} actualizados/nuevos, {sin_cambios} sin cambios.")
    if actualizados > 0:
        limpiar_cache()

if __name__ == "__main__":
    main()
