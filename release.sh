#!/bin/sh
# Копирует проверенную тестовую версию в рабочую: страницу в docs/prod, сервер в apps-script/prod.
# Адрес рабочего сервера (docs/prod/config.js) не трогает.
set -e
cd "$(dirname "$0")"
node --test test/server.test.js > /dev/null || { echo 'Проверки не прошли, рабочая версия не изменена'; exit 1; }
mkdir -p docs/prod apps-script/prod
for f in index.html app.js style.css demo.js; do cp "docs/$f" "docs/prod/$f"; done
cp apps-script/Code.gs apps-script/appsscript.json apps-script/prod/
echo 'Рабочая версия обновлена. Дальше: CHANGELOG, commit, push и новая версия в рабочем Apps Script'
