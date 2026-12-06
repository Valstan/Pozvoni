// Проверка, что карта и адресный справочник на месте и не пустые.
//
// Зачем отдельным шагом: сборка проходит и без них — Next не знает, что
// `public/map/malmyzh.pmtiles` кому-то нужен. Отсутствие файла всплыло бы уже
// у пользователя серым прямоугольником вместо карты, а поиск отвечал бы
// «в Малмыже такого адреса нет» на любой запрос.
//
// Проверяются свойства, а не просто существование: заголовок PMTiles, диапазон
// зумов, непустой корпус адресов и четыре улицы приречной части — те самые,
// что выпадали из ошибочного bbox первой редакции M0.B (§5).

import { readFile, readdir, stat } from "node:fs/promises";

const CONTROL_STREETS = [
  "Прибрежная улица",
  "Пристанская улица",
  "Флотская улица",
  "Тихий переулок",
];

let failed = false;

function fail(message) {
  console.error(`✗ ${message}`);
  failed = true;
}

function ok(message) {
  console.log(`✓ ${message}`);
}

// --- вырезка карты

try {
  const path = "public/map/malmyzh.pmtiles";
  const info = await stat(path);
  const head = (await readFile(path)).subarray(0, 127);

  if (head.subarray(0, 7).toString("latin1") !== "PMTiles" || head[7] !== 3) {
    fail(`${path}: не архив PMTiles v3`);
  } else if (info.size < 256 * 1024) {
    fail(`${path}: подозрительно мал — ${info.size} Б`);
  } else {
    ok(`карта: ${(info.size / 1024 ** 2).toFixed(2)} МиБ, зумы ${head[100]}..${head[101]}`);
  }
} catch (e) {
  fail(`вырезка карты не читается: ${e.message}`);
}

// --- шрифты и спрайты: без них карта рисуется без подписей

for (const path of [
  "public/map/fonts/Noto Sans Regular/1024-1279.pbf",
  "public/map/sprites/light.json",
]) {
  try {
    const info = await stat(path);
    if (info.size === 0) fail(`${path}: пустой файл`);
    else ok(`ассет на месте: ${path}`);
  } catch {
    fail(`нет файла ${path} — карта останется без подписей или значков`);
  }
}

// --- воркер MapLibre: без него карта серая, и молча

try {
  const { createRequire } = await import("node:module");
  const { version } = createRequire(import.meta.url)("maplibre-gl/package.json");
  const dir = `public/map/maplibre/${version}`;

  // Проверяются оба файла: воркер импортирует shared относительным путём, и
  // отсутствие второго ломает так же тихо, как отсутствие первого — воркер
  // умирает внутри себя, главный поток об этом не узнаёт, карта остаётся серой
  // без единой ошибки в консоли. Ровно это и случилось 2026-08-30.
  for (const name of ["maplibre-gl-worker.mjs", "maplibre-gl-shared.mjs"]) {
    const info = await stat(`${dir}/${name}`);
    if (info.size === 0) fail(`${dir}/${name}: пустой файл`);
  }
  ok(`воркер MapLibre на месте: ${dir}`);
} catch (e) {
  fail(`воркер MapLibre не на месте (${e.message}) — карта будет серой`);
}

// --- адресный справочник

try {
  const index = JSON.parse(await readFile("data/addresses.json", "utf8"));
  const names = new Set(index.streets.map((s) => s.name));
  const missing = CONTROL_STREETS.filter((s) => !names.has(s));

  if (index.addresses.length < 1500) {
    fail(`адресов всего ${index.addresses.length} — корпус собран неверно`);
  } else if (missing.length > 0) {
    fail(`нет улиц приречной части: ${missing.join(", ")} — bbox снова срезал город`);
  } else {
    ok(`справочник: улиц ${index.streets.length}, адресов ${index.addresses.length}`);
  }
} catch (e) {
  fail(`адресный справочник не читается: ${e.message}`);
}

// --- счётчик Метрики: хост — у одного владельца, а не копии, которые сверяли текстом
//
// ⚠️ Что было. Строка с хостом была написана в ТРЁХ копиях: в `next.config.mjs` (её читает
// сборщик, обычным node), в `lib/metrika.ts` (экспорт, который НИКТО не импортировал —
// мёртвый код, читавшийся как часть контракта) и прямо в теге скрипта на странице
// (`components/Metrika.tsx`). Проверка сверяла ТОЛЬКО первые две — сравнением ТЕКСТА, — а
// третья, та, что реально грузит страницу, не проверялась вовсе.
//
// ⚠️ Чем это грозит. Разъедутся копии — CSP запретит ровно тот хост, который страница
// грузит: счётчик умрёт молча, а «визитов нет» неотличимо от «людей нет». То есть
// «хост один» было сказано, а обеспечено было наполовину.
//
// ⚠️ Теперь проверка СТРУКТУРНАЯ, а не текстовая: копий нет нигде, кроме владельца
// (`lib/metrika-host.mjs`), потребители берут хост оттуда, а политика разрешает именно его.

/**
 * Код без комментариев — строковые литералы при этом сохраняются.
 *
 * ⚠️ Зачем. Комментарий про хост — это упоминание, а не копия значения: в `next.config.mjs`
 * хост назван словами в пояснении, и поиск по сырому тексту принимал комментарий за копию.
 * Наивная обрезка по `//` не годится: она срезала бы и саму строку `"https://…"`, то есть
 * нашла бы копий меньше, а не больше. Поэтому строки here пропускаются как строки.
 */
function codeOnly(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        out += src[i];
        if (src[i] === "\\") {
          out += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

try {
  const OWNER = "lib/metrika-host.mjs";
  const { METRIKA_HOST } = await import("../lib/metrika-host.mjs");

  // 1. Копий хоста быть не должно НИГДЕ, кроме владельца.
  const CODE_DIRS = ["lib", "components", "app"];
  const copies = [];
  const walk = async (dir) => {
    for (const name of await readdir(dir)) {
      const full = `${dir}/${name}`;
      const st = await stat(full);
      if (st.isDirectory()) await walk(full);
      else if (/\.(ts|tsx|mjs)$/.test(name)) {
        const src = codeOnly(await readFile(full, "utf8"));
        if (src.includes("mc.yandex.ru")) copies.push(full);
      }
    }
  };
  for (const dir of CODE_DIRS) await walk(dir);
  const cfg = await readFile("next.config.mjs", "utf8");
  if (codeOnly(cfg).includes("mc.yandex.ru")) copies.push("next.config.mjs");

  const problems = [];
  if (copies.length !== 1 || copies[0] !== OWNER) {
    problems.push(
      `хост написан не только у владельца: ${copies.length ? copies.join(", ") : "нигде"} ` +
        `(владелец — ${OWNER})`,
    );
  }

  // 2. Потребители берут хост у владельца — импортом, а не своей копией.
  if (!/import\s*\{[^}]*METRIKA_HOST[^}]*\}\s*from\s*["'][^"']*metrika-host\.mjs["']/.test(cfg)) {
    problems.push("next.config.mjs: хост не берётся у владельца `lib/metrika-host.mjs`");
  }
  const lib = await readFile("lib/metrika.ts", "utf8");
  if (!/from\s*["']\.\/metrika-host\.mjs["']/.test(lib)) {
    problems.push("lib/metrika.ts: адрес скрипта не берётся у владельца");
  }
  const page = await readFile("components/Metrika.tsx", "utf8");
  if (!/metrikaScriptUrl\(\)/.test(page)) {
    problems.push("components/Metrika.tsx: адрес скрипта не берётся у владельца счётчика");
  }

  // 3. Политика разрешает тот самый хост.
  if (!cfg.includes("`connect-src 'self' ${METRIKA_HOST}`")) {
    problems.push("хост Метрики не попал в connect-src — счётчик не сможет отправить визит");
  }

  if (problems.length === 0) {
    ok(
      `счётчик Метрики: хост ${METRIKA_HOST} объявлен у владельца (${OWNER}), копий в коде нет, ` +
        "политика разрешает",
    );
  } else {
    for (const p of problems) fail(`счётчик Метрики: ${p}`);
  }
} catch (e) {
  fail(`проверка счётчика не прошла: ${e.message}`);
}

// --- предложенная копия базы по ODbL §4.6
//
// Пункт чек-листа выхода в свет: «предложена копия адресной базы или файл изменений».
// Сама копия — `data/addresses.json` в этом публичном репозитории, то есть ровно тот файл,
// которым отвечает поиск адреса. Отдельная выгрузка в CSV не делается сознательно: два
// представления расходятся, а молча разошедшаяся выгрузка хуже одного формата.
//
// Значит проверять надо не «файл существует», а согласованность обеих сторон обязательства:
//   · в самой базе — лицензия, атрибуция и граница (без них копию нечем назвать копией);
//   · в `data/README.md` — те же лицензия и атрибуция, причём атрибуция ССЫЛКОЙ, как того
//     требует OSMF, и дата снимка, совпадающая с `timestamp_osm_base` исходника.
// Последнее — самое интересное: без сверки даты страница рано или поздно начнёт описывать
// выгрузку, которой уже не соответствует база, и это будет правдоподобный, но неверный текст.

try {
  const index = JSON.parse(await readFile("data/addresses.json", "utf8"));
  const raw = JSON.parse(await readFile("data/osm/malmyzh-raw.json", "utf8"));
  const doc = await readFile("data/README.md", "utf8");

  const problems = [];
  if (index.licence !== "ODbL 1.0") problems.push(`в базе licence=${JSON.stringify(index.licence)}`);
  if (!index.attribution?.includes("OpenStreetMap contributors")) {
    problems.push(`в базе attribution=${JSON.stringify(index.attribution)}`);
  }
  if (typeof index.boundary !== "string" || !index.boundary.startsWith("relation/")) {
    problems.push(`в базе boundary=${JSON.stringify(index.boundary)}`);
  }
  if (!doc.includes("ODbL")) problems.push("в data/README.md нет упоминания ODbL");
  // Атрибуция обязана быть ссылкой: OSMF требует не только «© OpenStreetMap contributors»,
  // но и адрес openstreetmap.org/copyright. Голое слово формально не выполняет требование.
  if (!/OpenStreetMap contributors\]\(https?:\/\/www\.openstreetmap\.org\/copyright\)/.test(doc)) {
    problems.push("в data/README.md атрибуция OpenStreetMap не оформлена ссылкой на copyright");
  }
  const snapshot = raw.osm3s?.timestamp_osm_base;
  if (!snapshot) {
    problems.push("в исходнике нет osm3s.timestamp_osm_base — сверять дату не с чем");
  } else if (!doc.includes(snapshot)) {
    problems.push(`дата снимка ${snapshot} не названа в data/README.md`);
  }

  if (problems.length > 0) {
    for (const p of problems) fail(`предложенная копия базы: ${p}`);
  } else {
    ok(
      `предложенная копия базы: ODbL 1.0, атрибуция ссылкой, граница ${index.boundary}, ` +
        `снимок ${snapshot}`,
    );
  }
} catch (e) {
  fail(`предложенная копия базы не проверяется: ${e.message}`);
}

// --- граница района и вырезка карты — одно число
//
// ⚠️ Зачем. Граница района была написана в трёх местах: в карте (`components/MapView.tsx`),
// в скрипте вырезки (`scripts/build_map_extract.py`) и в приёме координат вызова
// (`app/(app)/api/order/route.ts`). Пока копии совпадали, всё выглядело исправным; разойдись
// они — и по краю карты появилась бы полоса пустоты, потому что тайлов за вырезкой просто
// нет. Теперь числа лежат в одном файле (`data/region.json`), а вырезка на диске обязана
// совпадать с ним.
//
// Заголовок PMTiles хранит границу в E7 (шаг 1e-7 градуса, около сантиметра), поэтому
// сверка идёт с допуском: расхождение больше метра — это уже другая граница, а не точность
// хранения.
//
// ⚠️ И зум: вырезка начинается с зума, который мы отдаём, и он тоже у владельца.

try {
  const region = JSON.parse(await readFile("data/region.json", "utf8"));
  const head = (await readFile("public/map/malmyzh.pmtiles")).subarray(0, 127);
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const e7 = (at) => dv.getInt32(at, true) / 1e7;

  const file = { west: e7(102), south: e7(106), east: e7(110), north: e7(114) };
  const served = region.served;
  const drift = Math.max(
    Math.abs(file.west - served.west),
    Math.abs(file.south - served.south),
    Math.abs(file.east - served.east),
    Math.abs(file.north - served.north),
  );

  const problems = [];
  if (!(drift <= 1e-6)) {
    problems.push(
      `граница вырезки (${file.west},${file.south} … ${file.east},${file.north}) разошлась с ` +
        `data/region.json (${served.west},${served.south} … ${served.east},${served.north}) — ` +
        "по краю карты будет пустота",
    );
  }
  if (dv.getInt8(100) !== region.minZoom) {
    problems.push(
      `вырезка начинается с зума ${dv.getInt8(100)}, а мы отдаём с ${region.minZoom} — ` +
        "нижние зумы не будут отдаваться",
    );
  }
  if (problems.length > 0) {
    for (const p of problems) fail(`граница района: ${p}`);
  } else {
    ok(
      `граница района: вырезка и data/region.json совпадают (расхождение ${drift.toExponential(1)}°, ` +
        `нижний зум ${dv.getInt8(100)})`,
    );
  }
} catch (e) {
  fail(`граница района не сверяется с вырезкой карты: ${e.message}`);
}

process.exit(failed ? 1 : 0);
