#!/bin/sh
# Se corre una sola vez, con el volumen vacío (/docker-entrypoint-initdb.d), como POSTGRES_USER por el socket local.
# Crea los roles del cluster y aplica los permisos a la base (AUT-30 D5). Las contraseñas llegan por el entorno del
# contenedor (psql las lee con \getenv): nunca por argumentos.
set -eu

psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -f /opt/nexo-db/roles.sql
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v db="$POSTGRES_DB" -v owner=nexo_auth_owner -v app=nexo_auth_app -f /opt/nexo-db/grants.sql
