"""Servidor local del frontend sin caché (alternativa a Live Server).

    py frontend/pruebas/servidor_sin_cache.py 5500
"""
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class SinCache(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".svg": "image/svg+xml"}

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()


if __name__ == "__main__":
    puerto = int(sys.argv[1]) if len(sys.argv) > 1 else 5500
    raiz = Path(__file__).resolve().parents[1]
    servidor = ThreadingHTTPServer(("127.0.0.1", puerto), partial(SinCache, directory=str(raiz)))
    print(f"Sirviendo {raiz} en http://127.0.0.1:{puerto} (sin caché)")
    servidor.serve_forever()
