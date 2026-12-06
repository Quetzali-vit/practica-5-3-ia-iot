# Arranca el servicio auxiliar de voz en EC2 Windows (o en la computadora para pruebas).
# Uso (PowerShell, en la carpeta backend):
#   py -3 -m venv .venv
#   .venv\Scripts\python -m pip install -r requirements.txt
#   copy .env.example .env   (y escribe tus claves en .env con el Bloc de notas)
#   powershell -ExecutionPolicy Bypass -File deploy\iniciar_windows.ps1
#
# Para que arranque solo al prender el servidor, registra este script en el Programador de
# tareas («Al iniciar el sistema») o como servicio con NSSM:
#   nssm install VozIoT "C:\ruta\backend\.venv\Scripts\python.exe" "-m uvicorn main:app --host 127.0.0.1 --port 8001"
#   nssm set VozIoT AppDirectory "C:\ruta\backend"

$ErrorActionPreference = "Stop"
$backend = Split-Path -Parent $PSScriptRoot
Set-Location $backend
if (-not (Test-Path ".env")) { throw "Falta backend\.env (copia .env.example y escribe tus claves)" }
& "$backend\.venv\Scripts\python.exe" -m uvicorn main:app --host 127.0.0.1 --port 8001
