// Связность мозга проекта: линза ↔ код ↔ реестр ↔ разборы.
//
// Зачем отдельный гейт: три из четырёх частей мозга — документы, и документ расходится с
// кодом тихо. Модуль появился в `lib/` — линза про него молчит, и новая сессия читает
// карту, которой уже нет. Роль выпала из реестра — совет зовёт человека, которого
// проекту нечем оплатить. Разбор не заполнен — следующий разбор начинает с нуля.
//
// Проверка дешёвая и строгая: она читает файлы и сравнивает. Ничего не «почти проверяет»
// — проверка, которая не может провалиться, хуже отсутствующей (урок из разбора
// 2026-09-20, письмо brain от 2026-09-20).
//
// Запуск: npm run check:brain   (база не нужна)

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rel = (p) => path.relative(ROOT, p).split(path.sep).join("/");

let failed = 0;
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => {
  console.error(`✗ ${m}`);
  failed += 1;
};

const read = (p) => readFileSync(path.join(ROOT, p), "utf8");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * Тело раздела: от заголовка (первой строкой) до следующего заголовка.
 * Смещение считается по первой строке, а не по символу: заголовок начинается с «#»,
 * и поиск «следующего заголовка» после сдвига на один символ нашёл бы его самого.
 */
function sectionBody(text, headingRe) {
  const start = text.search(headingRe);
  if (start === -1) return null;
  const lineEnd = text.indexOf("\n", start);
  const rest = lineEnd === -1 ? "" : text.slice(lineEnd + 1);
  const next = rest.search(/^#{1,3}\s/m);
  return next === -1 ? rest : rest.slice(0, next);
}

// ── 1. Части мозга на месте ─────────────────────────────────────────────────────────────

const PARTS = [
  ["AGENTS.md", "конституция проекта"],
  ["docs/PROJECT_MAP.md", "линза проекта"],
  ["docs/EXPERTS.md", "реестр экспертов и порядок приёма"],
  ["docs/EXPERT_RUN_TEMPLATE.md", "форма разбора"],
];

const texts = new Map();
for (const [file, what] of PARTS) {
  if (!existsSync(path.join(ROOT, file))) {
    fail(`${what}: нет файла ${file}`);
    continue;
  }
  texts.set(file, read(file));
  ok(`${what}: ${file}`);
}
if (failed > 0) {
  console.error("\nМозг не собран: нет обязательной части. Проверка остановлена.");
  process.exit(1);
}

const constitution = texts.get("AGENTS.md");
const lens = texts.get("docs/PROJECT_MAP.md");
const registry = texts.get("docs/EXPERTS.md");

// ── 2. Конституция зовёт мозг проекта ───────────────────────────────────────────────────
//
// Правило «изменился проект — обнови линзу и реестр» должно быть в правилах проекта,
// а не в голове у одного агента. Поэтому проверяем именно текст правил.

const constitutionNeeds = [
  [/^#{1,3}\s.*Мозг проекта/m, "раздел «Мозг проекта»"],
  [/docs\/PROJECT_MAP\.md/, "ссылку на линзу (docs/PROJECT_MAP.md)"],
  [/docs\/EXPERTS\.md/, "ссылку на реестр (docs/EXPERTS.md)"],
  [/линз/i, "правило про линзу"],
  [/реестр/i, "правило про реестр"],
  [/check:brain/, "гейт check:brain"],
];
for (const [re, what] of constitutionNeeds) {
  if (re.test(constitution)) ok(`конституция: ${what}`);
  else fail(`конституция (AGENTS.md): нет ${what}`);
}

// ── 3. Реестр: каждая роль заведена один раз и имеет проверяемый выход ──────────────────

const ROLES = [
  "Координатор",
  "Программист",
  "Разведчик",
  "Критик",
  "Тестер",
  "Эксперт по антропогенезу",
  "Шут",
  "Эксперт по эффективности и дублям",
  "Эксперт по нужности",
  "Совет экспертов",
];

for (const role of ROLES) {
  // Заголовок раздела роли: `### 2.N <роль> …`
  const head = new RegExp(`^#{3}\\s+\\d+\\.\\d+\\s+.*${role}`, "m");
  const m = head.exec(registry);
  if (!m) {
    fail(`реестр: нет раздела роли «${role}»`);
    continue;
  }
  const body = sectionBody(registry, head) ?? "";
  const missing = ["Делает:", "Запускает:", "Отдаёт:", "Проверяемый выход:"].filter(
    (label) => !body.includes(label),
  );
  if (missing.length === 0) ok(`реестр: роль «${role}» — есть выход, запуск и приём`);
  else fail(`реестр: у роли «${role}» нет: ${missing.join(", ")}`);
}

// Порядок приёма описан один раз и обе ветки (простая задача / совет) различимы.
for (const [re, what] of [
  [/простая задача/i, "ветку «простая задача → программист»"],
  [/совет/i, "ветку «сложная задача → совет»"],
  [/кто отвечает за саму систему/i, "владельца самой системы"],
  [/Куда пишется опыт/i, "правило хранения опыта"],
  [/Правило обновления реестра/i, "правило обновления реестра"],
]) {
  if (re.test(registry)) ok(`реестр: описано ${what}`);
  else fail(`реестр: не описано ${what}`);
}

// ── 4. Линза не расходится с кодом ──────────────────────────────────────────────────────
//
// Правило охвата линзы: каждый модуль назван в карте. Появился новый файл — линза
// обязана его назвать, иначе новая сессия читает карту, которой уже нет.

// Корневые модули приложения — те же, что в инвентаре линзы (§4.4). Они лежат вне
// `lib/`, `collections/`, `components/`, и до 2026-12-02 поэтому не были видны ни линзе,
// ни гейту: «первый файл любого запроса» не был назван нигде, а правило проверки
// происхождения не стояло в списке общих примитивов.
const ROOT_MODULES = ["proxy.ts", "payload.config.ts", "next.config.mjs"];

const CODE_DIRS = ["lib", "collections", "components"];
const inventory = [];
for (const dir of CODE_DIRS) {
  const full = path.join(ROOT, dir);
  if (!existsSync(full)) {
    fail(`линза: нет каталога ${dir}`);
    continue;
  }
  for (const f of walk(full)) {
    if (/\.(ts|tsx)$/.test(f)) inventory.push(rel(f));
  }
}

const missingFromLens = inventory.filter((p) => !lens.includes(p));
if (missingFromLens.length === 0) {
  ok(`линза: все ${inventory.length} модулей (lib, collections, components) названы`);
} else {
  fail(
    `линза: не названы модули (${missingFromLens.length}): ${missingFromLens.slice(0, 12).join(", ")}` +
      (missingFromLens.length > 12 ? " …" : ""),
  );
}

// Маршруты: каждый каталог с `page.tsx` или `route.ts` тоже должен быть назван.
const routeDirs = new Set();
const appRoot = path.join(ROOT, "app");
if (existsSync(appRoot)) {
  for (const f of walk(appRoot)) {
    const name = path.basename(f);
    if (name !== "page.tsx" && name !== "route.ts") continue;
    const dir = path.dirname(f);
    routeDirs.add(rel(dir) === "" ? "app" : rel(dir));
  }
}
const missingRoutes = [...routeDirs].filter((p) => !lens.includes(p));
if (missingRoutes.length === 0) {
  ok(`линза: все ${routeDirs.size} маршрутов названы`);
} else {
  fail(`линза: не названы маршруты (${missingRoutes.length}): ${missingRoutes.join(", ")}`);
}

// Корневые модули приложения — те же, что в инвентаре линзы (§4.4). Они лежат вне
// `lib/`, `collections/`, `components/`, и до 2026-12-02 поэтому не были видны ни линзе,
// ни гейту: «первый файл любого запроса» не был назван нигде, а правило проверки
// происхождения не стояло в списке общих примитивов.
const missingRoot = ROOT_MODULES.filter((p) => !lens.includes(p));
if (missingRoot.length === 0) {
  ok(`линза: все ${ROOT_MODULES.length} корневых модуля названы`);
} else {
  fail(`линза: не названы корневые модули (${missingRoot.length}): ${missingRoot.join(", ")}`);
}

// Стенд и гейты: карта обязана называть гейты, которые реально есть.
const GATES = ["check:assets", "check:track", "check:sampling", "check:client", "check:authz", "check:brain"];
for (const gate of GATES) {
  if (!existsSync(path.join(ROOT, "scripts", `${gate.replace(":", "-")}.mjs`))) {
    fail(`линза: гейт ${gate} назван, но скрипта нет`);
  } else if (!lens.includes(gate)) {
    fail(`линза: гейт ${gate} есть в проекте, но не назван в карте`);
  } else {
    ok(`линза: гейт ${gate} назван и есть на месте`);
  }
}

// Команда, которую читатель линзы должен выполнить, обязана существовать.
//
// ⚠️ Линза велит `npm run check:assets` — а такого скрипта в `package.json` не было: CI
// звал скрипт напрямую (`node scripts/check-assets.mjs`), и карта предлагала читателю
// команду, которая падала с «Missing script». Расхождение было неочевидным: гейт
// `check:brain` проверял, что файл скрипта есть и что линза упоминает гейт, — а команду
// не проверял никто.
{
  const pkg = JSON.parse(read("package.json"));
  const scripts = new Set(Object.keys(pkg.scripts ?? {}));
  const named = [...lens.matchAll(/npm run ([a-zA-Z0-9:_-]+)/g)].map((m) => m[1]);
  const missing = [...new Set(named)].filter((n) => !scripts.has(n));
  if (missing.length === 0) {
    ok(`линза: все ${new Set(named).size} команд «npm run …» существуют в package.json`);
  } else {
    fail(
      `линза: команда «npm run …» названа в карте, но её нет в package.json: ${missing.join(", ")}`,
    );
  }
}

// ── 5. Общие примитивы: по одному экземпляру на правило ─────────────────────────────────
//
// Линза (§3) называет общие примитивы и прямо говорит: копия примитива — дефект, и
// «проверяется гейтом, а не дисциплиной». Значит, гейт обязан ловить копию, а не только
// напоминать о ней в тексте.
//
// Проверяются два свойства каждого примитива:
//   • правило определено РОВНО ОДИН РАЗ — определение живёт в одном файле;
//   • потребители берут канонический экземпляр (импорт), а свою копию не держат.
//
// Искомое правило ищется по КОДУ: строки-комментарии выкидываются, иначе упоминание
// правила в объяснении («раньше здесь стояла копия…») считалось бы за копию.
//
// ⚠️ СПИСОК ПРИМИТИВОВ — ПО ЛИНЗЕ, А НЕ ПО СЕБЕ. Раньше здесь стояли пять правил, а линза
// (§3) называет пятнадцать: «календарная дата суток (`utcDay` и начало суток
// `utcDayStart`)», «нормализация номера (`phoneKey`)», «форма множественного числа
// (`plural`)», «чтение тела запроса и идентификатор, который примет база
// (`idOf`/`installIdOf`/`textOf`/`isDbInt`)», «ловушка для ботов (`honeypotFilled`)»,
// «нормализация текста комментария (`cleanText`)», «адрес возврата после входа
// (`safeNext`/`nextUrl`)», «ключ ссылки (`parseVerifier`)», «секрет и его сравнение
// (`secretHash`/`equalSecret`)», «граница партиции (`partitionBounds`)». Половина из них
// не проверялась ничем: правило «по одному экземпляру» было написано, но не обеспечено —
// а это ровно тот случай, когда гейт обязан ловить копию, потому что по diff'у её не видно.
//
// ⚠️ Определение ищется и ЭКСПОРТИРУЕМОЕ, и ЛОКАЛЬНОЕ: локальная копия правила в
// потребителе — самая частая форма копии, и «экспорт» её не спасает.

/**
 * Код без строк-комментариев: `//`, `*` (продолжение JSDoc) и `/*`.
 *
 * ⚠️ JSX-комментарии (`{/* … *\/}`) — тоже комментарии, и раньше они в код попадали: строка
 * начиналась с `{`, а не с `/*`, и фильтр её не снимал. Из-за этого объяснение правила
 * («раньше ряд был написан руками (`[1, 2, 3, 4, 5]`)») считалось за копию правила — то
 * есть гейт ругался бы на комментарий, который сам же рассказывает про старую копию.
 */
function codeOnly(text) {
  return text
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
    })
    .join("\n");
}

/**
 * Код без ХВОСТОВЫХ комментариев: `код // пояснение`.
 *
 * ⚠️ Зачем. Пояснение на хвосте строки осталось бы в тексте, и упоминание `limited(` в нём
 * сочлось бы за потолок (то же, что для `toLocaleString` — §5.13). Снятие — тем же приёмом,
 * что и у строк-комментариев (`codeOnly`), но по месту: хвостовой комментарий у кода есть,
 * а следующая строка кода начинается заново.
 */
function withoutTailComments(code) {
  return code
    .split("\n")
    .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
    .join("\n");
}

const SCAN_DIRS = ["lib", "collections", "components", "app", "scripts", "migrations"];

const scanFiles = [];
for (const dir of SCAN_DIRS) {
  const full = path.join(ROOT, dir);
  if (!existsSync(full)) continue;
  for (const f of walk(full)) {
    // Сам гейт из проверки исключён: он хранит названия правил как данные, и без
    // исключения нашёл бы «второе определение» в самом себе.
    if (rel(f) === "scripts/check-brain.mjs") continue;
    if (/\.(ts|tsx|mjs)$/.test(f)) scanFiles.push(rel(f));
  }
}
for (const f of ROOT_MODULES) {
  if (existsSync(path.join(ROOT, f))) scanFiles.push(f);
}
const codeByFile = new Map(scanFiles.map((f) => [f, codeOnly(read(f))]));

/**
 * Определение функции — экспортируемое или локальное.
 *
 * `\b` в конце обязателен: без него «function plural» поймал бы и «function pluralIndex».
 *
 * ⚠️ Класс — тоже определение (`ServerRefusal`, `lib/track-client.ts`): без него примитив
 * «отказ сервера» нельзя было бы отличить от его второго определения в другом файле.
 */
const defOf = (name) =>
  new RegExp(
    `^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\b|^(?:export\\s+)?const\\s+${name}\\b` +
      `|^(?:export\\s+)?class\\s+${name}\\b`,
    "m",
  );

/**
 * Блок, внутри которого стоит символ по индексу: парные скобки, а не регулярка.
 *
 * ⚠️ Зачем: проверка «правило применяется там же, где начинается запись» (§5.12) не может
 * быть регуляркой по всему файлу — иначе она нашла бы вызов где угодно и ничего не доказывала
 * бы. Нужен именно БЛОК, внутри которого стоит вызов.
 */
function enclosingBlock(code, index) {
  let depth = 0;
  for (let i = index; i >= 0; i--) {
    if (code[i] === "}") depth += 1;
    else if (code[i] === "{") {
      if (depth === 0) {
        let d = 0;
        for (let j = i; j < code.length; j++) {
          if (code[j] === "{") d += 1;
          else if (code[j] === "}") {
            d -= 1;
            if (d === 0) return code.slice(i, j + 1);
          }
        }
        return "";
      }
      depth -= 1;
    }
  }
  return "";
}

const PRIMITIVES = [
  {
    what: "календарная дата суток",
    owner: "lib/day.ts",
    def: defOf("utcDay"),
    users: [
      ["lib/comments.ts", /from "\.\/day\.ts"/],
      ["lib/crowd-signals.ts", /from "\.\/day\.ts"/],
      ["lib/hot-numbers.ts", /from "\.\/day\.ts"/],
      ["lib/ratings.ts", /from "\.\/day\.ts"/],
      ["lib/track-maintenance.ts", /from "\.\/day\.ts"/],
      ["lib/track-trips.ts", /from "\.\/day\.ts"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/day\.ts"/],
      // Гейт тянет примитив динамическим импортом — форма другая, правило то же.
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/day\.ts"\)/],
    ],
    // Своя копия правила — дефект: правка календаря в одном месте ничего не скажет
    // остальным, а расхождение суток выдаст себя разными числами за одну дату.
    //
    // ⚠️ Список был ЗАКРЫТЫМ (один файл), и копия в `scripts/check-authz.mjs` проходила
    // молча. Теперь копия ищется по ВСЕМ файлам — §5.36 ниже, — а здесь перечислены места,
    // где её быть не должно.
    copies: [
      ["scripts/check-track.mjs", /toISOString\(\)\.slice\(0, 10\)/],
      ["scripts/check-authz.mjs", /toISOString\(\)\.slice\(0, 10\)/],
    ],
  },
  {
    // Чтение из Payload — ЦЕЛИКОМ. Потолок `limit` у `payload.find` не говорит о том, что
    // прочитано всё: код, который его ставит, получает ПЕРВЫЕ N записей и считает, что
    // получил всех. Правило было написано в трёх местах и в трёх видах (потолки 200, 200 и
    // 300 рядом с пределами СВОИХ выборок), и копия в потребителе роняла данные молча:
    // живая запись показывалась персоналу как «запись удалена».
    //
    // ⚠️ Список копий искался бы по закрытому перечню — а это значит, что копия в другом
    // месте прошла бы молча (тот же урок, что в §5.5, §5.7 и §5.9). Поэтому копия ищется по
    // ВСЕМ файлам — §5.39.
    what: "чтение из Payload целиком",
    owner: "lib/payload-read.ts",
    def: defOf("readByIds"),
    users: [
      ["lib/market.ts", /from "\.\/payload-read\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/payload-read\.ts"/],
      ["lib/comments.ts", /from "\.\/payload-read\.ts"/],
      ["lib/org-cache.ts", /from "\.\/payload-read\.ts"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/payload-read"/],
    ],
  },
  {
    // Начало суток — тот же календарь, что и `utcDay`: «за сутки» у комментариев
    // считается по моменту, а не по колонке даты, и оба ответа обязаны быть об одном дне.
    //
    // ⚠️ Копии правила искались по ЗАКРЫТОМУ списку (у `utcDay`) или не искались вовсе (тут) —
    // и копии были: «начало суток» было написано руками в трёх местах
    // `lib/track-maintenance.ts` и в одном месте `scripts/check-track.mjs`. Список закрытый
    // значит копия в другом месте проходила молча (тот же урок, что в §5.5, §5.7 и §5.9).
    // Теперь копия ищется по ВСЕМ файлам — §5.36 ниже.
    what: "начало календарных суток",
    owner: "lib/day.ts",
    def: defOf("utcDayStart"),
    users: [
      ["lib/comments.ts", /from "\.\/day\.ts"/],
      ["lib/track-maintenance.ts", /from "\.\/day\.ts"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/day\.ts"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/day\.ts"\)/],
    ],
    // Своя копия правила — дефект: сутки посчитались бы по разным календарям.
    copies: [
      ["lib/track-maintenance.ts", /new Date\(\s*Date\.UTC\(/],
      ["scripts/check-track.mjs", /new Date\(\s*[^"'`][^)]*T00:00:00/],
    ],
  },
  {
    // Нормализация номера: карма, комментарии и витрина висят на ОДНОМ ключе. Две
    // нормализации означали бы, что карма и комментарий на один телефон висят на разных
    // ключах — и связать их нечем.
    what: "нормализация номера",
    owner: "lib/phone-key.ts",
    def: defOf("phoneKey"),
    users: [
      ["lib/karma.ts", /from "\.\/phone-key\.ts"/],
      ["lib/comments.ts", /from "\.\/phone-key\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/phone-key\.ts"/],
      ["lib/hot-numbers.ts", /from "\.\/phone-key\.ts"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/phone-key"/],
      ["components/KarmaVote.tsx", /from "@\/lib\/phone-key"/],
      ["components/CallPhones.tsx", /from "@\/lib\/phone-key"/],
      ["components/EntryComments.tsx", /from "@\/lib\/phone-key"/],
      // ⚠️ Раньше здесь стояли ещё и оба роута, и форма предложения: они нормализовали
      // номера САМИ, потому что правило «есть ли такой номер у карточки» было написано в
      // пяти местах и нигде не было названо. Теперь это правило живёт у владельца
      // (`lib/entry-phones.ts`), и номера нормализует он — а потребитель берёт готовый ключ.
    ],
  },
  {
    // Поле карточки без цифр («по договору», «уточняйте») НЕ является номером. Признак
    // был написан в трёх местах и в трёх видах: как `phoneKey(p) !== ""` у комментариев,
    // как `key !== ""` у виджета в карточке и как «телефонов ноль — значит, телефонов нет»
    // у витрины. Витрина правило не применяла вовсе — и карточка только с таким полем
    // попадала в «быстрый набор» и предлагала «позвонить» в пустоту.
    //
    // ⚠️ Копия правила ищется теперь НЕ по списку адресов, а ПО ВСЕМ файлам — отдельной
    // секцией ниже (§5.4). Список был закрытым (два файла), и копия в третьем месте
    // проходила молча: правило было написано ещё в `lib/entry-edits.ts`,
    // `components/EntryComments.tsx`, `lib/karma.ts` и в двух роутах — а гейт об этом
    // не знал. Проверка, которая не может провалиться, хуже отсутствующей.
    what: "поле, которое является номером",
    owner: "lib/phone-key.ts",
    def: defOf("isRealPhone"),
    users: [
      ["lib/comments.ts", /from "\.\/phone-key\.ts"/],
      ["lib/hot-numbers.ts", /from "\.\/phone-key\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/phone-key\.ts"/],
      ["lib/karma.ts", /from "\.\/phone-key\.ts"/],
      ["components/CallPhones.tsx", /from "@\/lib\/phone-key"/],
      ["components/EntryComments.tsx", /from "@\/lib\/phone-key"/],
      // ⚠️ Оба роута ушли отсюда: признак «поле без цифр — не номер» они теперь спрашивают
      // у владельца правила (`lib/entry-phones.ts`), а не решают сами.
    ],
  },
  {
    // ⚠️ Правило «есть ли такой номер у карточки» — ОДНО, а написано было в ШЕСТИ местах:
    // в `lib/comments.ts` (свой набор ключей), в `components/EntryComments.tsx` (свой список
    // номеров и свой дедуп), в `components/SuggestForm.tsx` («этот номер у неё уже есть»),
    // в `app/(app)/api/karma/route.ts` и в `app/(app)/api/comment/route.ts` (одни и те же
    // слова отказа и один и тот же код) и в `lib/entry-edits.ts` («номер уже в карточке»).
    //
    // Почему это было дефектом, а не мелочь. Слова отказа «У этой карточки нет такого
    // номера.» и код 409 были написаны в двух роутах ОДИНАКОВО — то есть одна причина
    // жила в двух местах, и правка формулировки в одном разошлась бы с другим молча: человек
    // получил бы два разных ответа на один и тот же вопрос. А гейт `check:brain` о правиле
    // не знал ВОВСЕ — слово об отказе в нём не встречалось ни разу.
    //
    // Теперь правило живёт у владельца (`lib/entry-phones.ts`), а потребители берут его
    // оттуда. Поведение прежнее: тело ответа, код ответа, заголовки, ключи и списки в
    // браузере — те же самые.
    what: "номера карточки: ключи и «есть ли такой номер»",
    owner: "lib/entry-phones.ts",
    def: defOf("cardPhoneKeys"),
    users: [
      ["lib/comments.ts", /from "\.\/entry-phones\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/entry-phones\.ts"/],
      ["app/(app)/api/karma/route.ts", /from "@\/lib\/entry-phones"/],
      ["app/(app)/api/comment/route.ts", /from "@\/lib\/entry-phones"/],
      ["components/EntryComments.tsx", /from "@\/lib\/entry-phones"/],
      ["components/SuggestForm.tsx", /from "@\/lib\/entry-phones"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/entry-phones\.ts"/],
    ],
    // Своя копия правила в потребителе — дефект: правка правила в одном месте ничего не
    // скажет остальным, а человек получит два разных ответа на один и тот же вопрос.
    //
    // ⚠️ Копии ищутся по ВСЕМ файлам (см. §5.66 ниже), а не по этому списку: список
    // закрытый — и копия в другом месте прошла бы молча (тот же урок, что в §5.5, §5.7).
    copies: [],
  },
  {
    // Форма множественного числа: «одна / две-четыре / много». Правило было написано
    // дважды и в двух видах, и формулировки разошлись, а числа — нет.
    what: "форма множественного числа",
    owner: "lib/plural.ts",
    def: defOf("plural"),
    users: [
      ["lib/crowd-signals.ts", /from "\.\/plural\.ts"/],
      ["lib/shelves.ts", /from "\.\/plural\.ts"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/plural\.ts"\)/],
    ],
  },
  {
    what: "индекс формы множественного числа",
    owner: "lib/plural.ts",
    def: defOf("pluralIndex"),
    users: [
      ["lib/shelves.ts", /from "\.\/plural\.ts"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/plural\.ts"\)/],
    ],
  },
  {
    what: "нормализация текста комментария",
    owner: "lib/comment-text.ts",
    def: defOf("cleanText"),
    users: [
      ["lib/comments.ts", /from "\.\/comment-text\.ts"/],
      ["components/EntryComments.tsx", /from "@\/lib\/comment-text"/],
    ],
    // Копия правила у клиента расходилась с серверной: автор видел в ленте текст,
    // которого в базе нет.
    copies: [["components/EntryComments.tsx", /\.replace\(\/\\s\+\/g/]],
  },
  {
    // Правило ТЕКСТА комментария целиком: нормализация, границы длины и сама проверка.
    //
    // ⚠️ Раньше проверка жила в `lib/comments.ts` (модуль с базой), а клиент мерил длину
    // сам — по кодовым единицам UTF-16, тогда как сервер и база считают в СИМВОЛАХ. Пять
    // эмодзи — это десять кодовых единиц и пять символов: браузер такой текст пропускал,
    // а сервер отвечал «слишком коротко». Одно правило, записанное дважды, разошлось
    // ровно там, где человек его проверяет.
    what: "правило текста комментария",
    owner: "lib/comment-text.ts",
    def: defOf("checkText"),
    users: [
      ["lib/comments.ts", /from "\.\/comment-text\.ts"/],
      ["app/(app)/api/comment/route.ts", /from "@\/lib\/comment-text"/],
      ["components/EntryComments.tsx", /from "@\/lib\/comment-text"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/comment-text\.ts"\)/],
    ],
    // Своя мера длины или свои числа границ в клиенте — копия правила.
    copies: [
      ["components/EntryComments.tsx", /charLength|commentChars|minLength=\{\d|maxLength=\{\d/],
    ],
  },
  {
    // Приёмка текста сообщения переписки: «есть ли сообщение» и «не длиннее ли предела».
    //
    // ⚠️ Правило было написано в ТРЁХ местах и в ДВУХ видах: по СЫРОМУ тексту в двух роутах
    // и по НОРМАЛИЗОВАННОМУ — в модуле переписки. Нормализация укорачивает текст, то есть
    // меры расходились на величину пробелов; вдобавок пустое сообщение модуль помечал
    // причиной «слишком длинное» — на вопрос человека отвечал неправдой.
    what: "приёмка текста сообщения переписки",
    owner: "lib/track-limits.ts",
    def: defOf("chatTextProblem"),
    users: [
      ["lib/track-chat.ts", /from "\.\/track-limits\.ts"/],
      ["app/(app)/api/track/route.ts", /from "@\/lib\/track-limits"/],
      ["app/(app)/api/t/[lookup]/chat/route.ts", /from "@\/lib\/track-limits"/],
    ],
    // Своя мера текста в потребителе — копия правила.
    copies: [
      ["app/(app)/api/track/route.ts", /text\.length\s*>\s*MAX_TEXT|text\.trim\(\)/],
      ["app/(app)/api/t/[lookup]/chat/route.ts", /text\.length\s*>\s*MAX_TEXT|text\.trim\(\)/],
      ["lib/track-chat.ts", /text\.length\s*>\s*MAX_TEXT|clean\.length\s*>\s*MAX_TEXT/],
    ],
  },
  {
    // «Целое» и «целое, которое примет база» — разные вещи: колонки идентификаторов
    // у нас `integer` (int4), а `Number.isInteger(2147483648)` — истина. Правило одно на
    // продукт, и свой экземпляр стоял в `lib/ratings.ts` (уже закрыт) и в
    // `lib/entry-owner.ts` (бывший `lib/rating-self-vote.ts`, закрыт этой сессией).
    what: "идентификатор, который примет база",
    owner: "lib/request-input.ts",
    def: defOf("isDbInt"),
    users: [
      ["lib/ratings.ts", /from "\.\/request-input\.ts"/],
      ["lib/entry-owner.ts", /from "\.\/request-input\.ts"/],
      ["lib/published-entry.ts", /from "\.\/request-input\.ts"/],
      ["lib/track-trips.ts", /from "\.\/request-input\.ts"/],
      ["lib/karma.ts", /from "\.\/request-input\.ts"/],
      // Клиент точки поездки: он проверяет номер точки ПЕРЕД отправкой, и проверять его
      // своей копией «целого» нельзя — сервер отверг бы пачку целиком (см. §5.44).
      ["lib/track-client.ts", /from "\.\/request-input\.ts"/],
    ],
    // Своя проверка «целое» в модуле, который решает, чья это карточка: «свой экземпляр
    // правила» — это ровно тот класс, который линза называет «правка в одном месте
    // ничего не скажет остальным».
    copies: [["lib/entry-owner.ts", /Number\.isInteger/]],
  },
  {
    // Владелец карточки: «кто владелец» и «моя ли это карточка» — один и тот же вопрос,
    // и он был написан в ТРЁХ местах и в трёх видах: `Number(cur.owner) !== userId` в
    // `lib/market.ts`, `isOwnCard` в бывшем `lib/rating-self-vote.ts` и
    // `typeof entry.owner === "object" ? … : entry.owner` в `components/DirectoryList.tsx`.
    //
    // Поведение у них одно, а правка одной копии ничего не сказала бы остальным — ровно тот
    // класс, который линза называет «правка в одном месте ломает другой, а по diff'у это не
    // видно». Теперь правило одно, в `lib/entry-owner.ts`.
    what: "владелец карточки",
    owner: "lib/entry-owner.ts",
    def: defOf("isOwnCard"),
    users: [
      ["lib/market.ts", /from "\.\/entry-owner\.ts"/],
      ["app/(app)/api/rate/route.ts", /from "@\/lib\/entry-owner"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/entry-owner\.ts"/],
    ],
    // Свои копии разбора значения владельца — дефект: они тихо разъезжаются с правилом.
    copies: [
      ["lib/market.ts", /Number\(\s*cur\.owner\s*\)/],
      ["components/DirectoryList.tsx", /typeof\s+entry\.owner\s*===\s*"object"/],
    ],
  },
  {
    // Идентификатор из тела запроса: правило было написано в девяти роутах, и все девять
    // проверяли не то, что на самом деле нужно базе.
    what: "идентификатор из тела запроса",
    owner: "lib/request-input.ts",
    def: defOf("idOf"),
    users: [
      ["app/(app)/api/claim/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/karma/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/rate/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/signal/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/cabinet/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/track/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/comment/route.ts", /from "@\/lib\/request-input"/],
    ],
  },
  {
    // Чтение ТЕЛА запроса — одно правило на весь продукт. Правило было написано в
    // ОДИННАДЦАТИ роутах (девять — одинаково, просмотр поездки и переписка — по-своему), и
    // оно пропускало тело, которое объектом не является: `request.json()` разбирает
    // JSON-литерал `null` без ошибки и возвращает `null`, а приведение `as` было ложью
    // времени компиляции. Следующая строка роута (`body.entryId`) бросала `TypeError`
    // наружу пятисоткой — в том числе на публичные эндпоинты, не требующие входа.
    //
    // ⚠️ Список потребителей — закрытый, а это значит, что копия в ДРУГОМ месте прошла бы
    // молча (тот же урок, что в §5.5, §5.7 и §5.9). Поэтому поиск копии идёт по ВСЕМ
    // файлам — §5.47 ниже.
    what: "чтение тела запроса",
    owner: "lib/request-input.ts",
    def: defOf("readJsonBody"),
    users: [
      ["app/(app)/api/claim/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/cabinet/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/comment/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/karma/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/rate/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/signal/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/track/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/t/[lookup]/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/t/[lookup]/chat/route.ts", /from "@\/lib\/request-input"/],
    ],
  },
  {
    // Псевдоним устройства: правило верное, но написанное в пяти местах.
    what: "псевдоним устройства",
    owner: "lib/request-input.ts",
    def: defOf("installIdOf"),
    users: [
      ["app/(app)/api/karma/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/rate/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/signal/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/track/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/comment/route.ts", /from "@\/lib\/request-input"/],
    ],
  },
  {
    // Текст от человека: правило одно на весь продукт — строка, пришедшая от человека,
    // попадает в базу и в интерфейс обрезанной по краям и по длине.
    what: "текст от человека",
    owner: "lib/request-input.ts",
    def: defOf("textOf"),
    users: [
      ["lib/market.ts", /from "\.\/request-input\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/request-input\.ts"/],
      ["lib/shelves.ts", /from "\.\/request-input\.ts"/],
      ["lib/sites.ts", /from "\.\/request-input\.ts"/],
      ["lib/track-share.ts", /from "\.\/request-input\.ts"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/nomera/page.tsx", /from "@\/lib\/request-input"/],
      ["app/(app)/dannye/page.tsx", /from "@\/lib\/request-input"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/request-input\.ts"/],
    ],
  },
  {
    // Ловушка для ботов: «поле-ловушка заполнено → отвечаем как будто всё хорошо».
    // Правило было написано в трёх роутах и в трёх видах, а поведение у копий было одно:
    // правка формы ловушки разошлась бы по трём местам тихо — и ни одна правка ничего
    // не сказала бы остальным.
    //
    // ⚠️ Раньше гейт держал ТОЛЬКО серверную половину: проверку `honeypotFilled` в трёх
    // роутах. Клиентская половина — поле-ловушка и его имя — была написана в шести местах и
    // не проверялась ничем. Теперь и имя, и проверка берутся у владельца, а копия ищется по
    // ВСЕМ файлам — §5.46 ниже.
    what: "ловушка для ботов (honeypot)",
    owner: "lib/request-input.ts",
    def: defOf("honeypotFilled"),
    users: [
      ["app/(app)/api/order/route.ts", /honeypotFilled\(body\[HONEYPOT_FIELD\]\)/],
      ["app/(app)/api/comment/route.ts", /honeypotFilled\(body\[HONEYPOT_FIELD\]\)/],
      ["app/(app)/api/suggest/route.ts", /honeypotFilled\(body\[HONEYPOT_FIELD\]\)/],
    ],
    // Своя проверка ловушки в роуте — копия правила. Обе формы, в которых она стояла:
    // и обрезка через `textOf`, и собственная проверка `.trim()`.
    copies: [
      ["app/(app)/api/order/route.ts", /textOf\(body\[HONEYPOT_FIELD\]|body\[HONEYPOT_FIELD\]\.trim\(/],
      ["app/(app)/api/comment/route.ts", /textOf\(body\[HONEYPOT_FIELD\]|body\[HONEYPOT_FIELD\]\.trim\(/],
      ["app/(app)/api/suggest/route.ts", /textOf\(body\[HONEYPOT_FIELD\]|body\[HONEYPOT_FIELD\]\.trim\(/],
    ],
  },
  {
    // Имя поля-ловушки — ДОГОВОР между формой и роутом: форма рисует поле под этим именем,
    // клиент кладёт значение в тело запроса под этим же именем, роут читает тело запроса по
    // этому же имени. Собой они нигде не связаны — связаны только этим словом.
    //
    // ⚠️ Имя было написано в ШЕСТИ местах (разметка поля — в трёх формах, чтение из
    // `FormData` — в двух, чтение из тела запроса — в трёх роутах), и гейт держал только
    // серверную половину. Расхождение имени не даёт ошибки — ловушка отвечает «как будто всё
    // хорошо», чтобы бот не узнал, что его поймали, — оно даёт ТИХУЮ потерю барьера.
    what: "имя поля-ловушки для ботов",
    owner: "lib/request-input.ts",
    def: defOf("HONEYPOT_FIELD"),
    users: [
      ["components/Honeypot.tsx", /from "@\/lib\/request-input"/],
      ["components/EntryActions.tsx", /from "@\/lib\/request-input"/],
      ["components/EntryComments.tsx", /from "@\/lib\/request-input"/],
      ["components/SuggestForm.tsx", /from "@\/lib\/request-input"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/comment/route.ts", /from "@\/lib\/request-input"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/request-input"/],
    ],
  },
  {
    // Адрес возврата после входа: правило обязано проверяться гейтом, а гейт зовёт
    // настоящие функции — поэтому в самом модуле нет ни одного импорта.
    what: "путь возврата после входа",
    owner: "lib/safe-next.ts",
    def: defOf("safeNext"),
    users: [
      ["app/(app)/api/auth/oidc/start/route.ts", /from "@\/lib\/safe-next"/],
      ["lib/oidc-flow.ts", /from "\.\/safe-next\.ts"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/safe-next\.ts"/],
    ],
  },
  {
    // Адрес возврата СОБИРАЕТСЯ только здесь: второго места, где он строится, быть не
    // должно — иначе правило снова разъедется между проверкой и строкой `new URL(...)`.
    what: "адрес возврата после входа",
    owner: "lib/safe-next.ts",
    def: defOf("nextUrl"),
    users: [
      ["app/(app)/api/auth/oidc/callback/route.ts", /from "@\/lib\/safe-next"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/safe-next\.ts"/],
    ],
  },
  {
    // Ключ ссылки — секрет, и «похожий на ключ» для прав доступа и для переписки должно
    // означать одно и то же. Разойдутся — поездка откроется, а чат в ней нет.
    what: "ключ ссылки",
    owner: "lib/track-share.ts",
    def: defOf("parseVerifier"),
    users: [
      ["app/(app)/api/t/[lookup]/route.ts", /from "@\/lib\/track-share"/],
      ["app/(app)/api/t/[lookup]/chat/route.ts", /from "@\/lib\/track-share"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/track-share\.ts"/],
    ],
  },
  {
    // В базе лежит хэш, и сравнивать его надо с хэшем же. Две реализации этого хэша
    // разъехались бы тихо: одна посчитала бы «своё» и сверила бы с чужим — верный ключ
    // отвергался бы, и человек не смог бы открыть свою же поездку.
    what: "хэш секрета",
    owner: "lib/track-crypto.ts",
    def: defOf("secretHash"),
    users: [
      ["lib/track-access.ts", /from "\.\/track-crypto\.ts"/],
      ["lib/track-share.ts", /from "\.\/track-crypto\.ts"/],
      ["lib/track-trips.ts", /from "\.\/track-crypto\.ts"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/track-crypto\.ts"\)/],
    ],
  },
  {
    // Сравнение секретов без утечки по времени — тем же примитивом, что и хэш: иначе
    // «сравнить, не утекая по времени» пишут в каждом месте по-своему.
    what: "сравнение секретов",
    owner: "lib/track-crypto.ts",
    def: defOf("equalSecret"),
    users: [
      ["lib/track-access.ts", /from "\.\/track-crypto\.ts"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/track-crypto\.ts"\)/],
    ],
  },
  {
    // Граница партиции — каталог и выражение границы написаны один раз, и оба
    // потребителя берут один и тот же список.
    what: "граница партиции",
    owner: "lib/track-maintenance.ts",
    def: defOf("partitionBounds"),
    users: [
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/track-maintenance\.ts"\)/],
    ],
  },
  {
    // Проверка происхождения запроса: «свой или чужой». Чужая страница по зоне
    // `вмалмыже.рф` может подсунуть браузеру запрос от имени вошедшего человека — кука
    // `__Host-` host-only, но `SameSite=Lax` соседа по зоне не останавливает. Отличает
    // такой запрос только `Origin` (а если его нет — `Sec-Fetch-Site`).
    //
    // ⚠️ Правило определено РОВНО ОДИН РАЗ, и это проверяется гейтом, а не дисциплиной.
    // До 2026-12-02 оно вообще не стояло в списке общих примитивов линзы, а носитель
    // правила лежит в корне (`proxy.ts`) и потому не попадал в зону охвата — то есть
    // второе место, решающее «свой или чужой запрос», появилось бы молча.
    what: "проверка происхождения запроса",
    owner: "lib/request-origin.ts",
    def: defOf("judgeOrigin"),
    users: [
      ["proxy.ts", /from "\.\/lib\/request-origin"/],
      ["scripts/check-authz.mjs", /from "\.\.\/lib\/request-origin\.ts"/],
    ],
  },
  {
    // Псевдоним устройства: HMAC от install_id под ключом приложения. На нём держится
    // «один голос с одного устройства» — для кармы, краудсигналов, звёзд и комментариев,
    // то есть для ВСЕГО антинакрутного контура анонимных голосов.
    //
    // ⚠️ Линза называет этот примитив общим (docs/PROJECT_MAP.md §3, «Три механизма оценок
    // остаются разными») и скилл проекта (.claude/skills/pozvoni-stack/SKILL.md) — тоже.
    // А гейта на него не было: копия правила — свой HMAC от install_id в потребителе —
    // прошла бы молча. И это не «теоретическая копия»: разойдись псевдонимы у кармы и у
    // комментариев, и один человек получит два голоса, шесть комментариев к карточке и
    // шестьдесят за сутки вместо трёх и десяти — ровно тот потолок, который без адресов
    // посетителей держит единственный барьер анонимной записи.
    //
    // Тот же урок, что и в линзе: обещание «проверяется гейтом» остаётся обещанием,
    // пока гейт правило не знает.
    what: "псевдоним устройства в базе (HMAC от install_id)",
    owner: "lib/crowd-signals.ts",
    def: defOf("deviceRef"),
    users: [
      ["lib/karma.ts", /from "\.\/crowd-signals\.ts"/],
      ["lib/ratings.ts", /from "\.\/crowd-signals\.ts"/],
      ["lib/comments.ts", /from "\.\/crowd-signals\.ts"/],
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/crowd-signals\.ts"\)/],
    ],
    // Копия правила ищется ПО ВСЕМ файлам — см. секцию 5.7 ниже.
  },
  {
    // Решение лестницы напоминаний «вы ещё записываете?». Это половина «мёртвой руки»
    // (M0.A §5.3): лестница различает «человек забыл выключить запись» и «человек пропал»,
    // а различить их можно только вопросом самому человеку.
    //
    // ⚠️ Жило в компоненте тремя `useRef` (`movingSince`, `nagAt`, `nagCountRef`) — то есть
    // правило «когда спросить человека» было написано в трёх местах сразу плюс таблица
    // порогов, и правка одной половины ничего не сказала бы остальным.
    what: "решение лестницы напоминаний",
    owner: "lib/track-idle.ts",
    def: defOf("idleTick"),
    users: [
      ["components/TripRecorder.tsx", /from "@\/lib\/track-idle"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/track-idle\.ts"/],
    ],
  },
  {
    // Пороги лестницы напоминаний: первое напоминание, пауза между ними и сколько их до
    // автозавершения. Числа — те же, что в словах на экране («через пять минут запись
    // завершится сама»), и потому они должны жить в одном месте.
    what: "пороги лестницы напоминаний",
    owner: "lib/track-idle.ts",
    def: defOf("IDLE"),
    users: [
      ["components/TripRecorder.tsx", /from "@\/lib\/track-idle"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/track-idle\.ts"/],
    ],
  },
  {
    // Изоляция очереди регламента: «отказ одного элемента — не отказ очереди».
    //
    // ⚠️ Правило работает на трёх уровнях регламента, и раньше оно было написано в трёх
    // местах и в трёх видах — а потому разъехалось ровно там, где это дороже всего.
    // На уровне процедур («отказ одной процедуры — не отказ всего прогона») и поездок
    // («отказ одной поездки не отменяет свёртку остальных») изоляция стояла, а на уровне
    // АККАУНТОВ была наполовину: удаление ошибку перехватывало, а перепроверка
    // «аккаунт всё ещё просрочен» бросала наружу — и прогон падал целиком. Кандидаты
    // отбираются по `ORDER BY id`, то есть битый аккаунт остаётся первым навсегда, и все
    // остальные просроченные аккаунты не удалялись НИКОГДА — тихий отказ обещания срока.
    //
    // Теперь правило одно и у владельца (`lib/queue-isolation.ts`), а потребители берут
    // канонический экземпляр: шаги регламента и свёртка поездок (`lib/track-maintenance.ts`)
    // и очередь аккаунтов (`lib/account-retention.ts`).
    //
    // ⚠️ `runSteps` — не второй экземпляр правила, а слова регламента поверх владельца:
    // своей изоляции у него нет (никакого `try/catch` в теле), и гейт проверяет именно
    // владельца.
    what: "изоляция очереди регламента",
    owner: "lib/queue-isolation.ts",
    def: defOf("isolateQueue"),
    users: [
      // Шаги регламента и свёртка поездок берут канонический экземпляр.
      ["lib/track-maintenance.ts", /isolateQueue\(/],
      // Очередь аккаунтов берёт канонический экземпляр, а не свою изоляцию.
      ["lib/account-retention.ts", /isolateQueue\(/],
    ],
  },
  {
    // Номер как цифры и ссылка «позвонить».
    //
    // ⚠️ Правило «из номера убирается всё, чем номер не набрать» было написано в
    // ЧЕТЫРЁХ местах и в двух видах: как своя функция в `components/CallPhones.tsx` и
    // `components/CabinetStaff.tsx` и как инлайн-шаблон в `components/CabinetOwner.tsx`
    // и `components/Favorites.tsx`. Плюс серверная половина того же правила — в
    // `lib/track-chat.ts` (номер для связи поездки).
    //
    // Почему это не «на вкус»: ссылка «позвонить» — это то, по которому человек
    // дозванивается. Расхождение копий не выглядит ошибкой (обе ссылки выглядят
    // одинаково), но одна из них может уйти в звонилку с мусором внутри — и человек
    // услышит «неверный номер», которого не было.
    //
    // ⚠️ `phoneDigits` и `telHref` — ОДНО правило в двух видах, а не два правила:
    // цифры — это значение номера, `tel:` — обёртка ссылки. Потому и живут рядом.
    what: "номер как цифры",
    owner: "lib/phone-key.ts",
    def: defOf("phoneDigits"),
    users: [
      ["lib/track-chat.ts", /from "\.\/phone-key\.ts"/],
      ["components/TripChat.tsx", /from "@\/lib\/phone-key"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/phone-key\.ts"/],
    ],
  },
  {
    // Цифры номера — основа, из которой строятся и ссылка «позвонить», и счёт цифр,
    // и поиск по цифрам.
    //
    // ⚠️ Правило «из строки убирается всё, кроме цифр» было написано в ЧЕТЫРЁХ местах
    // (очередь правок справочника, роут вызова, фильтр телефонов комментария и поиск
    // по цифрам на странице номеров) — и правка одной копии ничего не сказала бы
    // остальным. Теперь основа одна, а производные берут её от владельца.
    //
    // ⚠️ Проверка «копий нет» — ПО ВСЕМ файлам, а не по закрытому списку адресов: иначе
    // копия в третьем месте прошла бы молча (тот же урок, что в §5.13).
    what: "цифры номера",
    owner: "lib/phone-key.ts",
    def: defOf("digitsOnly"),
    users: [
      ["app/(app)/nomera/page.tsx", /from "@\/lib\/phone-key"/],
      ["lib/entry-edits.ts", /from "\.\/phone-key\.ts"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/phone-key"/],
      ["lib/comment-text.ts", /from "\.\/phone-key\.ts"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/phone-key\.ts"/],
    ],
    copies: [
      ["app/(app)/nomera/page.tsx", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
      ["lib/entry-edits.ts", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
      ["app/(app)/api/order/route.ts", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
      ["lib/comment-text.ts", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
    ],
  },
  {
    // Сколько цифр в номере.
    //
    // ⚠️ Отдельное правило, а не часть «номера как цифры»: в ссылке «позвонить»
    // ведущий «+» нужен (его набирают), а в счёте — нет. «+7 912» — это четыре цифры,
    // а не пять. Смешали бы — и номер на 5 цифр прошёл бы проверку «хотя бы пять», а
    // номер на 4 цифры с плюсом — не прошёл бы.
    what: "сколько цифр в номере",
    owner: "lib/phone-key.ts",
    def: defOf("phoneDigitCount"),
    users: [
      ["lib/entry-edits.ts", /from "\.\/phone-key\.ts"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/phone-key"/],
      ["lib/comment-text.ts", /from "\.\/phone-key\.ts"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/phone-key\.ts"/],
    ],
    copies: [
      ["lib/entry-edits.ts", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
      ["app/(app)/api/order/route.ts", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
      ["lib/comment-text.ts", /replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/],
    ],
  },
  {
    what: "ссылка «позвонить» (tel:)",
    owner: "lib/phone-key.ts",
    def: defOf("telHref"),
    users: [
      ["components/CallPhones.tsx", /from "@\/lib\/phone-key"/],
      ["components/CabinetStaff.tsx", /from "@\/lib\/phone-key"/],
      ["components/CabinetOwner.tsx", /from "@\/lib\/phone-key"/],
      ["components/Favorites.tsx", /from "@\/lib\/phone-key"/],
      ["components/TripChat.tsx", /from "@\/lib\/phone-key"/],
      ["app/(app)/kontakty/page.tsx", /from "@\/lib\/phone-key"/],
    ],
  },
  {
    // Формат даты и времени на экране.
    //
    // ⚠️ Правило «короткая дата + время» было написано в ЧЕТЫРЁХ местах (три — своим
    // помощником, одно — инлайном), а «только время» — в ДВУХ. Персонал и пассажир
    // смотрят одни и те же даты: когда заявка пришла, когда её рассмотрели, когда ехали.
    // Разъезд двух копий выглядел бы не ошибкой, а просто «другим видом» — и человек
    // решил бы, что это разные события.
    what: "дата и время на экране",
    owner: "lib/format.ts",
    def: defOf("dateTimeRu"),
    users: [
      ["components/CabinetStaff.tsx", /from "@\/lib\/format"/],
      ["components/CabinetComments.tsx", /from "@\/lib\/format"/],
      ["components/CabinetOwner.tsx", /from "@\/lib\/format"/],
      // ⚠️ Потребитель — КЛИЕНТСКИЙ компонент: время на экране рисует читатель, а не машина
      // (промт КАРМАНА #1449). Серверный потребитель печатал бы время по часам бокса.
      ["components/ReaderTime.tsx", /from "@\/lib\/format"/],
    ],
  },
  {
    what: "время на экране",
    owner: "lib/format.ts",
    def: defOf("timeRu"),
    users: [
      ["components/TripView.tsx", /from "@\/lib\/format"/],
      ["components/TripChat.tsx", /from "@\/lib\/format"/],
      ["components/ReaderTime.tsx", /from "@\/lib\/format"/],
    ],
  },
  {
    // Отказ сервера — «оборвалась связь» и «сервер не принял» это РАЗНЫЕ беди, и различие
    // решается по ТИПУ ошибки в одном месте.
    //
    // ⚠️ Почему это правило, а не деталь реализации. Пока отказ был обычной ошибкой с
    // кодом ответа внутри `message`, потребитель различал «сеть» и «сервер» разбором
    // строки — то есть правило жило в потребителе, а правка его ничего не сказала бы
    // владельцу. Копия такого разбора в третьем месте прошла бы молча, а смысл его один:
    // человек должен знать, уйдут ли его точки вообще.
    //
    // ⚠️ Проверка «определён один раз» ловит второе ОПРЕДЕЛЕНИЕ класса; §5.28 ловит второе
    // место, где вид отказа решается в потребителе, а не читается у владельца.
    what: "отказ сервера (не обрыв связи)",
    owner: "lib/track-client.ts",
    def: defOf("ServerRefusal"),
    users: [
      ["components/TripRecorder.tsx", /from "@\/lib\/track-client"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/track-client\.ts"/],
    ],
  },
  {
    // Подсказки — по текущему тексту. Правило было написано дважды, в компонентах подсказок
    // (адреса и организации), и оба раза одинаково неверно: прежний запрос отменялся НЕ
    // СРАЗУ, а перед следующим, — и в это окно на экране висели подсказки ПРОШЛОГО текста.
    // Человек печатал «Ленина», а список показывал то, что нашлось на «Ле», — и выбирал
    // адрес, которого не писал. Плюс обрыв связи глотался молча: на экране оставалось то же
    // самое, без единого слова, и тишина читалась как «ничего не нашлось».
    //
    // ⚠️ Проверяется «определён один раз» (владелец — `lib/suggest-client.ts`) и §5.29 ниже
    // — что в компонентах нет своей копии правила: ни своей отмены запроса, ни своей
    // паузы, ни своего молчания на обрыве связи.
    what: "подсказки — по текущему тексту",
    owner: "lib/suggest-client.ts",
    def: defOf("createSuggestRunner"),
    users: [
      ["components/AddressSearch.tsx", /from "@\/lib\/suggest-client"/],
      ["components/OrgPicker.tsx", /from "@\/lib\/suggest-client"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/suggest-client\.ts"/],
    ],
    // Своя отмена запроса в компоненте — это вторая копия правила: правка владельца ничего
    // не скажет потребителю, и подсказки снова начнут приходить не по порядку.
    copies: [
      ["components/AddressSearch.tsx", /new AbortController\(\)/],
      ["components/OrgPicker.tsx", /new AbortController\(\)/],
    ],
  },
  {
    // Пауза перед запросом подсказок — одно число на продукт: адреса и организации
    // спрашивают одинаково, и человек не должен ждать разное.
    what: "пауза перед запросом подсказок",
    owner: "lib/suggest-client.ts",
    def: defOf("SUGGEST_DEBOUNCE_MS"),
    users: [["scripts/check-client.mjs", /from "\.\.\/lib\/suggest-client\.ts"/]],
    // Своя пауза в компоненте — своё правило: правка одного места разъехалась бы с другим
    // молча, и человек получил бы разную задержку в адресах и в организациях.
    copies: [
      ["components/AddressSearch.tsx", /setTimeout/],
      ["components/OrgPicker.tsx", /setTimeout/],
    ],
  },
  {
    // Итог кармы на карточке — ОДИН экземпляр правила.
    //
    // ⚠️ Правило было написано дважды: в сервере (`lib/karma.ts`, `karmaStats` — он один
    // считает строки `crowd.karma`) и в клиенте (`components/KarmaVote.tsx` — виджет
    // пересчитывал итог сам, по памяти о своём голосе в `localStorage`).
    //
    // Копия в клиенте разошлась с серверной, и разойтись она могла тихо: стоило памяти о
    // своём голосе разойтись с базой — обрыв связи в момент голосования (запрос дошёл, а
    // ответ не дошёл: сервер голос записал, виджет откатил свой) либо хранилище, недоступное
    // в приватном режиме, — и на карточке оставался «+1», которого в базе нет, и оставался
    // навсегда.
    //
    // Теперь правило одно и у сервера: ответ на голос приносит ИТОГ, и виджет берёт его от
    // туда, а свой счёт держит только как мгновенный отклик на нажатие.
    what: "итог кармы на карточке",
    owner: "lib/karma-client.ts",
    def: defOf("pressVote"),
    users: [
      ["components/KarmaVote.tsx", /from "@\/lib\/karma-client"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/karma-client\.ts"/],
    ],
    // Свой пересчёт итога в виджете — копия правила: правка серверной половины ничего не
    // скажет клиентской, и карточка снова покажет число, которого в базе нет.
    copies: [
      ["components/KarmaVote.tsx", /===\s*1\s*\?\s*1\s*:\s*0|===\s*-1\s*\?\s*1\s*:\s*0/],
    ],
  },
  {
    // Ответ сервера об итоге кармы разбирается в одном месте.
    //
    // ⚠️ Правило «что сервер сказал о голосе и о счёте» было написано в компоненте: виджет
    // сам читал `state` из ответа и сам решал, соглашаться ли с ним. Разбор ответа — это
    // правило, а правка его ничего не сказала бы потребителю: сервер поедет и начнёт
    // отдавать итог в другом поле, а виджет продолжит смотреть в своё.
    what: "ответ сервера об итоге кармы",
    owner: "lib/karma-client.ts",
    def: defOf("readKarmaAnswer"),
    users: [
      ["components/KarmaVote.tsx", /from "@\/lib\/karma-client"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/karma-client\.ts"/],
    ],
    // Свой разбор ответа сервера в виджете — копия правила.
    copies: [["components/KarmaVote.tsx", /j\.state|j\.up|j\.down/]],
  },
  {
    // Запись справочника для персонала — читается ОДНИМ правилом.
    //
    // ⚠️ Правило «прочитать карточку» было написано в ТРЁХ местах и в ТРЁХ видах, и ответы
    // у них были РАЗНЫЕ: «записи нет» и «прочитать не удалось» в одном месте различались
    // сами, а в двух других — совпадали (там стояло `.catch(() => null)`, и ошибка чтения
    // выдавалась за «записи нет»). Копия правила в четвёртом месте прошла бы молча.
    what: "запись справочника для персонала",
    owner: "lib/entry-read.ts",
    def: defOf("readEntryForStaff"),
    users: [
      ["lib/market.ts", /from "\.\/entry-read\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/entry-read\.ts"/],
    ],
  },
  {
    // Ответ «я здесь» серверу — лестница сбрасывается только тогда, когда ответ ДОШЁЛ.
    //
    // ⚠️ Что было. Правило «сбросить лестницу, когда человек ответил» было написано в
    // компоненте, и сброс шёл ДО отправки, а отправка — с `.catch(() => {})`. Отказ глотался
    // молча: человек видел «вопрос снят», а сервер не знал, что человек на месте, — и его
    // лестница «мёртвой руки» поднимала тревогу и через десять минут ОТКРЫВАЛА маршрут
    // доверенному контакту (`docs/SHARING.md`).
    //
    // ⚠️ Копия правила в потребителе прошла бы молча: сброс лестницы — у владельца.
    what: "ответ «я здесь» серверу",
    owner: "lib/track-idle.ts",
    def: defOf("answerStillHere"),
    users: [
      ["components/TripRecorder.tsx", /from "@\/lib\/track-idle"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/track-idle\.ts"/],
    ],
  },
  {
    // ⚠️ Что здесь. Правило «отказ сервера — НАВСЕГДА» (4xx: сервер понял запрос и эти
    // данные не примет больше никогда) было написано дважды в одном файле
    // (`components/TripRecorder.tsx`) — и разошлось: слова про доставку точек знали, что
    // отказ навсегда («сами они не уйдут»), а слова про закрытие поездки предлагали тот же
    // отказ повторить («попробуйте закрыть поездку ещё раз»).
    //
    // Поведение у копий было одно — «вид отказа», — а выводы разошлись, и человек получал
    // совет, бессмысленный для отказа, который повтором не лечится.
    //
    // Правило теперь одно и у владельца (`lib/track-client.ts`); своя копия признака у
    // потребителя запрещена (см. §5.32).
    what: "отказ сервера — навсегда",
    owner: "lib/track-client.ts",
    def: defOf("isPermanentFailure"),
    users: [
      ["components/TripRecorder.tsx", /from "@\/lib\/track-client"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/track-client\.ts"/],
    ],
  },
  {
    // Замок на закрытие поездки — поездка закрывается ОДИН раз.
    //
    // ⚠️ Что было. Замка не было, и второй вызов закрытия (двойное нажатие на медленной сети
    // либо совпадение с автозавершением по лестнице напоминаний) видел `session.current` УЖЕ
    // СНЯТЫМ первым вызовом — то есть пропускал всю работу, а экран уже показывал «Поездка
    // завершена». И хуже того: второй вызов успевал снять сессию поездки из ХРАНИЛИЩА, пока
    // первое закрытие ещё шло, — то есть если закрытие не дошло, поездку было уже нечем закрыть.
    //
    // ⚠️ Зачем правило у владельца, а не флаг в компоненте. Флаг в `useState` читается в
    // замыкании `useCallback`, и к моменту второго нажатия замыкание уже могло устареть, — то
    // есть проверка «а не идёт ли уже закрытие» читала бы ПУСТОЕ значение. Объект-ссылка живет
    // всегда, и проверка всегда видит его актуальное состояние.
    what: "замок на закрытие поездки",
    owner: "lib/track-client.ts",
    def: defOf("createCloseLock"),
    users: [
      ["components/TripRecorder.tsx", /from "@\/lib\/track-client"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/track-client\.ts"/],
    ],
  },
  {
    // Опрос страницы — ОДИН запрос за раз. Правило было написано в двух компонентах
    // поездки (вид поездки у доверенного контакта — `components/TripView.tsx`, переписка у
    // пассажира — `components/ShareTripPanel.tsx`) и НЕ ДЕРЖАЛОСЬ ни в одном: запросы шли по
    // расписанию (`setInterval` звал загрузку, не дожидаясь предыдущей) и накладывались друг
    // на друга.
    //
    // Чем это обернулось — три беды от одного корня:
    //   • СЧЁТЧИК ОТКРЫТИЙ ССЫЛКИ считал одно открытие дважды. Метка «это опрос, а не
    //     открытие» вычислялась ПО ОТВЕТУ, и второй запрос, ушедший до ответа первого, уходил
    //     как ещё одно открытие: пассажир видел «открывали 2 раз» от одного человека;
    //   • ПОЗДНИЙ ОТВЕТ ЗАТИРАЛ СВЕЖИЙ: медленный запрос, ушедший раньше, возвращался позже
    //     быстрого — вид поездки откатывался назад, а в переписке исчезало только что
    //     отправленное сообщение;
    //   • ОПРОС КОПИЛСЯ: на медленной сети запросы шли слоями поверх себя, а потолок на
    //     ссылку общий с открытием.
    //
    // ⚠️ Проверяется «определён один раз» (владелец — `lib/client-poll.ts`) и то, что в
    // потребителях нет своей копии расписания: свой `setInterval` в компоненте — это ровно
    // та старая реализация, из-за которой запросы накладывались.
    what: "опрос страницы — один запрос за раз",
    owner: "lib/client-poll.ts",
    def: defOf("createPoller"),
    users: [
      ["components/TripView.tsx", /from "@\/lib\/client-poll"/],
      ["components/ShareTripPanel.tsx", /from "@\/lib\/client-poll"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/client-poll\.ts"/],
    ],
    copies: [
      ["components/TripView.tsx", /setInterval\(/],
      ["components/ShareTripPanel.tsx", /setInterval\(/],
    ],
  },
  {
    // Что уходит в запрос вызова с адресом — ОДНО значение, а не три источника.
    //
    // ⚠️ Что было. Правило жило прямо в компоненте (`components/EntryActions.tsx`) и было
    // записано трижды в трёх видах: `address: hit?.label ?? data.address`, `lat: hit?.lat ??
    // null`, `lng: hit?.lon ?? null`. То есть подпись ВЫБРАННОЙ подсказки была важнее
    // написанного человеком, а координаты ехали из той же подсказки — то есть описывали
    // адрес, который человек мог уже исправить.
    //
    // ⚠️ Чем это обернулось. Человек выбирал адрес из подсказок и правил его («дом уточнил»),
    // а в запрос уходило ПРЕЖНЕЕ значение: бизнес получал адрес, которого человек не выбирал
    // и не видел в отправленном. Это ровно тот класс, что линза называет «правка в одном
    // месте ничего не скажет остальным» — только здесь правка была не нужна: КОПИЯ значения
    // разъехалась с тем, что человек видит.
    //
    // Теперь правило одно и у владельца (`lib/address-pick.ts`): адрес в запросе — текст
    // поля, координаты — только пока описывают этот адрес.
    what: "что уходит в запрос вызова с адресом",
    owner: "lib/address-pick.ts",
    def: defOf("addressToSend"),
    users: [
      ["components/EntryActions.tsx", /from "@\/lib\/address-pick"/],
      ["scripts/check-client.mjs", /from "\.\.\/lib\/address-pick\.ts"/],
    ],
    // Своя копия правила у потребителя — дефект: форма показала бы человеку одно, а отправила
    // бы другое, и никто этого не увидел бы.
    copies: [
      ["components/EntryActions.tsx", /address:\s*hit\?\./],
      ["components/EntryActions.tsx", /hit\?\.(lat|lon)\b/],
    ],
  },
];

for (const p of PRIMITIVES) {
  const defined = [...codeByFile.entries()].filter(([, code]) => p.def.test(code)).map(([f]) => f);
  if (defined.length === 1 && defined[0] === p.owner) {
    ok(`примитив: ${p.what} — определён один раз (${p.owner})`);
  } else {
    fail(
      `примитив: ${p.what} — определений ${defined.length} (${defined.join(", ") || "ни одного"}), ` +
        `ожидался один в ${p.owner}`,
    );
  }
  for (const [file, re] of p.users) {
    const code = codeByFile.get(file);
    if (code === undefined) fail(`примитив: ${p.what} — потребитель ${file} не найден`);
    else if (re.test(code)) ok(`примитив: ${p.what} — ${file} берёт канонический экземпляр`);
    else fail(`примитив: ${p.what} — ${file} не берёт канонический экземпляр`);
  }
  for (const [file, re] of p.copies ?? []) {
    const code = codeByFile.get(file) ?? "";
    if (re.test(code)) fail(`примитив: ${p.what} — в ${file} своя копия правила`);
    else ok(`примитив: ${p.what} — в ${file} своей копии правила нет`);
  }
}

// ── 5.1 Правило, написанное один раз: выражение границы партиции ───────────────────────
//
// Копия правила опаснее всего там, где её никто не видит, — а копия ВНУТРИ одного файла
// не видна даже по diff'у: «поправил регулярку» и «поправил регулярку рядом» выглядят
// одинаково. Верхняя граница партиции читалась регуляркой из `pg_get_expr` дважды в
// `lib/track-maintenance.ts` — в «сколько суток осталось» и в «удалять ли по сроку». При
// смене PostgreSQL написание границы может измениться, и одна копия продолжит читать
// NULL — то есть молча решит, что «срок не вычислился».
//
// Проверка считает вхождения выражения по КОДУ (комментарии выкинуты) — их должно быть
// ровно одно, и в том файле, где правило живёт.
//
// ⚠️ Считаются именно ВХОЖДЕНИЯ, а не файлы: копия внутри одного файла — самый скрытый
// вид дубля («поправил регулярку» и «поправил регулярку рядом» выглядят одинаково), и
// счётчик по файлам её пропустил бы.
{
  const NEEDLE = "regexp_match(pg_get_expr";
  const OWNER = "lib/track-maintenance.ts";
  let total = 0;
  const where = [];
  for (const [f, code] of codeByFile) {
    const n = code.split(NEEDLE).length - 1;
    if (n > 0) {
      total += n;
      where.push(`${f}×${n}`);
    }
  }
  if (total === 1 && where.length === 1 && where[0].startsWith(`${OWNER}×`)) {
    ok(`правило: граница партиции — выражение написано один раз (${OWNER})`);
  } else {
    fail(
      `правило: граница партиции — вхождений ${total} (${where.join(", ") || "ни одного"}), ` +
        `ожидалось одно в ${OWNER}`,
    );
  }
}

// ── 5.2 Правило, написанное один раз: метка уборки ─────────────────────────────────────
//
// Метка «уборка уже на мне» ставится в `req.context` при удалении человека, а хук
// `afterDelete` коллекции `users` смотрит на неё, чтобы не убрать за собой дважды.
//
// Имя ключа было написано в двух видах: константой `ERASURE_CONTEXT_KEY` в модуле и
// литералом `req.context?.erasureBasis` в хуке. Правка одного места ничего не сказала бы
// второму — и случись она, хук перестал бы видеть метку: уборка выполнилась бы ВТОРОЙ раз,
// то есть по два ряда в журнале уничтожения на одного человека. Журнал этот — доказательство
// исполнения срока, то есть ложь в нём хуже пропуска.
//
// Проверка: имя ключа в коде встречается РОВНО ОДИН РАЗ — в модуле-владельце, — а хук
// берёт каноническую константу. Ищется по КОДУ (комментарии выкинуты): иначе упоминание
// в объяснении считалось бы за копию.
{
  const NEEDLE = "erasureBasis";
  const OWNER = "lib/account-retention.ts";
  let total = 0;
  const where = [];
  for (const [f, code] of codeByFile) {
    const n = code.split(NEEDLE).length - 1;
    if (n > 0) {
      total += n;
      where.push(`${f}×${n}`);
    }
  }
  if (total === 1 && where.length === 1 && where[0].startsWith(`${OWNER}×`)) {
    ok(`правило: метка уборки — имя ключа написано один раз (${OWNER})`);
  } else {
    fail(
      `правило: метка уборки — вхождений имени ключа ${total} (${where.join(", ") || "ни одного"}), ` +
        `ожидалось одно в ${OWNER}`,
    );
  }
  const hook = codeByFile.get("collections/Users.ts") ?? "";
  if (/ERASURE_CONTEXT_KEY/.test(hook) && /from "\.\.\/lib\/account-retention\.ts"/.test(hook)) {
    ok("правило: метка уборки — хук коллекции берёт каноническую константу");
  } else {
    fail("правило: метка уборки — хук коллекции берёт каноническую константу ERASURE_CONTEXT_KEY");
  }
}

// ── 5.3 Линза: функция названа у своего модуля ───────────────────────────────────────
//
// Линза — карта проекта, и она обязана быть правдивой не только про ФАЙЛЫ, но и про то,
// что в них живёт. Гейт выше проверял, что модуль НАЗВАН в карте, — но не проверял, что
// названная в его строке функция действительно его. Расхождение было и молчало: строка
// `lib/sites.ts` приписывала ему `publicOrigin()`, а функция живёт в `lib/oidc.ts`
// (это видно и по `docs/AUTH_ESA.md`, который говорил верно). Читатель карты искал
// адрес возврата после входа там, где его нет, — а «линза не лжёт» (AGENTS.md,
// постулат 3) держалось на честности автора, а не на гейте.
//
// ⚠️ Форма записи строгая и однозначная: функция названа в строке инвентаря как `имя(` —
// скобка ВНУТРИ кавычек. Такая запись однозначно означает «эта функция этого модуля».
// Другие формы (`имя` без скобок, `имя`/`имя2`) — упоминание, а не атрибуция, и гейт их
// не трогает: иначе он ловил бы «`Origin`/`Host`» в описании правила.

{
  const BACKTICK = String.fromCharCode(96);
  const rows = lens.split("\n").filter((ln) => ln.startsWith("|"));
  let checked = 0;
  let wrong = 0;
  for (const row of rows) {
    const cells = row.split("|").map((c) => c.split(BACKTICK).join("").trim());
    const file = cells[1] || "";
    if (!/\.(ts|tsx|mjs)$/.test(file)) continue;
    if (!existsSync(path.join(ROOT, file))) continue;
    // Названные в строке функции — только форма `имя(`.
    const names = [...row.matchAll(new RegExp(`${BACKTICK}([A-Za-z_$][A-Za-z0-9_$]*)\\(`, "g"))]
      .map((m) => m[1]);
    if (names.length === 0) continue;
    const code = read(file);
    for (const name of new Set(names)) {
      checked += 1;
      const exported = new RegExp(
        `export\\s+(?:async\\s+)?function\\s+${name}\\b` + "|" +
          `export\\s+(?:const|let|var|class)\\s+${name}\\b` + "|" +
          `export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
      ).test(code);
      if (exported) ok(`линза: ${name}() — в своём модуле ${file}`);
      else {
        fail(`линза: в строке ${file} названа функция ${name}(), но такого экспорта в модуле нет`);
        wrong += 1;
      }
    }
  }
  if (wrong === 0) ok(`линза: функции названы у своих модулей (проверено ${checked})`);
}

// ── 5.4 Проверка происхождения: заголовки читает одно место ─────────────────────────────
//
// Чужая страница по зоне `вмалмыже.рф` может подсунуть браузеру запрос от имени
// вошедшего человека: кука `__Host-` host-only, но `SameSite=Lax` соседа по зоне не
// останавливает. Отличает такой запрос только `Origin` — а если его нет, то
// `Sec-Fetch-Site`.
//
// Правило живёт в `lib/request-origin.ts`. К нему приходят заголовки из `proxy.ts` —
// клей, а не второе решение. Гейт `check:authz` гоняет правило таблицей случаев.
//
// ⚠️ Проверяется не только «правило определено один раз» (это делает список примитивов
// выше), но и КТО ЧИТАЕТ ЗАГОЛОВКИ. Второе место, читающее `Origin`/`Sec-Fetch-Site` и
// решающее по ним, — это копия правила: она может разойтись с канонической молча, и гейт
// на «определение одно» этого не поймает. Заголовки читает ТОЛЬКО клей (`proxy.ts`):
// правило получает их готовыми аргументами, а всё остальное приложение о происхождении
// запроса не знает и знать не должно.
{
  const READER = "proxy.ts";
  const NEEDLES = [
    /headers\.get\(\s*["'`]origin["'`]\s*\)/i,
    /headers\.get\(\s*["'`]sec-fetch-site["'`]\s*\)/i,
  ];
  const foreign = [];
  for (const [f, code] of codeByFile) {
    if (f === READER) continue;
    if (NEEDLES.some((re) => re.test(code))) foreign.push(f);
  }
  if (foreign.length === 0) {
    ok(`правило: проверка происхождения — заголовки читает только ${READER}`);
  } else {
    fail(
      `правило: проверка происхождения — заголовки читают ещё и в: ${foreign.join(", ")} — ` +
        `это копия правила`,
    );
  }
}

// ── 5.5 Признак «поле карточки — номер»: копия правила ищется ВЕЗДЕ ──────────────────────
//
// ⚠️ Прежде копия этого правила искалась по СПИСКУ ДВУХ адресов (`lib/comments.ts` и
// `components/CallPhones.tsx`). Список закрытый, и копия в другом месте проходила молча:
// правило «поле без цифр — не номер» было написано ещё в `lib/entry-edits.ts`,
// `components/EntryComments.tsx`, `lib/karma.ts` и в двух роутах — а гейт об этом не знал.
// Правка признака в `lib/phone-key.ts` ничего не сказала бы тем пяти местам.
//
// Теперь копия ищется по ВСЕМ файлам: сравнение результата `phoneKey(...)` с ключом
// организации (`ORG_KEY` или пустой строкой) — это и есть копия признака.
//
// ⚠️ Сравнение колонки БАЗЫ (`phone_key`) с `ORG_KEY` — НЕ копия: это значение, а не правило.
// Поэтому сравнение считается копией только тогда, когда слева — прямой вызов `phoneKey(...)`
// или переменная, которой присвоен результат такого вызова.
{
  const OWNER = "lib/phone-key.ts";
  const CALL = /phoneKey\s*\([^()]*\)/;
  const ORG = 'ORG_KEY|""|\'\'';
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    // Переменные, которым присвоен результат phoneKey(...).
    const vars = new Set();
    for (const m of code.matchAll(/(?:^|[^\w.$])([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*?\bphoneKey\s*\(/g)) {
      vars.add(m[1]);
    }
    const re = new RegExp(
      `([A-Za-z_$][\\w$]*|${CALL.source})\\s*[!=]==?\\s*(${ORG})` +
        `|(${ORG})\\s*[!=]==?\\s*([A-Za-z_$][\\w$]*|${CALL.source})`,
      "g",
    );
    for (const m of code.matchAll(re)) {
      const left = m[1] ?? m[3];
      const right = m[2] ?? m[4];
      const isRule = (s) => CALL.test(s) || vars.has(s);
      if (isRule(left) || isRule(right)) copies.push(`${f}: ${left} … ${right}`);
    }
  }
  if (copies.length === 0) {
    ok("правило: признак «поле — номер» — копий нет (сравнений phoneKey с ключом организации вне владельца нет)");
  } else {
    fail(
      `правило: признак «поле — номер» — своя копия правила в: ${copies.join(", ")} — ` +
        `признак живёт в ${OWNER}, а копия в потребителе ничего ему не скажет`,
    );
  }
}

// ── 5.6 Экспорт без читателя — мёртвый код, который читается как контракт ───────────────
//
// Правило проекта: экспорт, у которого нет ни одного читателя, — мёртвый код. Он ничего
// не делает, но читается как часть контракта модуля, и правка модуля потом ломает
// того, кто на этот экспорт посмотрел.
//
// ⚠️ Раньше это правило применялось дважды и руками: `detachUserReferences`
// (`lib/account-retention.ts`) и `MAX_TEXT` (`lib/track-chat.ts`) — перестали быть
// экспортами, потому что читателей не было. А двадцать пять других экспортов остались:
// правило было написано, но не обеспечено.
//
// Проверка: экспорт из `lib/`, на который нет ни одной ссылки в отслеживаемых файлах.
// Читателем считается и гейт (`scripts/check-track.mjs` зовёт модули как настоящие
// потребители) — он часть проекта, и его ссылки тоже делают экспорт живым.
//
// ⚠️ И ПЕРЕЭКСПОРТЫ (`export { … }`) — это тоже экспорты, и раньше правило их не видело:
// оно смотрело только на `export const|function|class|let`. А переэкспорт — это экспорт:
//
//   • у правила он даёт ВТОРОЙ путь импорта (гейт §5.23 его теперь запрещает);
//   • без читателей он мёртвый код, который читается как часть контракта модуля.
//
// Живой пример (найдено в промте КАРМАНА #914): `lib/oidc.ts` переэкспортировал
// `DEFAULT_ISSUER` из владельца `lib/esa-issuer.mjs`, и читателей у реэкспорта не было
// НИ ОДНОГО: `next.config.mjs` берёт адрес у владельца напрямую, а остальной код берёт у
// `lib/oidc.ts` другое (`oidcConfig`, `publicOrigin`). Правило «экспорт без читателя» это
// пропустило молча — а объявляло, что мёртвых экспортов нет.
//
// ⚠️ Читатель у переэкспорта — ТОТ, КТО ИМПОРТИРУЕТ ИМЯ ОТ ЭТОГО МОДУЛЯ. Упоминание имени
// где-то ещё (в том числе у владельца правила) читателем не считается: владелец объявляет
// правило, а второй путь импорта всё равно остаётся.
{
  const EXPORT_RE = /^(?:export\s+)?(?:async\s+)?(?:function|const|class|let)\s+([A-Za-z0-9_]+)/gm;
  const dead = [];

  /** Ключ модуля: имя файла без расширения. `lib/comments.ts` и `@/lib/comments` — это он. */
  const moduleKey = (file) => file.replace(/\.(ts|tsx|mjs)$/, "");
  /** Куда указывает импорт из файла `from`: путь модуля относительно корня репозитория. */
  //
  // ⚠️ Здесь был баг, и он молчал. Для псевдонима `@/` приписывался лишний `lib/`:
  // `moduleKey(`lib/${spec.slice(2)}`)`. То есть `@/lib/session` превращался в `lib/lib/session`
  // и НИКОГДА не совпадал с ключом модуля `lib/session.ts` — а весь проект импортирует модули
  // через `@/…`. Правило «экспорт без читателя» не видело НИ ОДНОГО читателя из `@/`: любой
  // такой импорт выглядел как отсутствие читателя. Ошибку не показывал никто — гейт «просто»
  // объявлял мёртвым то, чему читатель был.
  function resolveImport(from, spec) {
    // `@/lib/session` → `lib/session`: псевдоним `@/` — это корень репозитория, а не `lib/`.
    if (spec.startsWith("@/")) return moduleKey(spec.slice(2));
    if (spec.startsWith(".")) return moduleKey(path.posix.join(path.posix.dirname(from), spec));
    return null; // пакет из node_modules — не наш модуль
  }

  // ── Кто читает экспорт ──
  //
  // ⚠️ Что было. Читателем обычного экспорта считалось ЛЮБОЕ упоминание его имени в любом
  // другом отслеживаемом файле: `new RegExp(`\\b${name}\\b`).test(other)`. То есть читателем
  // был и настоящий импорт, и случайное совпадение в строковом литерале, и совпадение в
  // начале длинного имени (`MAX_LEN` внутри `MAX_LENGTH`), и имя, написанное в соседнем
  // модуле вообще без связи с этим экспортом. Правило объявляло «каждый экспорт из lib/
  // кем-то используется» — а проверяло не использование, а совпадение букв. Мёртвый
  // экспорт, чьё имя случайно повторялось где-то в репозитории, проходил гейт молча.
  //
  // Теперь читатель — ИМПОРТ. Перечислены все формы, которыми модуль читают:
  //   • `import { A } from "…"` и `import { type A } from "…"` — именной импорт;
  //   • `import * as m from "…"` — модуль целиком: читает ВСЕ его экспорты;
  //   • `export { A } from "…"` — переэкспорт: читает `A` у источника;
  //   • `export * from "…"` — читает все экспорты источника;
  //   • `const { A } = await import("…")` — динамический импорт с разбором;
  //   • `const m = await import("…")` — динамический импорт модуля: читает все экспорты.
  //
  // ⚠️ Импорт по умолчанию (`import X from "…"`) именованные экспорты НЕ читает: он берёт
  // только `export default`. Учитывать его нечего — иначе гейт считал бы живым любой экспорт
  // модуля, который кто-то импортировал целиком.
  const readersByModule = new Map();

  /** Пометить модуль-источник: имя `name` прочитано (или `all` — читаются все экспорты). */
  function markReader(sourceKey, name, all = false) {
    if (!sourceKey) return;
    let entry = readersByModule.get(sourceKey);
    if (!entry) {
      entry = { names: new Set(), all: false };
      readersByModule.set(sourceKey, entry);
    }
    if (all) entry.all = true;
    else entry.names.add(name);
  }

  /** Имена из списка импорта: `A`, `type B`, `C as D` → исходные имена `A`, `B`, `C`. */
  function importedNames(list) {
    return list
      .split(",")
      .map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim())
      .filter((s) => /^[A-Za-z0-9_$]+$/.test(s));
  }

  for (const [g, other] of codeByFile) {
    // Именной импорт: `import { A, type B, C as D } from "…"` (и `import D, { A } from "…"`).
    const namedImportRe =
      /\bimport\s+(?:type\s+)?(?:[A-Za-z0-9_$]+\s*,\s*)?\{([^{}]*)\}\s*from\s*["']([^"']+)["']/g;
    for (const im of other.matchAll(namedImportRe)) {
      const key = resolveImport(g, im[2]);
      for (const n of importedNames(im[1])) markReader(key, n);
    }
    // Импорт модуля целиком: `import * as m from "…"` — читает ВСЕ экспорты.
    const namespaceImportRe =
      /\bimport\s+(?:[A-Za-z0-9_$]+\s*,\s*)?\*\s+as\s+[A-Za-z0-9_$]+\s+from\s*["']([^"']+)["']/g;
    for (const im of other.matchAll(namespaceImportRe)) {
      markReader(resolveImport(g, im[1]), null, true);
    }
    // Переэкспорт с источником: `export { A } from "…"` — читает `A` у источника.
    for (const im of other.matchAll(/\bexport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
      const key = resolveImport(g, im[2]);
      for (const n of importedNames(im[1])) markReader(key, n);
    }
    // `export * from "…"` — читает все экспорты источника.
    for (const im of other.matchAll(/\bexport\s*\*\s*from\s*["']([^"']+)["']/g)) {
      markReader(resolveImport(g, im[1]), null, true);
    }
    // Динамический импорт с разбором: `const { A } = await import("…")`.
    //
    // ⚠️ Внутри скобок — `[^{}]*`, а НЕ `[^}]*`. Жадный `[^}]*` перескакивал через `}` и
    // захватывал в имя ЧУЖУЮ разборку: в `scripts/check-track.mjs` матч захватывал
    // «\n      const { rankHot » — и имя `rankHot` отбрасывалось как не-имя. То есть живой
    // экспорт, который читает гейт, выглядел мёртвым — а правило тем временем объявляло
    // мёртвые экспорты там, где их нет. Теперь в скобках только то, что между ними.
    for (const im of other.matchAll(/\{([^{}]*)\}\s*=\s*await\s+import\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      const key = resolveImport(g, im[2]);
      for (const n of importedNames(im[1])) markReader(key, n);
    }
    // Динамический импорт модуля: `const m = await import("…")` — читает все экспорты.
    const dynImportRe =
      /\b(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*await\s+import\s*\(\s*["']([^"']+)["']\s*\)/g;
    for (const im of other.matchAll(dynImportRe)) {
      markReader(resolveImport(g, im[1]), null, true);
    }
  }

  // ⚠️ Переэкспорты: `export { A, B }` и `export { A } from "…"`.
  //
  // Имя берётся из списка в фигурных скобках. `type ` — не часть имени, а вид импорта;
  // `X as Y` — экспортируется `Y`.
  const REEXPORT_RE = /^export\s*\{([^}]*)\}\s*(?:from\s*["']([^"']+)["'])?/gm;
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("lib/")) continue;
    const readers = readersByModule.get(moduleKey(f));
    const read = (name) => Boolean(readers && (readers.all || readers.names.has(name)));

    for (const m of code.matchAll(EXPORT_RE)) {
      const name = m[1];
      // Определение с `export` — экспорт; без `export` — локальное, и оно не мёртвое.
      const isExported = new RegExp(`^export\\s+(?:async\\s+)?(?:function|const|class|let)\\s+${name}\\b`, "m").test(code);
      if (!isExported) continue;
      if (!read(name)) dead.push(`${f}: ${name}`);
    }

    for (const m of code.matchAll(REEXPORT_RE)) {
      const names = m[1]
        .split(",")
        .map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop().trim())
        .filter((s) => /^[A-Za-z0-9_]+$/.test(s));
      for (const name of names) {
        // Читатель — тот, кто ИМПОРТИРУЕТ это имя ОТ ЭТОГО модуля.
        if (!read(name)) dead.push(`${f}: ${name} (переэкспорт без читателя)`);
      }
    }
  }

  if (dead.length === 0) {
    ok(
      "правило: экспорт без читателя — таких нет (каждый экспорт из lib/ импортируется кем-то)",
    );
  } else {
    fail(
      `правило: экспорт без читателя — мёртвый код, который читается как контракт: ${dead.join(", ")} — ` +
        `либо найдите ему читателя, либо уберите export`,
    );
  }
}

// ── 5.7 Псевдоним устройства: копия правила ищется ПО ВСЕМ файлам ─────────────────────────
//
// ⚠️ Что было. Линза называет `deviceRef` общим примитивом («Три механизма оценок
// остаются разными»), и скилл проекта называет его же, — а гейт на него не смотрел.
// Копия правила, то есть свой HMAC от install_id в потребителе, проходила молча.
//
// ⚠️ Что считается копией: место, где от `installId` считается ХЭШ. Это и есть псевдоним
// устройства — независимо от того, как он назван и куда подставлен. «Свой хэш от
// install_id» — это ровно та копия, о которой речь.
//
// ⚠️ `lib/track-crypto.ts` — исключение, и не по недосмотру: там `installRef`, псевдоним
// УСТАНОВКИ для схемы поездок. Это другое правило: другой ключ (мастер-ключ трасс, а не
// `PAYLOAD_SECRET`), другое назначение, свой срок, и линза называет его отдельно.
{
  const OWNER = "lib/crowd-signals.ts";
  const ALLOWED = new Set([OWNER, "lib/track-crypto.ts"]);
  const HASH_OF_INSTALL = /update\(\s*[^)]*\binstallId\b/;
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (ALLOWED.has(f)) continue;
    if (HASH_OF_INSTALL.test(code)) copies.push(f);
  }
  if (copies.length === 0) {
    ok("правило: псевдоним устройства — хэш от install_id считается только у владельца");
  } else {
    fail(
      "правило: псевдоним устройства — свой хэш от install_id в: " + copies.join(", ") +
        " — это копия правила, и «один голос с одного устройства» разъедется",
    );
  }
}

// ── 5.8 Текстовые файлы без битых символов ───────────────────────────────────────────────
//
// ⚠️ Символ замены U+FFFD в тексте — это оборванная запись файла: вместо слова «сессия»
// там два символа замены, и читать нечего. Канон (AGENTS.md) про битую запись знает, но
// проверки не было: NUL-байт видно глазами по `Bin` в diff'е, а U+FFFD — это уже готовый
// UTF-8, и diff показывает его обычной правкой текста. Слово при этом нечитаемо — и
// человеку, и модели, а текст здесь — канон проекта и правила доступа.
//
// ⚠️ Сам гейт проверяется тоже, и это не формальность: символ замены в комментарии
// гейта означал бы, что правило нарушено прямо в том файле, который его проверяет.
//
// ⚠️ Проверка идёт по ВСЕМ текстовым файлам репозитория, а не по списку адресов: список
// закрытый — значит копия прошла бы молча. Бинарные файлы (карта, иконки, шрифты)
// отсеиваются по расширению.
{
  const TEXT_EXT = new Set([
    ".ts", ".tsx", ".mjs", ".js", ".cjs", ".json", ".md", ".yml", ".yaml",
    ".css", ".scss", ".html", ".txt", ".sh", ".conf", ".example", ".toml",
  ]);
  const SKIP_DIRS = new Set([
    ".git", "node_modules", ".next", ".vscode", "public/map", "public/icons",
    // Рабочие копии других агентов: это ЧУЖАЯ территория, и в проверку она не входит.
    ".claude/worktrees",
  ]);
  const broken = [];
  let checked = 0;
  const visit = (dir) => {
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      // Каталог не читается — пропускаем, а не роняем гейт.
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const r = rel(full);
      if (SKIP_DIRS.has(r)) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        // ⚠️ Битая ссылка (dangling symlink) — `stat` на ней бросает ENOENT. Обход не
        // должен ронять проверку: битая ссылка в чужом каталоге — не наш текст.
        continue;
      }
      if (st.isDirectory()) visit(full);
      else if (TEXT_EXT.has(path.extname(name).toLowerCase())) {
        checked += 1;
        if (readFileSync(full, "utf8").includes("\uFFFD")) broken.push(r);
      }
    }
  };
  visit(ROOT);
  if (broken.length === 0) {
    ok(`правило: битых символов нет (проверено ${checked} текстовых файлов)`);
  } else {
    fail(
      "правило: битые символы (U+FFFD) в: " + broken.join(", ") +
        " — файл записан с оборванной кодировкой; слова нечитаемы",
    );
  }
}

// ── 5.9 Границы форм и поездки: одно правило — один экземпляр ──────────────────────────
//
// Граница формы — правило, о котором должны знать и сервер, и клиент: сервер обрезает по
// ней значение, а браузер не даёт ввести больше. Пока число написано в обоих местах,
// правка одной половины разъезжается с другой МОЛЧА: сервер тихо обрезает, а форма
// показывает другое. Потолок цен у карточки и текст отказа «не больше 30 работников»
// стоили дороже всего: первый терял цены без объяснения, второй показывал неверное
// правило.
//
// ⚠️ Копия ищется ПО ВСЕМ файлам, а не по списку адресов (тот же урок, что в §5.5 и §5.7):
// список закрытый — значит копия в третьем месте проходит молча.
//
// ⚠️ Числа, которые НЕ граница, в список не попадают. «Не меньше двух символов» (клиент
// меряет сырое значение, сервер — обрезанное, и сводить их изменило бы внешнее поведение)
// и «адрес короче трёх символов» — это ДРУГИЕ правила. Поэтому тройка («номеров за
// предложение») ловится по форме, а не по числу.

const LIMIT_GROUPS = [
  {
    what: "границы форм",
    owner: "lib/form-limits.ts",
    constants: [
      ["MAX_ADDRESS", 200],
      ["MAX_PHONE", 30],
      ["MAX_NOTE", 300],
      ["MAX_ORG_NAME", 120],
      ["MAX_SUGGEST_PHONES", 3],
      ["MAX_SEARCH_QUERY", 80],
      ["MAX_ORG_QUERY", 80],
      // ⚠️ Граница запроса адресного поиска (`/api/search?q=`). Её ввёл промт КАРМАНА #901
      // (2026-12-02) — и в реестр она НЕ попала: в списке стояли два соседних поиска, а
      // третий забыли. То есть «все границы в одном реестре» (промт КАРМАНА #908) было
      // неправдой: реестр проверял две трети границ поиска, а третья граница жила сама по
      // себе — и копия её числа в третьем месте прошла бы молча.
      ["MAX_ADDRESS_QUERY", 80],
      ["MAX_DESCRIPTION", 600],
      ["MAX_HOURS", 120],
      ["MAX_PRICES", 20],
      ["MAX_PRICE_LABEL", 80],
      ["MAX_PRICE_VALUE", 40],
      ["MAX_WORKERS", 30],
      ["MAX_WORKER_NAME", 60],
    ],
    users: [
      ["lib/market.ts", /from "\.\/form-limits\.ts"/],
      ["lib/ratings.ts", /from "\.\/form-limits\.ts"/],
      ["lib/entry-edits.ts", /from "\.\/form-limits\.ts"/],
      ["app/(app)/api/suggest/route.ts", /from "@\/lib\/form-limits"/],
      ["app/(app)/api/order/route.ts", /from "@\/lib\/form-limits"/],
      ["app/(app)/api/cabinet/route.ts", /from "@\/lib\/form-limits"/],
      ["app/(app)/api/orgs/route.ts", /from "@\/lib\/form-limits"/],
      ["app/(app)/api/search/route.ts", /from "@\/lib\/form-limits"/],
      ["components/AddressSearch.tsx", /from "@\/lib\/form-limits"/],
      ["app/(app)/nomera/page.tsx", /from "@\/lib\/form-limits"/],
      ["components/CabinetOwner.tsx", /from "@\/lib\/form-limits"/],
      ["components/CabinetWorkers.tsx", /from "@\/lib\/form-limits"/],
      ["components/SuggestForm.tsx", /from "@\/lib\/form-limits"/],
      ["components/OrgPicker.tsx", /from "@\/lib\/form-limits"/],
      ["components/EntryActions.tsx", /from "@\/lib\/form-limits"/],
    ],
  },
  {
    // Пределы поездочного контура — сервер отказывает, клиент режет, и число одно.
    //
    // ⚠️ Все три предела, которые живут в этом модуле, стоят ЗДЕСЬ, в одном реестре.
    // Прежде `MAX_BATCH` и `MAX_TEXT` лежали в общем списке примитивов, а `MAX_LABEL` и
    // `MAX_CONTACT_PHONE` — здесь: то есть одно и то же («числовая граница продукта»)
    // жило в двух списках, и правило «граница определена один раз» проверялось двумя
    // разными кусками кода. Теперь реестр один, и проверка одна.
    what: "границы поездки",
    owner: "lib/track-limits.ts",
    constants: [
      // Предел пачки точек: сервер отвечает на пачку больше предела отказом, а клиент режет
      // очередь на пачки того же размера.
      //
      // ⚠️ Копия границы — срез своим числом, и ищется ПО ВСЕМ файлам: список закрытый
      // (раньше — ровно один адрес, `components/TripRecorder.tsx`) означал бы, что копия
      // в третьем месте прошла бы молча.
      ["MAX_BATCH", 500, { copy: (v) => new RegExp(`slice\\(0,\\s*${v}\\s*\\)`) }],
      // Предел длины сообщения в переписке. Форма в форме (`maxLength={500}`) ловится
      // общим правилом ниже — числом границ; здесь — сравнение длины руками.
      //
      // ⚠️ Число ТОЧНОЕ (500), а не «5xx»: в проекте есть другое правило с числом 512
      // (`lib/safe-next.ts`, длина адреса возврата), и «5xx» поймало бы его.
      ["MAX_TEXT", 500, { copy: (v) => new RegExp(`\\.length\\s*(?:>|>=)\\s*${v}\\b`) }],
      ["MAX_LABEL", 40],
      ["MAX_CONTACT_PHONE", 20],
      // Потолок переписки в одной поездке: сколько можно написать — столько и видно. Число
      // одно и на запись, и на окно чтения; окно чтения отдельно было написано руками (200),
      // и первые сто сообщений поездки не видел никто (см. §5.37).
      ["MAX_PER_TRIP", 300],
    ],
    users: [
      ["lib/track-trips.ts", /from "\.\/track-limits\.ts"/],
      ["lib/track-client.ts", /from "\.\/track-limits\.ts"/],
      ["lib/track-share.ts", /from "\.\/track-limits\.ts"/],
      ["lib/track-chat.ts", /from "\.\/track-limits\.ts"/],
      ["app/(app)/api/track/route.ts", /from "@\/lib\/track-limits"/],
      ["app/(app)/api/t/[lookup]/chat/route.ts", /from "@\/lib\/track-limits"/],
      ["components/ShareTripPanel.tsx", /from "@\/lib\/track-limits"/],
      ["components/TripChat.tsx", /from "@\/lib\/track-limits"/],
    ],
  },
  {
    // Потолок записей справочника на странице `/nomera`: одно число, две половины правила —
    // сам срез выборки и порог подписи «500+ номеров» на полке. Число было написано в
    // двух файлах, и правка одной половины разъезжалась с другой молча: страница отдавала
    // бы 500 записей, а подпись обещала бы «300+» (или наоборот).
    //
    // ⚠️ Копия правила ищется ПО ВСЕМ файлам: прежде гейт смотрел ровно один адрес — саму
    // страницу, — а копия в третьем месте проходила молча.
    //
    // ⚠️ Срез ГЛАВНОЙ — второе правило этой семьи, и до промта КАРМАНА #1394 оно стояло в
    // странице голым числом (`limit: 300`): у него не было ни владельца, ни причины, а
    // гейт проходил — он искал копию числа 500, а вторая половина правила имела ДРУГОЕ
    // число. Теперь у обоих срезов есть владелец, и потолок чтения из Payload без владельца
    // ловит §5.59.
    what: "срезы записей справочника",
    owner: "lib/shelves.ts",
    constants: [
      ["DIRECTORY_SLICE", 500, { copy: (v) => new RegExp(`limit:\\s*${v}\\b`) }],
      // Срез главной: карточки категорийного домена и кандидаты «быстрого набора» (одно
      // чтение на обе нужды). Своей формы копии у него нет — числовой потолок чтения из
      // Payload ловит §5.59, и там у каждого числа должна быть причина.
      ["HOME_SLICE", 300],
    ],
    users: [
      ["app/(app)/nomera/page.tsx", /from "@\/lib\/shelves"/],
      ["app/(app)/page.tsx", /from "@\/lib\/shelves"/],
    ],
  },
];

for (const g of LIMIT_GROUPS) {
  // 1. Правило определено РОВНО ОДИН РАЗ — у владельца.
  for (const [name] of g.constants) {
    const defined = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defined.length === 1 && defined[0] === g.owner) {
      ok(`граница: ${name} — определена один раз (${g.owner})`);
    } else {
      fail(
        `граница: ${name} — определений ${defined.length} (${defined.join(", ") || "ни одного"}), ` +
          `ожидался один в ${g.owner}`,
      );
    }
  }
  // 2. Потребители берут канонический экземпляр, а не свою копию.
  for (const [file, re] of g.users) {
    const code = codeByFile.get(file);
    if (code === undefined) fail(`граница: ${g.what} — потребитель ${file} не найден`);
    else if (re.test(code)) ok(`граница: ${g.what} — ${file} берёт канонический экземпляр`);
    else fail(`граница: ${g.what} — ${file} не берёт канонический экземпляр`);
  }
}

// 3. Копия правила — число, написанное руками там, где граница.
//
// ⚠️ Одно число может означать несколько РАЗНЫХ правил (80 — это и название цены, и длина
// поискового запроса), и потому запрещено писать руками ЛЮБОЕ из чисел границ: правило
// обязано быть названо. Иначе «снизь потолок цен — и обрезка поехала».
//
// ⚠️ Позиции — те, где границу пишут числом: атрибут поля в форме, длина при чтении тела
// запроса и обрезка по границе. Другие числа (минимальная длина, длина строки в журнале)
// сюда не попадают — иначе гейт ругался бы на чужое правило.
{
  const LIMIT_VALUES = [...new Set(LIMIT_GROUPS.flatMap((g) => g.constants.map(([, v]) => v)))]
    .filter((v) => v !== 3);
  const positions = [
    (v) => new RegExp(`maxLength=\\{\\s*${v}\\s*\\}`),
    (v) => new RegExp(`minLength=\\{\\s*${v}\\s*\\}`),
    (v) => new RegExp(`textOf\\(\\s*[^,()]+,\\s*${v}\\s*\\)`),
  ];
  const copies = [];
  for (const [f, code] of codeByFile) {
    for (const v of LIMIT_VALUES) {
      for (const pos of positions) {
        if (pos(v).test(code)) copies.push(`${f}: число ${v} написано руками`);
      }
    }
  }
  // Обрезка по границе — сильнее всех: обрезать можно по десяткам причин, и потому
  // проверяется она у тех, кто берёт границы из канонического модуля.
  //
  // ⚠️ Числа, у которых есть СВОЯ форма копии, этой проверкой не ловятся: своя форма
  // строже (ловит копию в ЛЮБОМ файле, а не только у того, кто взял границу из
  // канонического модуля) — иначе одна и та же копия дала бы два сообщения.
  const OWN_FORM_VALUES = new Set(
    LIMIT_GROUPS.flatMap((g) => g.constants.filter((c) => c[2]?.copy).map((c) => c[1])),
  );
  for (const g of LIMIT_GROUPS) {
    const base = g.owner.split("/").pop().replace(/\.ts$/, "");
    const importRe = new RegExp(`from\\s+["'][^"']*${base}(\\.ts)?["']`);
    for (const [f, code] of codeByFile) {
      if (!importRe.test(code)) continue;
      for (const v of LIMIT_VALUES) {
        if (OWN_FORM_VALUES.has(v)) continue;
        if (new RegExp(`slice\\(0,\\s*${v}\\s*\\)`).test(code)) copies.push(`${f}: обрезка до ${v} написана руками`);
      }
    }
  }
  // СВОЯ форма границы — та, что из числа не выводится: срез пачки, длина сообщения,
  // срез страницы справочника. Ищется ПО ВСЕМ файлам, а не по закрытому списку адресов:
  // список закрытый — значит копия в третьем месте прошла бы молча, а гейт отвечал бы
  // «своей копии границы нет» про весь продукт.
  for (const g of LIMIT_GROUPS) {
    for (const [name, v, form] of g.constants) {
      if (!form?.copy) continue;
      for (const [f, code] of codeByFile) {
        if (form.copy(v).test(code)) copies.push(`${f}: граница «${name}» написана руками`);
      }
    }
  }
  // Два правила, у которых форма сравнения своя: тройка «номеров за предложение» и
  // потолок цен. Одно число — разные правила, поэтому ловим по форме, а не по числу.
  const precise = [
    [/prices\.length\s*<\s*20\b/, "потолок цен у карточки"],
    [/phones\.length\s*(?:<|<=|>|>=|===|!==)\s*3\b/, "номеров за предложение"],
  ];
  for (const [f, code] of codeByFile) {
    for (const [re, what] of precise) {
      if (re.test(code)) copies.push(`${f}: ${what} — число написано руками`);
    }
  }

  const GROUP_NAMES = LIMIT_GROUPS.map((g) => g.what).join(", ");
  if (copies.length === 0) {
    ok(
      `правило: ${GROUP_NAMES} — копий нет (числа границ ` +
        `(${LIMIT_VALUES.join(", ")} и «номеров за предложение») написаны руками только в своём месте)`,
    );
  } else {
    fail(
      `правило: ${GROUP_NAMES} — своя копия правила в: ` + copies.join(", ") +
        " — граница живёт в своём модуле, а копия в потребителе ничего ему не скажет",
    );
  }
}

// ── 5.10 Порог «едем / стоим»: одно правило — один экземпляр ───────────────────────────
//
// Политика записи точек и лестница напоминаний спрашивают об одном и том же: «человек едет
// или стоит». Порог ответа один (`POLICY.stopSpeedMs`, `lib/track-sampling.ts`), и он должен
// быть один: пока число было написано в двух местах, правка политики разъезжалась с
// лестницой МОЛЧА — человек едет, а приложение спрашивает «вы ещё записываете?».
//
// ⚠️ Клиент держал свою копию (`IDLE.speedMs` в `components/TripRecorder.tsx`) и прямо
// говорил в комментарии, что это «та же величина, что в политике выборки». То есть автор
// знал, что правило одно, и всё равно продублировал его: правка порога в политике ничего
// не сказала бы лестнице.
//
// ⚠️ Копия ищется ПО ВСЕМ файлам (тот же урок, что в §5.5, §5.7 и §5.9): список адресов
// закрытый — значит копия в третьем месте прошла бы молча. Ловится и второе определение
// самого порога, и любое сравнение скорости с чем-то, кроме канонического экземпляра.
//
// ⚠️ И ещё одно: правило «едем/стоим» — это не только порог, но и ответ на вопрос «что
// браузер сказал про скорость». Ответ ТРИЗНАЧНЫЙ: «едет», «стоит» и «неизвестно» — и
// «неизвестно» это НЕ «стоит». Пока неизвестная скорость подставлялась как ноль, едущий
// человек записывался стоящим (точки стоянки с растущей длительностью), а трасса вырождалась
// в точку в минуту; лестница же при этом видела того же человека неподвижным и через три
// молчаливых напоминания закрывала поездку с причиной `idle` — а такая поездка РАСКРЫВАЕТ
// маршрут доверенному контакту.
//
// Поэтому правило живёт не числом, а ФУНКЦИЕЙ у владельца: `motionBySpeed` (что сказала
// скорость) и `isMoving` (едет ли человек — по скорости и по геометрии). Потребитель берёт
// правило у владельца, а не сравнивает скорость сам: сравнение скорости с порогом в
// потребителе — это и есть копия правила.
{
  const OWNER = "lib/track-sampling.ts";
  const CANON = "POLICY.stopSpeedMs";
  const canonRe = new RegExp(`${CANON.replace(".", "\\.")}\\b`);

  // 1. Правило определено ровно один раз — у владельца.
  const defined = [...codeByFile.entries()].filter(([, code]) => defOf("POLICY").test(code)).map(([f]) => f);
  if (defined.length === 1 && defined[0] === OWNER) {
    ok(`правило: порог «едем/стоим» — определён один раз (${OWNER})`);
  } else {
    fail(
      `правило: порог «едем/стоим» — определений ${defined.length} (${defined.join(", ") || "ни одного"}), ` +
        `ожидался один в ${OWNER}`,
    );
  }

  // 2. Правило «что сказала скорость» — один экземпляр, и он у владельца.
  for (const name of ["motionBySpeed", "isMoving"]) {
    const defs = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defs.length === 1 && defs[0] === OWNER) {
      ok(`правило: «едем/стоим» — ${name} определён один раз (${OWNER})`);
    } else {
      fail(
        `правило: «едем/стоим» — ${name} определений ${defs.length} ` +
          `(${defs.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
      );
    }
  }

  // 3. Потребители берут канонический экземпляр, а не свою копию.
  for (const [file, re] of [
    [OWNER, canonRe],
    ["components/TripRecorder.tsx", /from "@\/lib\/track-sampling"/],
    ["components/TripRecorder.tsx", /\bisMoving\s*\(/],
  ]) {
    const code = codeByFile.get(file);
    if (code === undefined) fail(`правило: порог «едем/стоим» — потребитель ${file} не найден`);
    else if (re.test(code)) ok(`правило: порог «едем/стоим» — ${file} берёт канонический экземпляр`);
    else fail(`правило: порог «едем/стоим» — ${file} не берёт канонический экземпляр`);
  }

  // 3. Копия правила — и второе определение порога, и сравнение скорости с чем-то своим.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f !== OWNER && /stopSpeedMs\s*:\s*[^,}\s]/.test(code)) {
      copies.push(`${f}: порог stopSpeedMs определён ещё раз`);
    }
    // Сравнение скорости с порогом. Равенство (`===`) сюда не попадает: проверка «браузер
    // дал скорость или нет» — это не порог стоянки.
    for (const m of code.matchAll(/\b(?:speedMs|speed)\s*(?:>=|<=|>|<)\s*([^;)\n,]+)/g)) {
      const rhs = m[1].trim();
      if (rhs !== CANON) copies.push(`${f}: скорость сравнивается с «${rhs}» — это своя копия порога`);
    }
    // ⚠️ Сравнение скорости с порогом В ПОТРЕБИТЕЛЕ — тоже копия правила: ответ на вопрос
    // «едет ли человек» живёт у владельца (`motionBySpeed`/`isMoving`), и потребитель,
    // который решает это сам, разойдётся с политикой записи снова — молча.
    if (f !== OWNER && /\b(?:speedMs|speed)\s*(?:>=|<=|>|<)\s*[^;)\n,]*stopSpeedMs/.test(code)) {
      copies.push(`${f}: скорость сравнивается с порогом в потребителе — правило живёт у владельца`);
    }
  }
  if (copies.length === 0) {
    ok(`правило: порог «едем/стоим» — копий нет (сравнение скорости идёт только с ${CANON})`);
  } else {
    fail(
      "правило: порог «едем/стоим» — своя копия в: " + copies.join(", ") +
        ` — порог живёт в политике записи (${OWNER}), а копия в потребителе ничего ей не скажет`,
    );
  }
}

// ── 5.11 Состояние записи поездки на клиенте: одно правило — один экземпляр ─────────────
//
// Что происходит с записанными точками ПОСЛЕ записи — тема этого раздела. Три правила
// жили в компоненте `components/TripRecorder.tsx` вместе с браузерной обвязкой, и все три
// были неисполнимы по отдельности:
//
//   • как очередь режется на пачки и как пачки уходят на сервер;
//   • что происходит, когда человек закрывает поездку (порядок «точки → закрытие»);
//   • что делает обращение к хранилищу, когда оно бросает.
//
// ⚠️ Правило доставки — одно на продукт, и копия в потребителе опаснее всего там, где её
// никто не видит. Своя нарезка очереди в компоненте — это копия правила: правка предела
// пачки в модуле ничего ей не сказала бы, и очередь резалась бы не так, как её принимает
// сервер. Свой ключ хранилища — то же самое: правило «где лежит очередь поездки» должно
// быть одно, иначе две половины поездки разъедутся (очередь пишется в один ключ, а
// читается из другого).
//
// ⚠️ Прямое обращение к `localStorage` в потребителе — тоже копия правила «хранилище не
// роняет действие человека»: единственное незащищённое обращение во всём репозитории
// было снятием сессии при завершении поездки, и бросок прерывал завершение на полпути —
// поездка на сервере уже закрыта, а экран продолжал показывать «идёт запись».
//
// Копия ищется ПО ВСЕМ файлам (тот же урок, что в §5.5, §5.7, §5.9, §5.10): список
// адресов закрытый — значит копия в третьем месте прошла бы молча.
{
  const OWNER = "lib/track-client.ts";
  const CONSUMER = "components/TripRecorder.tsx";
  // ⚠️ Правило «доступ к хранилищу не роняет действие человека» живёт теперь у своего
  // владельца (`lib/browser-store.ts`, §5.54) — а не здесь: узкий интерфейс `Store` был
  // спрятан в модуле про запись поездки, то есть правило продукта лежало у одного из его
  // потребителей, а остальные пять писали своё.
  const STORE_OWNER = "lib/browser-store.ts";

  // 1. Правила определены ровно один раз — у владельца.
  for (const name of ["createQueueRunner", "deliverThenClose"]) {
    const defined = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: доставка точек — «${name}» определён один раз (${OWNER})`);
    } else {
      fail(
        `правило: доставка точек — «${name}» определений ${defined.length} ` +
          `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
      );
    }
  }

  // 2. Потребитель берёт канонический экземпляр, а не свою копию.
  const consumer = codeByFile.get(CONSUMER);
  if (consumer === undefined) {
    fail(`правило: доставка точек — потребитель ${CONSUMER} не найден`);
  } else {
    for (const [what, re] of [
      ["импорт канонического модуля", /from "@\/lib\/track-client"/],
      ["отправитель очереди", /createQueueRunner/],
      ["порядок «точки → закрытие»", /deliverThenClose/],
    ]) {
      if (re.test(consumer)) ok(`правило: доставка точек — ${CONSUMER}: ${what}`);
      else fail(`правило: доставка точек — ${CONSUMER}: нет ${what}`);
    }
  }

  // 3. Копия правила — и по ключам хранилища, и по нарезке очереди, и по прямому
  //    обращению к хранилищу в потребителе.
  //
  // ⚠️ Комментарии в разметке (`{/* … */}`) вырезаются: `codeOnly` убирает только
  // строки-комментарии, а такой комментарий в JSX начинается с `{` — и остался бы в коде.
  // Он не правило, а объяснение, и поиск копии по нему давал бы ложный красный сигнал.
  const withoutJsxComments = (code) => code.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    const bare = withoutJsxComments(code);
    // Своя нарезка очереди на пачки — копия правила доставки.
    if (/\.slice\(0,\s*MAX_BATCH\)/.test(bare)) {
      copies.push(`${f}: очередь режется своей копией предела пачки`);
    }
    // Ключи хранилища поездки — определены в своём модуле.
    for (const key of ["taksi.trip.session", "taksi.trip.queue"]) {
      if (bare.includes(key)) copies.push(`${f}: ключ хранилища «${key}» написан ещё раз`);
    }
    // Прямое обращение к хранилищу в потребителе — копия правила «хранилище не роняет
    // действие человека».
    if (f === CONSUMER && /localStorage/.test(bare)) {
      copies.push(`${f}: прямое обращение к localStorage — правило хранения живёт в ${STORE_OWNER}`);
    }
  }
  if (copies.length === 0) {
    ok(`правило: состояние записи поездки — копий нет (владелец — ${OWNER})`);
  } else {
    fail(
      "правило: состояние записи поездки — своя копия в: " + copies.join(", ") +
        ` — правило живёт в ${OWNER}, а копия в потребителе ничего ему не скажет`,
    );
  }
}

// ── 5.12 Лестница напоминаний: одно правило — один экземпляр ───────────────────────────
//
// Лестница «вы ещё записываете?» — половина «мёртвой руки» (M0.A §5.3). Правило одно:
// «когда спросить человека». Ответил — забыл выключить; не ответил — повод для тревоги.
//
// ⚠️ Что было. Часы жили в компоненте `components/TripRecorder.tsx` тремя отдельными
// `useRef` (`movingSince`, `nagAt`, `nagCountRef`) плюс таблицей порогов `IDLE` — то есть
// правило «когда спросить» было написано в четырёх местах сразу. Правка одной половины
// ничего не сказала бы остальным, а само правило нельзя было ни прочитать целиком, ни
// проверить: состояние жило в React, и сценарий «человек стоит, а приложение молчит» был
// виден только глазами на живом прогоне.
//
// ⚠️ И главное — РАЗРЫВ ЗАПИСИ. Поездка переживает перезагрузку страницы (сессия лежит в
// хранилище), а часы не переживали ничего: после перезагрузки отсчёт был пуст, и лестница
// не срабатывала НИКОГДА — до первого зафиксированного движения. То есть вопрос «вы ещё
// записываете?» не задавался именно тем, чья поездка продолжалась после разрыва: человек
// забывал выключить запись, а поездка висела до серверного автозакрытия через шесть часов,
// и доверенный контакт всё это время видел тревогу и раскрытие маршрута вместо вопроса.
//
// Проверяются три вещи: правило определено один раз; у потребителя нет СВОИХ часов (три
// счётчика в `useRef` — это и была копия правила); и запись начинается в ОДНОМ месте, где
// же начинается отсчёт.
//
// ⚠️ Копия ищется ПО ВСЕМ файлам (тот же урок, что в §5.5, §5.7, §5.9, §5.10, §5.11):
// список адресов закрытый — значит копия в третьем месте прошла бы молча.
{
  const OWNER = "lib/track-idle.ts";
  const CONSUMER = "components/TripRecorder.tsx";

  // 1. Правило определено ровно один раз — у владельца.
  for (const name of ["newIdleState", "idleReset", "idleClear", "idleTick", "answerStillHere"]) {
    const defined = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: лестница напоминаний — «${name}» определён один раз (${OWNER})`);
    } else {
      fail(
        `правило: лестница напоминаний — «${name}» определений ${defined.length} ` +
          `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
      );
    }
  }

  // 2. Потребитель берёт канонический экземпляр, а не свою копию.
  const consumer = codeByFile.get(CONSUMER);
  if (consumer === undefined) {
    fail(`правило: лестница напоминаний — потребитель ${CONSUMER} не найден`);
  } else {
    if (/from "@\/lib\/track-idle"/.test(consumer)) {
      ok(`правило: лестница напоминаний — ${CONSUMER}: импорт канонического модуля`);
    } else {
      fail(`правило: лестница напоминаний — ${CONSUMER}: нет импорта канонического модуля`);
    }
    for (const name of ["idleReset", "idleTick", "answerStillHere"]) {
      if (new RegExp(`\\b${name}\\(`).test(consumer)) {
        ok(`правило: лестница напоминаний — ${CONSUMER}: зовёт «${name}»`);
      } else {
        fail(`правило: лестница напоминаний — ${CONSUMER}: не зовёт «${name}»`);
      }
    }
  }

  // 3. Своих часов у потребителя быть не должно. Три счётчика в `useRef` — это и была
  //    копия правила, из-за которой лестница не переживала разрыв записи.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    for (const name of ["movingSince", "nagAt", "nagCountRef"]) {
      if (new RegExp(`\\b${name}\\b`).test(code)) copies.push(`${f}: свои часы «${name}»`);
    }
  }
  if (copies.length === 0) {
    ok(`правило: лестница напоминаний — копий нет (часы живут в ${OWNER})`);
  } else {
    fail(
      "правило: лестница напоминаний — своя копия часов в: " + copies.join(", ") +
        ` — правило живёт в ${OWNER}, а копия в потребителе ничего ему не скажет`,
    );
  }

  // 4. Запись начинается в ОДНОМ месте — и там же начинается отсчёт.
  //
  // Пока мест было два (старт новой поездки и возобновление прерванной), возобновление
  // отсчёт не запускало — и лестница после перезагрузки страницы не срабатывала никогда.
  // Два места — это не «дублирование», а дыра: правило надо было повторить, а его не
  // повторили.
  if (consumer !== undefined) {
    const starts = [...consumer.matchAll(/setPhase\("recording"\)/g)];
    if (starts.length !== 1) {
      fail(
        `правило: лестница напоминаний — «запись начинается» в ${starts.length} местах, а должно быть в одном: ` +
          `второе место забудет запустить отсчёт неподвижности`,
      );
    } else {
      const block = enclosingBlock(consumer, starts[0].index);
      if (/idleReset\(/.test(block)) {
        ok("правило: лестница напоминаний — запись начинается в одном месте, и там же начинается отсчёт");
      } else {
        fail(
          "правило: лестница напоминаний — в месте, где начинается запись, не начинается отсчёт неподвижности: " +
            "лестница напоминаний не сработает никогда",
        );
      }
    }
  }
}

// ── 5.13 Ссылка «позвонить» и формат даты: одно правило — один экземпляр ─────────────────
//
// Два правила, которые до 2026-12-02 жили копиями в потребителях:
//
//   • «номер как цифры» (ссылка «позвонить») — четыре копии в компонентах плюс
//     серверная половина в `lib/track-chat.ts` (номер для связи поездки);
//   • «дата и время на экране» — четыре копии, и «только время» — ещё две.
//
// ⚠️ Копия ищется ПО ВСЕМ файлам (тот же урок, что в §5.5, §5.7, §5.9, §5.10, §5.11,
// §5.12): список адресов закрытый — значит копия в третьем месте прошла бы молча.
//
// ⚠️ Списка примитивов выше мало. Он проверяет, что правило ОПРЕДЕЛЕНО один раз и что
// потребитель импортирует канонический модуль. Но импорт есть и копия рядом — тоже
// есть: `components/CallPhones.tsx` звал `phoneKey` из канона и тут же держал свою
// функцию `telHref`. Поэтому здесь дополнительно: потребитель ЗОВЁТ канонический
// экземпляр, и копии правила нет нигде.
{
  // Правило 1: номер как цифры и ссылка «позвонить».
  {
    const OWNER = "lib/phone-key.ts";
    const CONSUMERS = [
      ["components/CallPhones.tsx", "telHref"],
      ["components/CabinetStaff.tsx", "telHref"],
      ["components/CabinetOwner.tsx", "telHref"],
      ["components/Favorites.tsx", "telHref"],
      ["components/TripChat.tsx", "telHref"],
      ["lib/track-chat.ts", "phoneDigits"],
    ];
    for (const [file, name] of CONSUMERS) {
      const code = codeByFile.get(file);
      if (code === undefined) {
        fail(`правило: ссылка «позвонить» — потребитель ${file} не найден`);
      } else if (new RegExp(`\\b${name}\\(`).test(code)) {
        ok(`правило: ссылка «позвонить» — ${file} зовёт «${name}»`);
      } else {
        fail(`правило: ссылка «позвонить» — ${file} не зовёт «${name}»`);
      }
    }
    // Своя чистка номера — копия правила. Ищется по ВСЕМ файлам.
    //
    // ⚠️ Проверка ловит не одну форму, а все, в которых «из номера убирается всё, чем
    // номер набрать нельзя»: и «оставить только цифры», и «выбросить всё, кроме цифр».
    // Прежде здесь стояла регулярка под ОДНУ форму (`replace(/[^\d+]/g`) — то есть под
    // прежнюю реализацию `phoneDigits` ровно. Правка владельца (а владелец теперь
    // оставляет только ВЕДУЩИЙ плюс) обнулила бы проверку: она искала бы дальше
    // выражение, которого в продукте больше нет, и молчала бы про копию, написанную
    // заново. Проверка, которая не может провалиться, хуже отсутствующей — она выглядит
    // работающей.
    const copies = [];
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      if (/replace\(\/(?:\\D|\[\^\\d|\[\^0-9)/.test(code)) copies.push(f);
    }
    if (copies.length === 0) {
      ok(`правило: ссылка «позвонить» — копий нет (номер чистится в ${OWNER})`);
    } else {
      fail(
        `правило: ссылка «позвонить» — своя чистка номера в: ${copies.join(", ")} — ` +
          `правило живёт в ${OWNER}, а копия в потребителе ничего ему не скажет`,
      );
    }
  }

  // Правило 2: дата и время на экране.
  {
    const OWNER = "lib/format.ts";
    const CONSUMERS = [
      ["components/CabinetStaff.tsx", "dateTimeRu"],
      ["components/CabinetComments.tsx", "dateTimeRu"],
      ["components/CabinetOwner.tsx", "dateTimeRu"],
      ["components/ReaderTime.tsx", "dateTimeRu"],
      ["components/ReaderTime.tsx", "timeRu"],
      ["components/TripView.tsx", "timeRu"],
      ["components/TripChat.tsx", "timeRu"],
    ];
    for (const [file, name] of CONSUMERS) {
      const code = codeByFile.get(file);
      if (code === undefined) {
        fail(`правило: дата на экране — потребитель ${file} не найден`);
      } else if (new RegExp(`\\b${name}\\(`).test(code)) {
        ok(`правило: дата на экране — ${file} зовёт «${name}»`);
      } else {
        fail(`правило: дата на экране — ${file} не зовёт «${name}»`);
      }
    }
    // Своя форматировка даты/времени — копия правила. Ищется по ВСЕМ файлам.
    //
    // ⚠️ «Только дата» (`toLocaleDateString`, `components/EntryComments.tsx`) — ДРУГОЕ
    // правило: оно пишется один раз, и ловить его здесь нельзя — слив разных правил в
    // одну проверку означал бы, что правка одного тихо меняет другое.
    const copies = [];
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      if (/toLocaleString\("ru-RU"/.test(code)) copies.push(`${f}: своя дата со временем`);
      if (/toLocaleTimeString\("ru-RU"/.test(code)) copies.push(`${f}: своё время`);
    }
    if (copies.length === 0) {
      ok(`правило: дата на экране — копий нет (формат живёт в ${OWNER})`);
    } else {
      fail(
        `правило: дата на экране — своя форматировка в: ${copies.join(", ")} — ` +
          `правило живёт в ${OWNER}, а копия в потребителе ничего ему не скажет`,
      );
    }

    // ⚠️ ЧАСОВОЙ ПОЯС: время рисует ЧИТАТЕЛЬ, а не машина (промт КАРМАНА #1449).
    //
    // Что было. «Поездки знакомых» (`app/(app)/poezdki/page.tsx`) — серверный компонент,
    // и время старта поездки печатал он сам, через `dateTimeRu`. А `toLocaleString` без
    // указания пояса берёт пояс ТОЙ МАШИНЫ, на которой отрисовали: на боксе это
    // Europe/Moscow, у человека в Малмыжском районе (Europe/Samara) — Europe/Samara, то
    // есть разница в час. Одна и та же поездка показывалась разным временем: список — по
    // Москве, страница поездки (`components/TripView.tsx`, клиентская) — по часам телефона.
    //
    // Это ТОТ ЖЕ класс, что закрыт 30.11 (промт #399): «Бейдж месяца считался по часовому
    // поясу машины». Для времени СУТОК вывод другой: время поездки читает человек, и он
    // ждёт свои часы — как их уже показывает страница поездки. Значит рисует время
    // браузер, а серверный компонент его не печает.
    //
    // ⚠️ Почему проверка идёт по ВСЕМ файлам (тот же урок, что в §5.5, §5.7, §5.9, §5.10,
    // §5.13, §5.36, §5.38, §5.39, §5.59–§5.63): список адресов закрытый, а правило «сервер
    // не печатает время» нарушить можно в любом новом серверном компоненте, и такой адрес
    // в список не попадёт.
    //
    // ⚠️ Клиентский компонент («use client») печатать время МОЖЕТ и должен: там пояс
    // телефона читателя. Отличается он от серверного не файлом, а тем, что браузер рисует
    // его в часах того, кто смотрит, — а сервер рисует в часах той машины, на которой
    // отрисовали, и это две разные величины.
    const serverTimePrinters = [];
    for (const [f, code] of codeByFile) {
      if (!(f.startsWith("app/") || f.startsWith("components/"))) continue;
      // Клиентский компонент: правило «время рисует читатель» тут и живёт.
      if (/^\s*["']use client["']/m.test(code)) continue;
      if (/\bdateTimeRu\s*\(/.test(code)) {
        serverTimePrinters.push(`${f}: печатает dateTimeRu`);
      }
      if (/\btimeRu\s*\(/.test(code)) {
        serverTimePrinters.push(`${f}: печатает timeRu`);
      }
      if (/toLocale(?:String|DateString|TimeString)\s*\(/.test(code)) {
        serverTimePrinters.push(`${f}: свой формат даты`);
      }
    }
    if (serverTimePrinters.length === 0) {
      ok("правило: дата на экране — серверный компонент не печатает время (рисует браузер)");
    } else {
      fail(
        "правило: дата на экране — время печатает серверный компонент: " +
          `${serverTimePrinters.join(", ")} — на боксе это Europe/Moscow, у человека ` +
          "Europe/Samara, и одна поездка показывается с разницей в час на двух страницах",
      );
    }
  }
}

// ── 5.14 Счётчик просмотров: опрос страницы — не открытие ──────────────────────────────
//
// ⚠️ Что здесь. Пассажир видит в панели «открывали N раз», и N — обещание, что счётчик
// считает ОТКРЫТИЯ. Страница просмотра поездки опрашивает сервер каждые 10 секунд
// (чат, живой трек), и без метки опроса один открытый документ считался открытием шесть
// раз в минуту: пассажиру показывалось то, чего не было.
//
// ⚠️ Правило разделения живёт в ДВУХ местах — клиент помечает, сервер считает, — и
// связаны они одним полем `poll`. Проверяется, что поле на месте с обеих сторон: убрать
// его с одной стороны — значит либо вернуть счётчик опросов, либо перестать считать
// открытия вовсе. Серверная половина (что опрос не считается, а открытие считается)
// проверяется сценариями на живой базе в `scripts/check-track.mjs`.
{
  const CLIENT = "components/TripView.tsx";
  const ROUTE = "app/(app)/api/t/[lookup]/route.ts";
  const client = codeByFile.get(CLIENT);
  const route = codeByFile.get(ROUTE);

  if (client === undefined) {
    fail(`правило: счётчик просмотров — страница просмотра ${CLIENT} не найдена`);
  } else if (/JSON\.stringify\(\{ verifier, poll \}\)/.test(client)) {
    ok(`правило: счётчик просмотров — ${CLIENT} помечает запрос (открытие или опрос)`);
  } else {
    fail(
      `правило: счётчик просмотров — ${CLIENT} не помечает запрос полем poll: ` +
        "страница опрашивает сервер каждые 10 секунд, и без метки опроса счётчик " +
        "открытий рос бы на шесть в минуту у одного человека",
    );
  }

  if (route === undefined) {
    fail(`правило: счётчик просмотров — роут просмотра ${ROUTE} не найден`);
  } else if (/body\.poll === true/.test(route) && /, poll\)/.test(route)) {
    ok(`правило: счётчик просмотров — ${ROUTE} читает метку и передаёт её серверу`);
  } else {
    fail(
      `правило: счётчик просмотров — ${ROUTE} не читает метку опроса или не передаёт её ` +
        "в resolveShare: без неё опрос снова станет открытием",
    );
  }
}

// ── 5.15 Запрос из браузера: сеть и причина отказа — в одном месте ───────────────────────
//
// ⚠️ Что здесь. Правило «сеть, разбор тела и причина отказа — в одном месте» было написано
// в ПЯТИ местах и в пяти видах, и в двух из них — не написано вовсе:
//
//   • `components/CabinetStaff.tsx` — свой `post()`: сеть ловится, тело читается, причина
//     отказа называется;
//   • `components/CabinetComments.tsx` — свой `act()`: то же, своими словами;
//   • `components/CabinetWorkers.tsx` — свой `act()`: то же, своими словами;
//   • `components/CabinetOwner.tsx` — ДВА места: `save()` ловит сеть, а `mark()` — НЕ ловит;
//   • `components/EntryActions.tsx` — ДВА места: `order()` ловит сеть, а `claimIt()` — НЕ ловит.
//
// Чем это обернулось в двух последних местах. `fetch` бросал на обрыве связи, исключение
// уходило из обработчика нажатия в никуда (вызывался он через `void`), и человек видел
// ровно ничего: отметка о вызове не поставлена, заявка не подана, интерфейс молчал. И тело
// ответа в обоих местах не читалось ВОВСЕ — то есть причина отказа («У этой карточки уже
// есть владелец», «Нужно войти») терялась.
//
// Теперь механизм один — `lib/client-post.ts`; потребитель решает только, КАК это показать.
//
// ⚠️ Граница правила — эти три адреса (`/api/cabinet`, `/api/claim`, `/api/order`). Лента
// комментариев, карма, звёзды и предложение номера ходят по своим адресам и держат свои
// тексты: у них другой интерфейс (оптимистичная правка, своя подпись под каждым комментарием),
// и подключать их к общему правилу — значит менять их поведение. Граница названа прямо,
// чтобы её не выдавали за «всё подряд».
//
// ⚠️ Копия ищется ПО ВСЕМ файлам, а не по списку адресов (тот же урок, что в §5.5, §5.7,
// §5.9 и §5.13): список закрытый — значит копия в третьем месте прошла бы молча.
{
  const OWNER = "lib/client-post.ts";
  const defined = [...codeByFile.entries()]
    .filter(([, code]) => defOf("postJson").test(code))
    .map(([f]) => f);
  if (defined.length === 1 && defined[0] === OWNER) {
    ok(`правило: запрос из браузера — postJson определён один раз (${OWNER})`);
  } else {
    fail(
      `правило: запрос из браузера — определений postJson ${defined.length} ` +
        `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
    );
  }

  const TALKERS = [
    "components/CabinetOwner.tsx",
    "components/CabinetStaff.tsx",
    "components/CabinetComments.tsx",
    "components/CabinetWorkers.tsx",
    "components/EntryActions.tsx",
  ];
  for (const f of TALKERS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      fail(`правило: запрос из браузера — потребитель ${f} не найден`);
    } else if (!/from "@\/lib\/client-post"/.test(code)) {
      fail(
        `правило: запрос из браузера — ${f} не берёт канонический postJson: ` +
          "сеть, разбор тела и причина отказа живут в lib/client-post.ts",
      );
    } else if (/await fetch\(/.test(code)) {
      fail(
        `правило: запрос из браузера — ${f} ходит СВОИМ fetch: обход общего правила ` +
          "вернёт молчание при обрыве связи и потерю причины отказа",
      );
    } else {
      ok(`правило: запрос из браузера — ${f} берёт канонический postJson`);
    }
  }

  // Копия правила: файл, который ходит на эти адреса сам, минуя общее правило.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (!/\/api\/(cabinet|claim|order)\b/.test(code)) continue;
    if (/await fetch\(/.test(code)) copies.push(f);
  }
  if (copies.length === 0) {
    ok(
      "правило: запрос из браузера — копий нет (никто не ходит на кабинет, заявку и вызов " +
        "своим fetch в обход общего правила)",
    );
  } else {
    fail(
      "правило: запрос из браузера — своя копия правила в: " + copies.join(", ") +
        " — сеть, разбор тела и причина отказа живут в lib/client-post.ts",
    );
  }
}

// ── 5.16 Диапазон звёзд: одно правило — один экземпляр ─────────────────────────────────
//
// ⚠️ Что здесь. Правило «звёзды от 1 до 5» было написано в ТРЁХ местах и в трёх видах:
// `stars < 1 || stars > 5` в `lib/ratings.ts` (сервер отвергает голос), «Звёзды — от 1 до 5.»
// в роуте (текст отказа) и `[1, 2, 3, 4, 5]` в виджете (кнопки, которые человек нажимает).
//
// Правка одной части разъезжалась с остальными молча: сервер поднял бы потолок до шести —
// и виджет нарисовал бы шестую звезду, которую сервер не примет, а человек нажал бы и увидел
// бы отказ без объяснения.
//
// ⚠️ Копия ловится ПО ФОРМЕ, а не по числу: «1», «2» и «5» — числа слишком частые, и запрет
// писать их руками (как в §5.9) поймал бы чужое правило — например, `minLength={2}` у
// названия организации. Форма distinctive: имя переменной «stars», ряд чисел и текст отказа.
//
// ⚠️ Третья копия диапазона — в DDL (`CHECK (stars BETWEEN 1 AND 5)`, `lib/market-ddl.ts`) —
// намеренно остаётся там: это применённая миграция, и её текст уже в базе. Правка DDL
// без новой миграции изменила бы только файл, а не схему.
{
  const OWNER = "lib/form-limits.ts";
  const STARS = ["MIN_STARS", "MAX_STARS"];
  for (const name of STARS) {
    const defined = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: диапазон звёзд — ${name} определён один раз (${OWNER})`);
    } else {
      fail(
        `правило: диапазон звёзд — определений ${name} ${defined.length} ` +
          `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
      );
    }
  }

  const CONSUMERS = [
    ["lib/ratings.ts", /from "\.\/form-limits\.ts"/],
    ["app/(app)/api/rate/route.ts", /from "@\/lib\/form-limits"/],
    ["components/RateWidget.tsx", /from "@\/lib\/form-limits"/],
  ];
  for (const [file, re] of CONSUMERS) {
    const code = codeByFile.get(file);
    if (code === undefined) fail(`правило: диапазон звёзд — потребитель ${file} не найден`);
    else if (re.test(code)) ok(`правило: диапазон звёзд — ${file} берёт канонический экземпляр`);
    else fail(`правило: диапазон звёзд — ${file} не берёт канонический экземпляр`);
  }

  const COPIES = [
    [/\bstars\s*<\s*1\b/, "диапазон звёзд написан руками"],
    [/\bstars\s*>\s*5\b/, "диапазон звёзд написан руками"],
    [/\[\s*1\s*,\s*2\s*,\s*3\s*,\s*4\s*,\s*5\s*\]/, "ряд звёзд написан руками"],
    [/Звёзды\s*—\s*от\s*1\s*до\s*5/, "текст отказа написан руками"],
  ];
  const copies = [];
  for (const [f, code] of codeByFile) {
    for (const [re, what] of COPIES) {
      if (re.test(code)) copies.push(`${f}: ${what}`);
    }
  }
  if (copies.length === 0) {
    ok("правило: диапазон звёзд — копий нет (1 и 5 написаны руками только в своём модуле)");
  } else {
    fail(
      "правило: диапазон звёзд — своя копия правила в: " + copies.join(", ") +
        " — диапазон живёт в lib/form-limits.ts, а копия в потребителе ничего ему не скажет",
    );
  }
}

// ── 5.17 Потолок карточки: списывается только после подтверждения карточки ───────────────
//
// ⚠️ Что здесь. Потолок карточки живёт ключом «<правило>:<entryId>», а идентификатор
// карточки приходит ИЗ ТЕЛА запроса. Пока потолок списывался ДО того, как карточка
// подтверждена, любой анонимный посетитель мог выжечь лимит чужой карточки: 120 запросов
// в минуту к произвольному целому числу — и легитимный посетитель этой карточки
// получал 429 «Слишком часто». Ровно это и было написано в комментарии `/api/karma`:
// «Раньше `limited('karma:<entryId>')` стоял ДО того, как мы убеждались, что карточка
// вообще существует» — то есть комментарий называл правду, а код её не держал.
//
// ⚠️ Теперь правило одно — `chargeCardBudget` (`lib/card-limit.ts`): подтверждение и
// списание в ОДНОЙ функции, потому что порядок «сначала подтвердить, потом списать» и
// есть правило. Разнести его по пяти роутам — значит оставить на словах.
//
// ⚠️ Общий (сайтовый) потолок — ДРУГОЕ правило и другое место: он защищает сайт от
// нагрузки, поэтому списывается всегда и стоит раньше. Без него перенос карточного
// потолка после обращения к базе оставил бы эндпоинт без защиты от флуда (а `/api/order`
// её не имел вовсе — он был единственным POST без общего потолка).
{
  const OWNER = "lib/card-limit.ts";
  const defined = [...codeByFile.entries()]
    .filter(([, code]) => defOf("chargeCardBudget").test(code))
    .map(([f]) => f);
  if (defined.length === 1 && defined[0] === OWNER) {
    ok(`правило: потолок карточки — chargeCardBudget определён один раз (${OWNER})`);
  } else {
    fail(
      `правило: потолок карточки — определений chargeCardBudget ${defined.length} ` +
        `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
    );
  }

  // Потребители: пять роутов, у каждого свой префикс и свой общий потолок.
  const CONSUMERS = [
    ["app/(app)/api/karma/route.ts", "karma"],
    ["app/(app)/api/signal/route.ts", "sig"],
    ["app/(app)/api/comment/route.ts", "cmt"],
    ["app/(app)/api/rate/route.ts", "rate"],
    ["app/(app)/api/order/route.ts", "order"],
  ];
  for (const [file, prefix] of CONSUMERS) {
    const code = codeByFile.get(file);
    if (code === undefined) {
      fail(`правило: потолок карточки — потребитель ${file} не найден`);
      continue;
    }
    if (!/from "@\/lib\/card-limit"/.test(code)) {
      fail(
        `правило: потолок карточки — ${file} не берёт канонический chargeCardBudget: ` +
          "подтверждение карточки и списание её потолка живут в lib/card-limit.ts",
      );
      continue;
    }
    if (!/chargeCardBudget\([\s\S]{0,160}?publishedEntry\(/.test(code)) {
      fail(
        `правило: потолок карточки — ${file} не подтверждает карточку в chargeCardBudget: ` +
          "потолок списывается только тем запросом, который доказал, что карточка есть",
      );
      continue;
    }
    // ⚠️ Общий (сайтовый) потолок — это `limitedSite`, а не `limited`: у него своя карта, и
    // вытеснением по чужим ключам он не обнуляется (§5.57). Проверка требует именно
    // `limitedSite`: фиксированный ключ у поресурсного потолка — это дыра, которую флуд
    // открывает за секунды.
    if (!new RegExp(`limitedSite\\(\\s*"${prefix}:all"`).test(code)) {
      fail(
        `правило: потолок карточки — у ${file} нет общего (сайтового) потолка "${prefix}:all": ` +
          "общий потолок защищает сайт от нагрузки, списывается всегда и живёт у limitedSite " +
          "(вытеснением по чужим ключам он не обнуляется)",
      );
      continue;
    }
    ok(`правило: потолок карточки — ${file} берёт канонический экземпляр и имеет общий потолок`);
  }

  // Копия правила: файл, который строит ключ карточки руками. Ищется ПО ВСЕМ файлам (тот
  // же урок, что в §5.5, §5.7, §5.9, §5.10, §5.13, §5.15 и §5.16): список адресов закрытый,
  // а значит копия в третьем месте прошла бы молча.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (/limited(?:Site)?\(\s*`[^`]*\$\{\s*entryId\s*\}/.test(code)) {
      copies.push(`${f}: ключ карточки написан руками`);
    }
    if (/limited(?:Site)?\([^)]*\+\s*entryId\b/.test(code)) {
      copies.push(`${f}: ключ карточки склеен руками`);
    }
  }
  if (copies.length === 0) {
    ok("правило: потолок карточки — копий нет (ключ карточки строится только в lib/card-limit.ts)");
  } else {
    fail(
      "правило: потолок карточки — своя копия правила в: " + copies.join(", ") +
        " — ключ карточки и порядок «сначала подтвердить, потом списать» живут в lib/card-limit.ts",
    );
  }
}

// ── 5.18 Переписка: отправка не оставляет поле заблокированным ────────────────────────────
//
// ⚠️ Что здесь. `onSend` в переписке — чужой код, и обрыв связи в нём выглядит как
// ОТКЛОНЁННЫЙ промис (у страницы поездки это её `fetch`, который бросает). Раньше
// исключение уходило из `send` в никуда (вызывалась она через `void`): `setBusy(false)`
// не выполнялся, кнопка «Отправить» оставалась заблокированной навсегда, а человек не
// видел ни слова. Переписка становилась мёртвой до перезагрузки страницы.
//
// Правило — у компонента, который владеет занятостью поля: отказ любого вида это ответ
// (поле разблокировано, причина названа).
{
  const CLIENT = "components/TripChat.tsx";
  const code = codeByFile.get(CLIENT);
  if (code === undefined) {
    fail(`правило: переписка — ${CLIENT} не найден`);
  } else if (
    /try\s*\{[^}]*await onSend\([^)]*\)[^}]*\}\s*catch\s*\{[^}]*\}\s*finally\s*\{[^}]*setBusy\(false\)/.test(code)
  ) {
    ok(`правило: переписка — ${CLIENT} ловит отказ отправки и всегда снимает занятость`);
  } else {
    fail(
      `правило: переписка — ${CLIENT} не ловит отказ отправки или не снимает занятость в finally: ` +
        "обрыв связи оставлял поле заблокированным навсегда, а человек не видел причины",
    );
  }
}

// ── 5.19 После сетевого запроса состояние — по актуальному, а не по снимку ─────────────────
//
// ⚠️ Что здесь. Список, который меняют ПОСЛЕ сетевого запроса, правится по актуальному
// состоянию, а не по снимку из замыкания. Правило было нарушено в кабинете владельца:
// `setList(list.filter(…))` и `setList([...list, …])` брали `list` из замыкания — снимок на
// момент нажатия, — а ответ приходил после await. Два действия подряд (добавить и убрать)
// затирали друг друга: второе опиралось на список, каким он был ДО первого, — и интерфейс
// показывал не то, что в базе. Та же гонка со снимком уже была закрыта в `CabinetOwner`
// (отметка о вызове), а здесь осталась.
//
// ⚠️ Форма копии ловится по ВСЕМ компонентам, а не по списку адресов: `setX(<список>.filter
// /map/slice)` и `setX([...<список>])` внутри функции, где выше стоял `await`. Функциональная
// форма (`setX((prev) => …)`) — правильная и не ловится.
//
// ⚠️ «Выше стоял `await`» ищется по функции, а не по ближайшей `{`: ответ приходит из сети
// (то есть после `await`), а меняется список может в соседнем `if` — и тогда `await` лежит
// уровнем выше, в теле функции. Ближайший блок его не видел бы, и копия прошла бы молча.
{
  const SETTER = /\bset([A-Z][A-Za-z0-9]*)\s*\(/g;
  const SNAPSHOT_ARG = /^(\w+\.(filter|map|slice)\(|\[\.\.\.)/;
  const found = [];
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("components/")) continue;
    for (const m of code.matchAll(SETTER)) {
      const argStart = m.index + m[0].length;
      let depth = 0;
      let end = argStart - 1;
      for (let i = argStart - 1; i < code.length; i++) {
        if (code[i] === "(") depth += 1;
        else if (code[i] === ")") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      const arg = code.slice(argStart, end).trim();
      if (arg.startsWith("(")) continue; // функциональная форма — правильно
      if (!SNAPSHOT_ARG.test(arg)) continue; // не список
      const before = code.slice(0, m.index);
      // Граница функции: последнее объявление функции или стрелка перед вызовом.
      const fnPos = Math.max(
        before.lastIndexOf("async function"),
        before.lastIndexOf("function "),
        before.lastIndexOf("=>"),
      );
      if (fnPos < 0) continue;
      if (!before.slice(fnPos).includes("await")) continue; // до сетевого запроса снимок ещё свежий
      found.push(`${f}: set${m[1]}(…)`);
    }
  }
  if (found.length === 0) {
    ok(
      "правило: состояние после сетевого запроса — снимков списка нет (везде функциональная форма)",
    );
  } else {
    fail(
      "правило: состояние после сетевого запроса — список правится по снимку в: " +
        found.join(", ") +
        " — список из замыкания устаревает к моменту ответа, и два действия подряд затирают друг друга",
    );
  }
}

// ── 5.20 Потолок на ссылку: одно окно на ссылку ──────────────────────────────────────────
//
// ⚠️ Что здесь. Потолок на ссылку обещан на ССЫЛКУ («окно — на ссылку, не на клиента»), и
// ссылка — это БУФЕР БАЙТОВ, а не её запись в адресе. Пока ключ потолка строился из строки
// адреса (`view:${raw}`), у одной ссылки было ШЕСТНАДЦАТЬ адресов: base64url неоднозначен —
// 22 символа кодируют 16 байт, последние 4 бита последнего символа не используются, и разбор
// их молча игнорирует. Шестнадцать записей одной ссылки давали шестнадцать отдельных
// счётчиков, и потолок «30 просмотров в минуту на ссылку» держался в шестнадцать раз
// слабее обещанного.
//
// Ровно тот класс, что закрыт для карточного потолка (§5.17): ресурс защищают по ресурсу,
// а не по тому, как он написан в теле запроса или в адресе.
//
// ⚠️ Теперь правило одно — `shareLimitKey` (`lib/track-share.ts`): ключ строится по
// разобранным байтам, и `parseLookup` принимает только каноничную запись, то есть у ссылки
// одна запись и одно окно.
//
// ⚠️ Копия правила ищется ПО ВСЕМ файлам (тот же урок, что в §5.5, §5.7, §5.9, §5.10,
// §5.13 и §5.17): список адресов закрытый — значит копия в третьем месте прошла бы молча.
{
  const OWNER = "lib/track-share.ts";
  const defined = [...codeByFile.entries()]
    .filter(([, code]) => defOf("shareLimitKey").test(code))
    .map(([f]) => f);
  if (defined.length === 1 && defined[0] === OWNER) {
    ok(`правило: потолок на ссылку — shareLimitKey определён один раз (${OWNER})`);
  } else {
    fail(
      `правило: потолок на ссылку — определений shareLimitKey ${defined.length} ` +
        `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
    );
  }

  // Потребители: два адреса, у каждого своё правило («view» — просмотр, «chat» — переписка).
  for (const [file, prefix] of [
    ["app/(app)/api/t/[lookup]/route.ts", "view"],
    ["app/(app)/api/t/[lookup]/chat/route.ts", "chat"],
  ]) {
    const code = codeByFile.get(file);
    if (code === undefined) {
      fail(`правило: потолок на ссылку — потребитель ${file} не найден`);
      continue;
    }
    if (!/from "@\/lib\/track-share"/.test(code)) {
      fail(
        `правило: потолок на ссылку — ${file} не берёт канонический shareLimitKey: ` +
          "ключ потолка на ссылку живёт в lib/track-share.ts",
      );
      continue;
    }
    if (!new RegExp(`limited\\(\\s*shareLimitKey\\(\\s*"${prefix}"`).test(code)) {
      fail(
        `правило: потолок на ссылку — ${file} не берёт канонический ключ правила «${prefix}»: ` +
          "потолок строится по разобранным байтам ссылки, а не по строке из адреса",
      );
      continue;
    }
    ok(`правило: потолок на ссылку — ${file} берёт канонический ключ правила «${prefix}»`);
  }

  // Копия правила: ключ потолка на ссылку, написанный руками из строки адреса.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (/limited\(\s*`[^`]*(?:view|chat):/.test(code)) {
      copies.push(`${f}: ключ потолка на ссылку написан руками по строке адреса`);
    }
    if (/limited\(\s*["'][^"']*(?:view|chat):/.test(code)) {
      copies.push(`${f}: ключ потолка на ссылку склеен руками по строке адреса`);
    }
  }
  if (copies.length === 0) {
    ok("правило: потолок на ссылку — копий нет (ключ строится только в lib/track-share.ts)");
  } else {
    fail(
      "правило: потолок на ссылку — своя копия правила в: " + copies.join(", ") +
        " — у ссылки шестнадцать записей (base64url неоднозначен), и копия ключа даёт " +
        "шестнадцать отдельных счётчиков вместо одного",
    );
  }
}

// ── 5.21 Кабинет персонала: отказ показывается в своей очереди ───────────────────────────
//
// ⚠️ Что здесь. В `components/CabinetStaff.tsx` ДВЕ очереди (новые номера к организациям и
// заявки на владение) и ОДНО поле отказа на обе. Отказ от действия в первой очереди
// («У карточки уже 10 номеров — поправьте её в админке») рисовался внизу ВТОРОЙ — под
// заголовком «Заявки на владение», под чужим списком. Нажавший рядом с кнопкой не видел
// причины своего отказа нигде.
//
// Ровно то, что `components/EntryActions.tsx` уже развёл на два поля («ошибку одной формы
// нельзя затирать ошибкой другой»), а здесь осталось одно.
//
// ⚠️ Проверка — по месту и по форме: у компонента с двумя разделами должно быть не меньше
// двух отдельных полей отказа. Список адресов закрытый — значит та же очередь в третьем
// месте прошла бы молча; поэтому проверка идёт по ВСЕМ компонентам.
{
  const offenders = [];
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("components/")) continue;
    const sections = (code.match(/<section/g) ?? []).length;
    if (sections < 2) continue;
    const notes = (code.match(/useState<string\s*\|\s*null>/g) ?? []).length;
    if (notes < sections) {
      offenders.push(`${f}: ${sections} раздела, ${notes} полей отказа`);
    }
  }
  if (offenders.length === 0) {
    ok("правило: отказ в кабинете — у каждого раздела своё поле отказа");
  } else {
    fail(
      "правило: отказ в кабинете — одно поле отказа на несколько разделов в: " +
        offenders.join(", ") +
        " — отказ показывается под чужой очередью, и нажавший не видит причины своего отказа",
    );
  }
}

// ⚠️ И по месту: в кабинете персонала ДВЕ очереди, и отказ показывается в КАЖДОЙ из них.
// Общее правило выше считает ПОЛЯ отказа, а этот проверяет, что отказ и нарисован в том
// разделе, где действие: одно поле на две очереди давало отказ под чужой очередью, и
// нажавший не видел причины своего отказа нигде.
{
  const FILE = "components/CabinetStaff.tsx";
  const code = codeByFile.get(FILE);
  if (code === undefined) {
    fail(`правило: отказ в кабинете — ${FILE} не найден`);
  } else {
    // Разделы компонента — по `<section …> … </section>`.
    const blocks = code
      .split(/<section/)
      .slice(1)
      .map((b) => b.split(/<\/section>/)[0]);
    // Поле отказа в разделе — `{…Note && …}` (или `{note && …}`).
    const shown = blocks.map((b) => {
      const m = b.match(/\{\s*(\w*[Nn]ote)\s*&&/);
      return m ? m[1] : null;
    });
    const missing = shown.filter((s) => s === null).length;
    const distinct = new Set(shown.filter(Boolean)).size;
    if (blocks.length >= 2 && missing === 0 && distinct === blocks.length) {
      ok(`правило: отказ в кабинете — обе очереди показывают свой отказ (${blocks.length} раздела)`);
    } else {
      fail(
        `правило: отказ в кабинете — ${FILE}: разделов ${blocks.length}, ` +
          `без своего отказа ${missing}, разных полей отказа ${distinct}: ` +
          "отказ должен быть показан в каждой очереди и быть СВОИМ в каждой",
      );
    }
  }
}

// ── 5.22 У публичного эндпоинта есть свой потолок ───────────────────────────────────
//
// ⚠️ Что здесь. Правило «у эндпоинта, к которому можно обратиться без сессии, есть СВОЙ
// потолок (`lib/rate-limit.ts`)» написано в каждом роуте отдельно — и в девяти из
// одиннадцати оно написано, а в двух забыто:
//
//   • `GET /api/comment` — лента карточки: самый частый анонимный путь в приложении, и он
//     ходит в ТОТ ЖЕ пул (`lib/track-db.ts`, `max: 4`), что принимает точки записи поездок;
//   • `GET /api/search` — поиск адреса: справочник в памяти, но запрос разбирается целиком.
//
// У POST-ветки комментариев потолок был (`cmt:all` и потолок карточки) — то есть правило в
// файле было, а в ветке GET — нет. Именно поэтому проверка идёт ПО ОБРАБОТЧИКУ, а не по
// файлу: проверка по файлу была бы зелёной и на том самом коде, который эту дыру оставил.
//
// ⚠️ Проверка идёт по ВСЕМ файлам маршрутов, а не по закрытому списку. Список исключений
// закрыт — но он про каждый ФАЙЛ, и новый роут без потолка в него не попадёт, а краснеет
// сразу. И наоборот: исключение, чей файл исчез, тоже краснеет — список не гниёт молча.
//
// ⚠️ Исключение — это не «здесь потолка нет», а «здесь потолок не нужен, и вот почему».
// Поэтому у каждого исключения есть причина, и причина — в тексте гейта.
{
  const API_DIR = path.join(ROOT, "app", "(app)", "api");
  const CEILING_EXCEPTIONS = [
    ["app/(app)/api/account/delete/route.ts", "только своя сессия; удаление необратимо и подтверждается кнопкой"],
    ["app/(app)/api/auth/logout/route.ts", "только своя сессия"],
    ["app/(app)/api/auth/oidc/callback/route.ts", "вход: состояние одноразовое и в куке, повтор не проходит"],
    ["app/(app)/api/auth/oidc/start/route.ts", "вход: редирект и кука, нагрузки не создаёт"],
    ["app/(app)/api/cabinet/route.ts", "только своя сессия"],
    ["app/(app)/api/track/route.ts", "право записи — токен поездки; старт — сессия"],
    ["app/(app)/api/users/first-register/route.ts", "тень над эндпоинтом Payload: всегда 404"],
    ["app/(app)/api/users/unlock/route.ts", "тень над эндпоинтом Payload: всегда 404"],
  ];
  const exempt = new Map(CEILING_EXCEPTIONS);

  // Хвостовые комментарии снимаем: строка кода с `// …` в конце осталась бы в тексте, и
  // упоминание `limited(` в пояснении сочлось бы за потолок.
  const stripTail = withoutTailComments;

  const offenders = [];
  let checked = 0;
  let exemptFiles = 0;

  const routeFiles = existsSync(API_DIR)
    ? walk(API_DIR)
        .filter((f) => path.basename(f) === "route.ts")
        .map((f) => rel(f))
        .sort()
    : [];

  for (const file of routeFiles) {
    if (exempt.has(file)) {
      exemptFiles += 1;
      continue;
    }
    const code = stripTail(codeByFile.get(file) ?? read(path.join(ROOT, file)));
    // Обработчики — по порядку в файле: тело каждого заканчивается там, где начинается
    // следующее объявление. Так потолок одной ветки не засчитывается другой.
    const marks = [...code.matchAll(/export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE)\b/g)];
    for (let i = 0; i < marks.length; i++) {
      const body = code.slice(marks[i].index, i + 1 < marks.length ? marks[i + 1].index : code.length);
      checked += 1;
      // Потолок — это УСЛОВИЕ, под которым запрос отказывают. Поэтому ищем вызов внутри
      // `if (… …)`, а не просто упоминание `limited(`: вызов, результат которого бросили,
      // потолком не является.
      //
      // ⚠️ Считаются оба вида потолка: `limited` (поресурсный — защищает ресурс) и
      // `limitedSite` (общий, сайтовый — защищает сайт от нагрузки). Это ДВА разных
      // правила (§5.57), и оба — потолок.
      if (!/if\s*\([^)]*\blimited(?:Site)?\s*\(/.test(body)) {
        offenders.push(`${file}: ${marks[i][1]}`);
      }
    }
  }

  // Исключение без файла — список гниёт: правило перестало быть актуальным, а гейт молчит.
  const stale = CEILING_EXCEPTIONS.filter(([file]) => !routeFiles.includes(file)).map(([file]) => file);

  if (offenders.length === 0 && stale.length === 0) {
    ok(
      `правило: у публичного эндпоинта есть потолок — ${checked} обработчиков под потолком, ` +
        `${exemptFiles} исключений`,
    );
  } else {
    if (offenders.length > 0) {
      fail(
        "правило: у публичного эндпоинта есть потолок — без него: " +
          offenders.join(", ") +
          " — анонимный флуд по этому пути бьёт по приёму трасс у человека, который уже едет",
      );
    }
    if (stale.length > 0) {
      fail(
        "правило: у публичного эндпоинта есть потолок — исключения без файла: " +
          stale.join(", ") +
          " — список гниёт; убери исключение или объясни, зачем оно",
      );
    }
  }
}

// ── 5.23 Граница берётся из своего модуля — один владелец и один путь импорта ─────────────
//
// ⚠️ Что было. У границы может быть ВТОРОЙ путь: модуль, который правилом НЕ владеет,
// переэкспортирует его («у нас свой путь»), и потребитель берёт границу оттуда. Правило
// при этом остаётся одно — число то же, — но правка владельца по-прежнему разъезжается
// с правкой потребителя: владелец правит свой модуль, а потребитель берёт значение из
// чужого, который никто не правит. И гейт молчал: «определён один раз» проверяло
// ОПРЕДЕЛЕНИЕ, а не путь, по которому значение берут.
//
// Это не «вопрос вкуса»: `lib/track-trips.ts` переэкспортировал `MAX_BATCH`, и гейт
// `check-track.mjs` брал предел пачки ОТТУДА — то есть гейт зависел от того, что лишний
// путь жив, и правка границы разъехалась бы с гейтом, а не с потребителем.
//
// Теперь у границы один владелец и один путь: импорт — только из модуля-владельца,
// переэкспорт границы — запрещён, и обращение через объект (`что-то.MAX_BATCH`) — тоже
// запрещено: это тот же второй путь, только без `import`.
//
// ⚠️ И первая версия этого правила ВРАЛА — и врала молча. Регулярки в нём были с флагом
// `g`, а состояние у такого объекта липкое: `test()` после удачного совпадения продолжает
// с того места, где остановился. Правило обходило файлы по очереди, и на первом файле с
// нарушением — находило, а на втором искало УЖЕ ЗА найденным и не находило. То есть
// «второй путь» был, а гейт писал «второго пути нет».
//
// Это ровно тот случай, когда гейт хуже отсутствующего: он выглядит работающим и при этом
// пропускает дефект. Отдельное правило §5.24 теперь не даёт такому классу вернуться.
{
  // ⚠️ Список — ОБЪЕДИНЕНИЕ, а не перечисление: числовые границы берутся из того же
  // реестра `LIMIT_GROUPS`, что и «определена один раз» (один реестр на все границы —
  // промт КАРМАНА #908), а сверху добавляются правила, которые границами не являются.
  //
  // Почему это важно. Список из пяти имён означал, что правило «у границы один путь
  // импорта» проверяло ПЯТЬ границ из тридцати, а остальные жили как угодно. И они жили:
  //
  //   • `lib/comments.ts` переэкспортировал правило текста комментария
  //     (`cleanText`/`checkText`/`MIN_LEN`/`MAX_LEN`) из владельца `lib/comment-text.ts`,
  //     и `/pravila` брал верхнюю границу длины ОТТУДА;
  //   • `lib/shelves.ts` переэкспортировал `CATEGORY_LABELS` из владельца
  //     `lib/category-labels.ts`, и три потребителя брали подписи ОТТУДА, а два — у
  //     владельца;
  //   • `lib/oidc.ts` переэкспортировал `DEFAULT_ISSUER` из владельца
  //     `lib/esa-issuer.mjs` — и не читателей не было ни одного (мёртвый код).
  //
  // То есть класс «второй путь» жил ровно там, где гейт не смотрел, — и это тот же
  // класс, что гейт объявляет запрещённым. Правило, которое проверяет не всё, хуже
  // отсутствующего: оно выглядит работающим.
  const BOUNDARIES = [
    ...LIMIT_GROUPS.flatMap((g) => g.constants.map(([name]) => [name, g.owner])),
    // Правило текста комментария — владелец `lib/comment-text.ts` (чистый модуль: его
    // берут и сервер, и клиент, и гейт).
    ["cleanText", "lib/comment-text.ts"],
    ["checkText", "lib/comment-text.ts"],
    ["MIN_LEN", "lib/comment-text.ts"],
    ["MAX_LEN", "lib/comment-text.ts"],
    ["BadText", "lib/comment-text.ts"],
    ["COMMENT_TEXT_MESSAGES", "lib/comment-text.ts"],
    // Подписи категорий — владелец `lib/category-labels.ts`.
    ["CATEGORY_LABELS", "lib/category-labels.ts"],
    // Адрес ЕСА — владелец `lib/esa-issuer.mjs` (его читает и конфиг сборщика).
    ["DEFAULT_ISSUER", "lib/esa-issuer.mjs"],
  ];
  const wrong = [];
  const second = [];
  for (const [name, owner] of BOUNDARIES) {
    // ⚠️ Основа имени — без расширения: `lib/esa-issuer.mjs` и импорт `"./esa-issuer.mjs"`
    // обязаны сойтись, а основание `.ts` отбрасывать нельзя — иначе `.mjs`-владелец
    // выпал бы из правила целиком.
    const base = owner.split("/").pop().replace(/\.(ts|tsx|mjs)$/, "");
    const allowed = new RegExp(`(^|/)${base}(\\.(ts|tsx|mjs))?$`);
    // ⚠️ Регулярки — БЕЗ флага `g`. С флагом `g` объект помнит, где остановился: `test()`
    // после удачного совпадения продолжает с того места, и следующий файл проверяется «за»
    // найденным. То есть гейт нашёл бы ПЕРВУЮ копию и молчал про вторую — а это ровно тот
    // случай, когда гейт обязан краснеть (см. §5.24: почему так вышло в первый раз).
    //
    // ⚠️ По той же причине и сам поиск импорта идёт через `matchAll` с отдельной копией
    // регулярки: `matchAll` требует флага `g`, а состояние оригинала трогать нельзя.
    const importRe = new RegExp(
      `import\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["']([^"']+)["']`,
    );
    // Тот же импорт, но динамический: `const { ИМЯ } = await import("…")`. Гейт берёт
    // примитивы динамическим импортом — и такой путь обязан быть виден правилу тоже.
    const dynImportRe = new RegExp(
      `\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*await\\s*import\\s*\\(\\s*["']([^"']+)["']`,
    );
    const reexportRe = new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`);
    // «export * from "…/track-limits"» — тоже второй путь: всё, что владелец экспортирует,
    // уезжает ещё и оттуда, и потребитель может взять границу оттуда, ничего не подозревая.
    const starRe = new RegExp(`export\\s*\\*\\s*from\\s*["']([^"']+)["']`);
    // ⚠️ «Взят через объект» проверяется ТОЛЬКО для констант (ЗАГЛАВНЫМИ).
    //
    // Для константы `что-то.ГРАНИЦА` — это второй путь к ЗНАЧЕНИЮ: значение достают не по
    // имени, а через объект, и правило читается в двух местах. Для функции `ns.правило()`
    // второго пути к правилу нет: вызывается тот же самый объект функции, и разойтись им
    // нечем. А вот проверка `что-то.ПРАВИЛО` как «определено один раз» (§5.9) ловит
    // собственную копию функции отдельно.
    //
    // Без этого уточнения правило ругалось бы на обычный вызов импортированного правила:
    // `ct.checkText(...)` — это не «второй путь», это обычный вызов.
    const memberRe = /^[A-Z][A-Z0-9_]*$/.test(name)
      ? new RegExp(`\\b\\w+\\.${name}\\b`)
      : null;
    for (const [f, code] of codeByFile) {
      if (f === owner) continue;
      for (const m of code.matchAll(new RegExp(importRe.source, "g"))) {
        if (!allowed.test(m[1])) wrong.push(`${f}: ${name} взят из ${m[1]} (владелец — ${owner})`);
      }
      for (const m of code.matchAll(new RegExp(dynImportRe.source, "g"))) {
        if (!allowed.test(m[1])) wrong.push(`${f}: ${name} взят из ${m[1]} (владелец — ${owner})`);
      }
      if (reexportRe.test(code)) second.push(`${f}: ${name} переэкспортирован (владелец — ${owner})`);
      if (memberRe !== null && memberRe.test(code)) {
        second.push(`${f}: ${name} взят через объект (владелец — ${owner})`);
      }
      for (const m of code.matchAll(new RegExp(starRe.source, "g"))) {
        if (allowed.test(m[1])) {
          second.push(`${f}: ${name} уезжает от владельца через «export *» (владелец — ${owner})`);
        }
      }
    }
  }
  if (wrong.length === 0) {
    ok(
      "правило: правило берётся из своего модуля — все правила и границы импортируются у владельца",
    );
  } else {
    fail(
      "правило: правило берётся из своего модуля — взято не у владельца: " +
        wrong.join(", ") +
        " — у правила один владелец, иначе правка модуля-владельца ничего не скажет потребителю",
    );
  }
  if (second.length === 0) {
    ok(
      "правило: у правила один путь импорта — второй путь (переэкспорт, «export *» от владельца " +
        "или обращение через объект) не заведён",
    );
  } else {
    fail(
      "правило: у правила один путь импорта — второй путь: " +
        second.join(", ") +
        " — переэкспорт правила делает его правящимся в двух местах",
    );
  }
}

// ── 5.24 Регулярка с флагом `g`, проверенная через `.test()`, — ловушка lastIndex ─────────
//
// ⚠️ Что было. `RegExp.prototype.test` с флагом `g` ПОМНИТ, где остановился: после
// удачного совпадения `lastIndex` уходит за конец совпадения, и следующий вызов ищет
// УЖЕ ЗА НИМ. Регулярка, переиспользованная на списке файлов, отвечает «совпадения нет»
// через раз: на первом файле находит, на втором — ищет за найденным и не находит.
//
// Именно так §5.23 и врал: правило «у границы один путь импорта» нашло ПЕРВЫЙ второй
// путь и замолчало про второй.
//
// ⚠️ Почему это не «ошибка в оформении». Гейт, который ловит первую копию правила и
// молчит про вторую, хуже отсутствующего: он выглядит работающим, он зелёный — и при этом
// пропускает дефект. «Проверка, которая не может провалиться, хуже отсутствующей» —
// здесь наоборот: проверка, которая ПРОВАЛИВАЕТСЯ через раз, хуже отсутствующей, потому
// что она притворяется.
//
// Теперь регулярку с флагом `g` не проверяют через `.test()`: находят все совпадения
// через `matchAll` (он состояние оригинала не трогает) или снимают флаг.
//
// ⚠️ Проверка — по ИМЕНИ переменной, и имя должно быть ОДНИМ в файле. Иначе гейт не может
// отличить «вот эту регулярку проверяют через `.test()`» от «вот эту проверяют, а вот
// с такой же буквы — нет»: одинаковые имена в разных областях видимости слишком часты,
// и гейт начал бы ругаться на чужое место.
{
  // ⚠️ Игла собирается из двух кусков: иначе сам гейт нашёл бы её в своём собственном
  // исходнике — в строке, где он ищет вызовы.
  const REGEXP_CALL = ["new", "RegExp("].join(" ");
  // Флаги — только строковым литералом: иначе это выражение, а не флаг.
  const FLAGS_LITERAL = /^(['"`])([a-z]*)\1$/;

  /**
   * Разбор вызова регулярки: флаги и то, чем вызов кончается.
   *
   * ⚠️ Пишется вручную, а не регуляркой: у вызова бывают вложенные скобки, строки и
   * шаблонные литералы, а регулярка по исходнику на этом ломается — и ломается молча,
   * то есть гейт перестаёт видеть то, что обязан.
   */
  function regExpCall(code, at) {
    const open = code.indexOf("(", at);
    if (open === -1) return null;
    let depth = 0;
    let quote = null;
    let end = -1;
    for (let i = open; i < code.length; i++) {
      const ch = code[i];
      if (quote !== null) {
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) return null;
    const args = code.slice(open + 1, end);
    // Последний аргумент верхнего уровня — флаги.
    let d = 0;
    let q = null;
    let lastComma = -1;
    for (let i = 0; i < args.length; i++) {
      const ch = args[i];
      if (q !== null) {
        if (ch === "\\") {
          i += 1;
          continue;
        }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        q = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") d += 1;
      else if (ch === ")" || ch === "]" || ch === "}") d -= 1;
      else if (ch === "," && d === 0) lastComma = i;
    }
    return { flags: (lastComma === -1 ? args : args.slice(lastComma + 1)).trim(), end };
  }

  const offenders = [];
  let checked = 0;
  // Гейты проекта — целиком, включая сам гейт мозга: именно в нём класс и появился.
  const gateFiles = [];
  for (const dir of ["scripts"]) {
    const full = path.join(ROOT, dir);
    if (!existsSync(full)) continue;
    for (const f of walk(full)) {
      if (/\.(mjs|ts|tsx)$/.test(f)) gateFiles.push(rel(f));
    }
  }
  for (const file of gateFiles.sort()) {
    const code = codeOnly(read(file));
    let at = code.indexOf(REGEXP_CALL);
    while (at !== -1) {
      checked += 1;
      const call = regExpCall(code, at);
      if (!call) break;
      const literal = FLAGS_LITERAL.exec(call.flags);
      const isGlobal = literal !== null && literal[2].includes("g");
      if (isGlobal) {
        // Прямое `.test()` на месте вызова — без всяких имён.
        if (/^\s*\.\s*test\s*\(/.test(code.slice(call.end + 1))) {
          offenders.push(`${file}: регулярка с флагом g проверяется через .test() прямо здесь`);
        }
        // Имя переменной — и проверяется, что оно ОДНО в файле: иначе подсказка
        // «здесь» может указывать на другую регулярку с тем же именем.
        const before = code.slice(0, at);
        const declared = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
        if (declared) {
          const name = declared[1];
          const escaped = name.replace(/\$/g, "\\$");
          const decls = (code.match(new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\b`, "g")) ?? []).length;
          const used = new RegExp(`\\b${escaped}\\s*\\.\\s*test\\s*\\(`).test(code);
          if (decls === 1 && used) {
            offenders.push(`${file}: ${name} — регулярка с флагом g, а проверяют её через .test()`);
          }
        }
      }
      at = code.indexOf(REGEXP_CALL, call.end);
    }
  }
  if (offenders.length === 0) {
    ok(
      `правило: регулярка с флагом g не проверяется через .test() — ` +
        `${checked} вызовов регулярки в гейтах проекта, липкого lastIndex нет`,
    );
  } else {
    fail(
      "правило: регулярка с флагом g не проверяется через .test() — " +
        offenders.join(", ") +
        " — у такой регулярки липкий lastIndex: второй вызов ищет уже за первым совпадением, " +
        "то есть проверка находит первое и молчит про второе",
    );
  }
}

// ── 5.25 Запрос из браузера: копия правила ищется ПО ВСЕМ файлам ─────────────────────────
//
// ⚠️ Что было. §5.15 проверял, что правило «сеть, разбор тела и причина отказа — в одном
// месте» живёт в `lib/client-post.ts` (`postJson`), — но копию правила искала только по трём
// адресам: `/api/cabinet`, `/api/claim`, `/api/order`. Остальные потребители того же правила
// в список не попадали, и копия на любом другом адресе проходила молча.
//
// ⚠️ Живой пример (промт КАРМАНА #923): `components/CallPhones.tsx` ходил на `/api/signal`
// своим `fetch` с `.catch(() => {})`. То есть обрыв связи глотался молча, а человек всё
// равно получал «Спасибо — это помогло другим» — при том, что отметка не записывалась. А
// витрина «Быстрый набор» стоит ровно на этой отметке: `outcome = 1` — единственный
// осознанный жест, тапом по витрине её не добыть.
//
// ⚠️ Граница правила — не адреса, а ФАЙЛЫ. Любой файл, который ходит на свой API своим
// `fetch`, обязан либо взять канонический `postJson`, либо быть в списке исключений — и у
// каждого исключения своя причина. Список закрытый: новое место без причины — красный, и
// исключение, которое перестало быть нужным, — тоже красный (список не гниёт молча).
{
  const OWNER = "lib/client-post.ts";
  const TAKES_CANONICAL = /from "@\/lib\/client-post"/;
  const POST_METHOD = /method:\s*["']POST["']/;
  const OWN_API = /["'`]\/api\//;

  /**
   * Аргументы каждого вызова `fetch` — своим разбором, а не регуляркой: у вызова бывают
   * вложенные скобки и строки, и регулярка по исходнику на этом ломается молча.
   *
   * ⚠️ Зачем разбор, а не «есть ли `fetch` и есть ли `/api/` в файле»: файл может ходить на
   * ЧУЖОЙ адрес (ЕСА, `doc.token_endpoint` в `lib/oidc.ts`) и упомянуть наш путь в константе
   * (`CALLBACK_PATH = "/api/auth/oidc/callback"`) — и такой файл попал бы в копии правила
   * на пустом месте. Наш API — это адрес В АРГУМЕНТЕ `fetch`.
   */
  function fetchArgs(code) {
    const out = [];
    const re = /\bfetch\s*\(/g;
    let m;
    while ((m = re.exec(code))) {
      const open = m.index + m[0].length - 1;
      let depth = 0;
      let quote = null;
      let end = -1;
      for (let i = open; i < code.length; i++) {
        const ch = code[i];
        if (quote !== null) {
          if (ch === "\\") {
            i += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
          continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end === -1) break;
      out.push(code.slice(open + 1, end));
      re.lastIndex = end;
    }
    return out;
  }

  /** Свой POST на свой API: и метод, и адрес — в одном вызове `fetch`. */
  const ownPost = (code) =>
    fetchArgs(code).some((args) => OWN_API.test(args) && POST_METHOD.test(args));

  // Исключения — те, у кого интерфейс другой, и потому канонический `postJson` им не подходит.
  // У каждого — причина; третьего числа (сколько таких мест в файле) — сколько их там СЕЙЧАС.
  const EXCEPTIONS = [
    [
      "components/EntryComments.tsx",
      "лента комментариев: своя дозагрузка по мере прокрутки и своя подпись под каждым комментарием — интерфейс другой",
    ],
    [
      "components/KarmaVote.tsx",
      "голос кармы: знак ставится сразу и откатывается при отказе сервера — это оптимистичная правка, а не «показать причину отказа»",
    ],
    ["components/RateWidget.tsx", "звёзды: тот же голос, свой сценарий — звезда снимается сама при отказе"],
    ["components/SuggestForm.tsx", "предложение номера: свой сценарий состояний (busy/error/sent) и свои тексты"],
    [
      "components/TripRecorder.tsx",
      "контур поездки: свой протокол — токен записи, а отказ значит «поездка не найдена» или «уже закрыта»; и `api` бросает, а не возвращает исход",
    ],
    [
      "components/TripView.tsx",
      "страница поездки и её чат: verifier живёт во фрагменте, тело ответа — не отказ, а документ поездки; плюс опрос каждые 10 секунд",
    ],
  ];
  const exMap = new Map(EXCEPTIONS.map(([f, why]) => [f, why]));

  const unlisted = [];
  const stale = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (ownPost(code)) {
      if (!exMap.has(f)) unlisted.push(f);
    } else if (exMap.has(f)) {
      // Исключение перестало быть нужным: место ушло на каноническое правило.
      stale.push(f);
    }
  }
  // Файл исключения должен существовать: иначе список ссылается в пустоту.
  const missing = EXCEPTIONS.map(([f]) => f).filter((f) => !codeByFile.has(f));

  if (unlisted.length === 0 && stale.length === 0 && missing.length === 0) {
    ok(
      `правило: запрос из браузера — копия правила ищется по всем файлам: чужих fetch на свой ` +
        `API нет (исключений ${EXCEPTIONS.length}, у каждого своя причина)`,
    );
  } else {
    const parts = [];
    if (unlisted.length > 0) {
      parts.push(
        `своя копия правила в: ${unlisted.join(", ")} — сеть, разбор тела и причина отказа живут ` +
          `в lib/client-post.ts (возьми postJson или назови исключение с причиной)`,
      );
    }
    if (stale.length > 0) {
      parts.push(`исключение больше не нужно (файл ушёл на каноническое правило): ${stale.join(", ")}`);
    }
    if (missing.length > 0) {
      parts.push(`исключение указывает на несуществующий файл: ${missing.join(", ")}`);
    }
    fail("правило: запрос из браузера — " + parts.join("; "));
  }
}

// ── 5.26 Ошибка запроса не глотается молча ──────────────────────────────────────────────
//
// ⚠️ Что здесь. Пустой обработчик отказа (`.catch(() => {})`) — это «ошибка не дошла и не
// показана». В `components/CallPhones.tsx` он стоял у отметки «дозвонились?»: обрыв связи
// глотался, а человек всё равно получал «Спасибо — это помогло другим».
//
// ⚠️ Проверка — по ФАЙЛАМ и по СЧЁТУ: у исключения записано, сколько таких мест в нём
// сейчас. Новое пустое глотание в файле-исключении меняет счёт и краснеет; исчезновение
// старого — тоже (список не гниёт молча в обе стороны).
//
// ⚠️ До 2026-12-03 здесь стояло исключение для `components/TripRecorder.tsx` (одно глотание —
// ответ «я здесь» серверу). Оно было оправдано словами «пока идёт запись, точки идут каждую
// минуту (heartbeat) и тревога на сервере не поднимается» — и слова эти верны ТОЛЬКО пока
// идут фиксы геолокации. Фикса может не быть вовсе (нет сигнала, телефон в подвале, страница
// перезагружена), и тогда сервер считает тишину настоящей, поднимает тревогу, а через десять
// минут ОТКРЫВАЕТ маршрут доверенному контакту — а человек нажал «я здесь» и видел «вопрос
// снят». Исключение снято: ответ «я здесь» теперь идёт правилом `answerStillHere`
// (`lib/track-idle.ts`), и отказ называется человеку словами.
{
  const EMPTY_CATCH = /\.catch\s*\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/g;
  const EXCEPTIONS = [];


  const offenders = [];
  const stale = [];
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("components/")) continue;
    const n = (code.match(EMPTY_CATCH) ?? []).length;
    if (n === 0) continue;
    const known = EXCEPTIONS.find(([file]) => file === f);
    if (!known) {
      offenders.push(`${f}: ${n} пустых глотаний отказа`);
    } else if (known[1] !== n) {
      stale.push(`${f}: ожидалось ${known[1]} пустых глотаний, найдено ${n}`);
    }
  }
  const missing = EXCEPTIONS.map(([f]) => f).filter((f) => !codeByFile.has(f));

  if (offenders.length === 0 && stale.length === 0 && missing.length === 0) {
    ok(
      `правило: ошибка запроса не глотается молча — пустых глотаний отказа нет ` +
        `(исключений ${EXCEPTIONS.length}, у каждого своя причина)`,
    );
  } else {
    const parts = [];
    if (offenders.length > 0) {
      parts.push(
        `${offenders.join(", ")} — ошибка запроса дойти до человека обязана: либо покажите ` +
          `причину (postJson), либо назовите исключение с причиной`,
      );
    }
    if (stale.length > 0) parts.push(`счёт глотаний в исключении разошёлся: ${stale.join(", ")}`);
    if (missing.length > 0) parts.push(`исключение указывает на несуществующий файл: ${missing.join(", ")}`);
    fail("правило: ошибка запроса не глотается молча — " + parts.join("; "));
  }
}

// ── 5.27 Результат закрытия поездки прочитан целиком ────────────────────────────────────
//
// ⚠️ Что здесь. `deliverThenClose` (`lib/track-client.ts`) возвращает `{ delivery, closed }`,
// и `closed` — это «ДОШЛО ли закрытие до сервера». Поле возвращалось всегда, а читался
// только `delivery`: разборка была `{ delivery }`, и поле молча выбрасывалось.
//
// ⚠️ Чем это обернулось. Обрыв связи в момент закрытия — запрос не доходит, поездка остаётся
// ОТКРОКОЙ на сервере, а человек видел «Поездка завершена»: точки ушли, ошибки нет. Дальше
// регламент через шесть часов закрывает поездку как `abandoned` — а это РАСКРЫТИЕ маршрута
// контакту (`docs/SHARING.md`). То есть человек нажал «завершить» и получил обратное
// обещанного.
//
// ⚠️ Проверка — по МЕСТУ ВЫЗОВА: результат обязан быть разобран целиком. Поле, которое
// возвращается и не читается, — мёртвый код, который читается как часть контракта.
{
  const sites = [...codeByFile.entries()]
    .filter(([, code]) => /await\s+deliverThenClose\s*\(/.test(code))
    .map(([f]) => f);
  if (sites.length === 0) {
    fail("правило: результат закрытия прочитан — мест вызова deliverThenClose нет вовсе");
  }
  for (const f of sites) {
    const code = codeByFile.get(f);
    const readsField =
      /\{[^}]*\bclosed\b[^}]*\}\s*=\s*await\s+deliverThenClose\s*\(/.test(code) ||
      /\.closed\b/.test(code);
    if (readsField) {
      ok(`правило: результат закрытия прочитан — ${f} читает closed`);
    } else {
      fail(
        `правило: результат закрытия прочитан — ${f} не читает closed: поле «дошло ли закрытие ` +
          `до сервера» возвращается и выбрасывается, а поездка остаётся открытой до автозакрытия`,
      );
    }
  }
}

// ── 5.28 Исход доставки прочитан целиком ────────────────────────────────────────────────
//
// ⚠️ Что здесь. `createQueueRunner` (`lib/track-client.ts`) возвращает `Delivery` с полем
// `failure` — «чем кончилась доставка», — а `deliverThenClose` возвращает ещё и
// `closeFailure` — «чем не дошло закрытие». Поля возвращаются ВСЕГДА, и читаться обязаны:
// по ним человек узнаёт, уйдут ли его точки вообще.
//
// ⚠️ Чем это обернулось, пока различения не было. Отправитель очереди ловил ЛЮБУЮ ошибку,
// а потребитель писал одно: «нет связи — точки копятся и уйдут сами». То есть сервер,
// ответивший «поездка уже закрыта» или «поездка не найдена», получал текст про связь:
// человек уходил с экрана, думая, что точки дойдут, — а они не дойдут никогда, потому что
// сервер отвергнет их и снова. Поле, которое возвращается и не читается, — мёртвый код,
// который читается как часть контракта (тот же довод, что у §5.27).
//
// ⚠️ Проверка — по МЕСТУ ВЫЗОВА: результат обязан быть разобран целиком.
{
  const sites = [...codeByFile.entries()]
    .filter(([, code]) => /await\s+deliverThenClose\s*\(/.test(code))
    .map(([f]) => f);
  if (sites.length === 0) {
    fail("правило: исход доставки прочитан — мест вызова deliverThenClose нет вовсе");
  }
  for (const f of sites) {
    const code = codeByFile.get(f);
    // Поле читается и как свойство (`delivery.failure`), и как отдельное имя
    // (`closeProblem(closeFailure)`) — поэтому ищем СЛОВО, а не только обращение через точку.
    const readsFailure = /\bfailure\b/.test(code);
    const readsCloseFailure = /\bcloseFailure\b/.test(code);
    if (readsFailure && readsCloseFailure) {
      ok(`правило: исход доставки прочитан — ${f} читает failure и closeFailure`);
    } else {
      const missing = [!readsFailure && "failure", !readsCloseFailure && "closeFailure"]
        .filter(Boolean)
        .join(" и ");
      fail(
        `правило: исход доставки прочитан — ${f} не читает ${missing}: поле возвращается и ` +
          "выбрасывается, а человек получает «нет связи» на отказ сервера, который его точки " +
          "не примет",
      );
    }
  }
}

// ── 5.29 Подсказки не показывают прошлый запрос и не молчат при обрыве ───────────────────
//
// ⚠️ Что здесь. Правило «показанные подсказки относятся к тому тексту, который сейчас в
// поле» (`lib/suggest-client.ts`) — это про два разных отказа, и оба приходились видеть
// человеку:
//
//   • ПРОШЛЫЙ ЗАПРОС. Прежний запрос отменялся не сразу, а перед следующим, — и в окне
//     между новой буквой и следующим запросом на экране висели подсказки ПРЕЖНЕГО текста.
//     Человек печатал «Ленина», а список показывал то, что нашлось на «Ле», — и выбирал
//     адрес, которого не писал. Для карты это ошибка маршрута, для кабинета — предложение
//     номера не той организации.
//   • ОБРЫВ СВЯЗИ. Обработчик отказа был пустым (`catch {}` без параметра), и на экране
//     оставалось то же самое — старые подсказки, — без единого слова. Тишина читалась как
//     «ничего не нашлось»: человек ждал подсказок, которых не будет.
//
// ⚠️ Проверка идёт по МЕСТАМ, а не по правилу: владелец один (`lib/suggest-client.ts`), а
// потребителей — два, и у каждого свой текст ошибки. Копия правила в компоненте (своя
// отмена запроса, своя пауза, своё молчание на обрыве) — дефект: правка владельца ничего
// не скажет потребителю.
{
  const OWNER = "lib/suggest-client.ts";

  // Потребители — те, кто ХОДИТ за подсказками. Одного упоминания адреса мало: в
  // `next.config.mjs` `/api/search` встречается в правиле трассировки файлов, и потребителем
  // подсказок он не является.
  const consumers = [...codeByFile.entries()]
    .filter(
      ([f, code]) => f !== OWNER && /fetch\s*\(/.test(code) && /\/api\/(search|orgs)/.test(code),
    )
    .map(([f]) => f);

  if (consumers.length === 0) {
    fail("правило: подсказки — по текущему тексту — потребителей правила не найдено вовсе");
  }

  for (const f of consumers) {
    const code = codeByFile.get(f) ?? "";
    const takesOwner = /from "@\/lib\/suggest-client"/.test(code);
    const ownAbort = /new AbortController\(\)/.test(code);
    const ownDelay = /setTimeout/.test(code);
    // Пустой обработчик отказа: `catch {}` или `catch (e) {}` — без единого слова human'у.
    const silent = /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(code);

    if (takesOwner && !ownAbort && !ownDelay && !silent) {
      ok(`правило: подсказки — по текущему тексту — ${f} берёт каноническое правило и не молчит`);
    } else {
      const parts = [];
      if (!takesOwner) parts.push("не берёт каноническое правило (lib/suggest-client.ts)");
      if (ownAbort) parts.push("отменяет запрос по-своему");
      if (ownDelay) parts.push("задаёт свою паузу перед запросом");
      if (silent) parts.push("глотает отказ молча — обрыв связи должен быть назван словами");
      fail(`правило: подсказки — по текущему тексту — ${f}: ${parts.join("; ")}`);
    }
  }
}

// ── 5.30 Итог кармы на карточке — серверный ───────────────────────────────────────────
//
// ⚠️ Что здесь. Итог кармы («сколько плюсов и сколько минусов») умеет считать только
// сервер: он один видит строки `crowd.karma`. Виджет прежде считал итог САМ — по памяти о
// своём голосе в `localStorage`, — и стоило этой памяти разойтись с базой, на карточке
// оставался «+1», которого в базе нет, и оставался навсегда.
//
// Два пути, и оба обычные:
//   • обрыв связи в момент голосования: запрос дошёл до сервера, а ответ не дошёл. Сервер
//     голос ЗАПИСАЛ, виджет откатил свой, — и следующий голос сервер засчитал как смену
//     знака, а виджет показал итог, где «+1» остался;
//   • хранилище недоступно (приватный режим, «блокировать данные сайтов» — см.
//     `lib/install-id.ts`): виджет вообще не помнит свой голос, и после «+» и «−» в базе
//     ноль «+», а на карточке «+1».
//
// ⚠️ Проверка идёт по МЕСТАМ, а не по правилу: сервер отдаёт итог, виджет берёт его оттуда,
// а своей копии правила у виджета нет (это проверяют примитивы «итог кармы на карточке» и
// «ответ сервера об итоге кармы»).
{
  const ROUTE = "app/(app)/api/karma/route.ts";
  const WIDGET = "components/KarmaVote.tsx";
  const route = codeByFile.get(ROUTE) ?? "";
  const widget = codeByFile.get(WIDGET) ?? "";
  const problems = [];

  if (!/karmaTally\(/.test(route)) {
    problems.push(`${ROUTE}: итог не берётся у канонического счёта (karmaTally)`);
  }
  if (!/\bup:\s*tally\.up\b/.test(route) || !/\bdown:\s*tally\.down\b/.test(route)) {
    problems.push(`${ROUTE}: ответ на голос не называет итог (up/down) — виджету нечего показать`);
  }
  if (!/readKarmaAnswer\(/.test(widget)) {
    problems.push(`${WIDGET}: ответ сервера не разбирается каноническим правилом (readKarmaAnswer)`);
  }
  // Виджет не должен вести свой счёт: он знает только голос человека, а не итог по карточке.
  if (/setTally\(\s*\{\s*up:\s*tally\.up\s*\+\s*\(/.test(widget)) {
    problems.push(`${WIDGET}: виджет пересчитывает итог сам — это вторая копия правила`);
  }

  if (problems.length === 0) {
    ok("правило: итог кармы на карточке — серверный (сервер отдаёт, виджет берёт)");
  } else {
    fail("правило: итог кармы на карточке — " + problems.join("; "));
  }
}

// ── 5.31 Запись справочника для персонала: правило одно и ошибка чтения не глотается ─────
//
// ⚠️ Что было. Правило «прочитать карточку справочника» было написано в ТРЁХ местах и в
// ТРЁХ видах:
//
//   • `lib/market.ts` (`approveClaim`) — `payload.find`: «записи нет» и «прочитать не
//     удалось» различались САМИ, потому что `find` на отсутствующей записи просто не
//     возвращает документов, а на ошибке базы бросает;
//   • `lib/entry-edits.ts` (`approveEntryEdit`) — `findByID` + `.catch(() => null)`;
//   • `lib/market.ts` (`updateOwnCard`) — `findByID` + `.catch(() => null)`.
//
// `.catch(() => null)` ловит НЕ «записи нет», а ЛЮБУЮ ошибку чтения. Чем это обернулось —
// в очереди предложенных номеров: оборвалось соединение с базой, и правка гасилась со
// статусом 3 («истекла»), номер, предложенный посетителем, ПРОПАДАЛ НАВСЕГДА, а персоналу
// говорилось «запись удалена — правка погашена». Отказ базы выдавался за «карточку удалили» —
// ложь, и заодно тихая потеря данных. В правке карточки владельцем то же самое выдавалось за
// «Это не ваша карточка» (403).
//
// ⚠️ Проверка идёт по МЕСТАМ, а не по правилу, и ищет копию ПО ВСЕМ файлам. Отличие
// персонала от публичного чтения (`lib/published-entry.ts`) — `overrideAccess: true` против
// `false`, и по нему же копия отличается от СПИСОЧНЫХ чтений (`id: { in: … }` — имена
// карточек для очередей персонала и для модерации).
//
// ⚠️ И вторая половина правила: ошибка чтения не должна превращаться в «записи нет». Это
// проверяется у владельца — там, где правило живёт.
{
  const OWNER = "lib/entry-read.ts";

  /**
   * Чтения коллекции `entries` из Payload — с границами вызова.
   *
   * ⚠️ Границы — по скобкам, а не регуляркой до первой `)`: аргументы `find` содержат
   * вложенные объекты (`where: { id: { equals: … } }`), и обрезка по первой скобке отрезала
   * бы условие, по которому вывод «это список или одна запись» и строится.
   */
  const readsOf = (code) => {
    const out = [];
    const re = /\bpayload\s*\.\s*find(ByID)?\s*\(/g;
    let m;
    while ((m = re.exec(code))) {
      let i = m.index + m[0].length;
      let depth = 1;
      while (i < code.length && depth > 0) {
        const ch = code[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
        i += 1;
      }
      out.push({ byId: Boolean(m[1]), args: code.slice(m.index, i), end: i });
    }
    return out;
  };

  /** Читает ли вызов ОДНУ запись справочника ДЛЯ ПЕРСОНАЛА. */
  const isStaffEntryRead = (r) =>
    /collection\s*:\s*["']entries["']/.test(r.args) &&
    /overrideAccess\s*:\s*true/.test(r.args) &&
    (r.byId || /id\s*:\s*\{\s*equals\s*:/.test(r.args)) &&
    !/id\s*:\s*\{\s*in\s*:/.test(r.args);

  // 1. Копия правила — своё чтение записи где-то ещё.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    for (const r of readsOf(code)) {
      if (isStaffEntryRead(r)) copies.push(f);
    }
  }
  if (copies.length === 0) {
    ok(`правило: запись справочника для персонала — копий нет (читает только ${OWNER})`);
  } else {
    fail(
      `правило: запись справочника для персонала — своё чтение в: ${[...new Set(copies)].join(", ")} — ` +
        `это копия правила, а правило живёт в ${OWNER}`,
    );
  }

  // 2. Ошибка чтения не превращается в «записи нет» — у владельца.
  const ownerCode = codeByFile.get(OWNER) ?? "";
  const swallowed = [];
  for (const r of readsOf(ownerCode)) {
    if (!isStaffEntryRead(r)) continue;
    const after = ownerCode.slice(r.end, r.end + 40);
    if (/\.catch\s*\(/.test(after)) swallowed.push(`${OWNER}: .catch у чтения`);
  }
  if (swallowed.length === 0) {
    ok("правило: запись справочника для персонала — ошибка чтения не глотается (null значит «записи нет»)");
  } else {
    fail(
      `правило: запись справочника для персонала — ошибка чтения глотается: ${swallowed.join(", ")} — ` +
        `«записи нет» и «не прочиталось» должны различаться`,
    );
  }
}

// ── 5.32 Экран записи поездки говорит правду: точки и «поможет ли повтор» ───────────────
//
// ⚠️ Что здесь. Правило «отказ сервера — НАВСЕГДА» было написано дважды в одном файле
// (`components/TripRecorder.tsx`) и разошлось, а экран записи поездки говорил человеку
// неправду о двух разных вещах:
//
//   • «ТОЧКИ УШЛИ» — всегда. Сообщение о неудачном закрытии поездки начиналось с этой
//     фразы, а закрытие-то могло не дойти из-за обрыва связи — и тогда точки остались в
//     очереди и НЕ ушли. Человек читал «точки ушли» и верил, что маршрут записан;
//   • «ПОПРОБУЙТЕ ЗАКРЫТЬ ЕЩЁ РАЗ» — и при отказе сервера тоже. То есть один и тот же вид
//     отказа в соседних словах означал то «навсегда» (слова про доставку точек), то
//     «попробуй ещё раз» (слова про закрытие) — а повтор отказа сервера не лечит ничего.
//
// ⚠️ Проверка идёт по МЕСТАМ, а не по правилу: владелец один (`lib/track-client.ts`,
// `isPermanentFailure`), потребитель один (`components/TripRecorder.tsx`), и у потребителя
// запрещена своя копия признака.
//
// ⚠️ Вторая половина — про сообщение: оно обязано строиться из ИТОГА доставки, а не из
// предположения. Иначе экран продолжит утверждать «точки ушли» там, где они лежат в
// очереди. Проверка — по МЕСТУ ВЫЗОВА и по телу функции.
{
  const OWNER = "lib/track-client.ts";
  const WIDGET = "components/TripRecorder.tsx";

  // 1. Своя копия признака «отказ сервера — навсегда» — где-то ещё.
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (/kind\s*===?\s*["']refused["']|["']refused["']\s*===?\s*\w+\.kind/.test(code)) {
      copies.push(f);
    }
  }
  if (copies.length === 0) {
    ok(`правило: отказ сервера — навсегда — своей копии признака нет (владелец ${OWNER})`);
  } else {
    fail(
      `правило: отказ сервера — навсегда — своя копия признака в: ${copies.join(", ")} — ` +
        `признак живёт у владельца (${OWNER}), и правка его ничего не скажет потребителю`,
    );
  }

  // 2. Сообщение о неудачном закрытии строится из итога доставки.
  const widget = codeByFile.get(WIDGET) ?? "";
  const problems = [];
  if (!/closeProblem\s*\(\s*closeFailure\s*,\s*delivery\s*\)/.test(widget)) {
    problems.push(
      `${WIDGET}: сообщение о неудачном закрытии строится без итога доставки — без него ` +
        `экран утверждает «точки ушли» даже там, где они остались в очереди`,
    );
  }
  const fn = /function\s+closeProblem\b/.exec(widget);
  if (!fn) {
    problems.push(`${WIDGET}: функции closeProblem нет`);
  } else {
    const body = widget.slice(fn.index, widget.indexOf("\n}", fn.index));
    if (!/delivery\s*\.\s*complete/.test(body)) {
      problems.push(
        `${WIDGET}: closeProblem не смотрит на итог доставки — «точки ушли» сказано безусловно`,
      );
    }
    // Признак «отказ сервера — навсегда» — у владельца, а не выведен здесь заново.
    if (/kind\s*===?\s*["']refused["']/.test(body)) {
      problems.push(
        `${WIDGET}: closeProblem определяет признак «отказ сервера» сам — правило живёт у ` +
          `владельца (${OWNER})`,
      );
    }
  }
  if (problems.length === 0) {
    ok("правило: экран записи поездки — сообщение о неудачном закрытии говорит правду о точках");
  } else {
    fail("правило: экран записи поездки — " + problems.join("; "));
  }
}

// ── 5.33 Точка трассы: границы названы один раз, и клиент не шлёт то, что сервер не примет ─
//
// ⚠️ Что здесь. Правило «что сервер примет от точки» было написано в ОДНОМ месте — числами
// в роуте (`app/(app)/api/track/route.ts`, `parsePoint`), — а клиент о нём не знал вовсе:
// `lib/track-sampling.ts` (`toApiPoint`) свои числа обрезал «по памяти», а координаты и время
// не обрезал вовсе.
//
// ⚠️ Чем это обернулось. Клиент умел отправить точку, которую сервер не примет НИКОГДА, — а
// сервер отклоняет ПАЧКУ целиком, если плоха хотя бы одна точка в ней. Плохая точка остаётся
// в очереди навсегда (снимаются только ОТПРАВЛЕННЫЕ), а отказ 4xx клиент считает постоянным, —
// и одна плохая точка блокирует доставку ВСЕХ точек поездки. Человек читает «сервер не принял
// точки: сами они не уйдут», а виноват был клиент.
//
// ⚠️ Проверка идёт по МЕСТАМ: правило определено один раз (у владельца), сервер берёт
// канонический пример, клиент берёт канонический пример, и числа точки не написаны руками
// нигде, кроме владельца. Иначе правка границы разъехалась бы с сервером — ровно тот класс,
// что закрыт для остальных границ (§5.9, §5.23).
{
  const OWNER = "lib/track-limits.ts";
  const SERVER = "app/(app)/api/track/route.ts";
  const CLIENT = "lib/track-sampling.ts";

  // 1. Правило определено РОВНО ОДИН РАЗ — у владельца.
  for (const name of ["POINT_LIMITS", "pointAccepted", "pointClamp"]) {
    const defined = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: границы точки трассы — «${name}» определено один раз (${OWNER})`);
    } else {
      fail(
        `правило: границы точки трассы — «${name}» определений ${defined.length} ` +
          `(${defined.join(", ") || "ни одного"}), ожидался один в ${OWNER}`,
      );
    }
  }

  // 2. Сервер берёт канонический пример, а не свой разбор по числам.
  const server = codeByFile.get(SERVER) ?? "";
  if (/pointAccepted/.test(server) && /from "@\/lib\/track-limits"/.test(server)) {
    ok(`правило: границы точки трассы — ${SERVER} берёт канонический пример`);
  } else {
    fail(
      `правило: границы точки трассы — ${SERVER} не берёт канонический пример ` +
        `(нужен pointAccepted из ${OWNER})`,
    );
  }
  // Свой разбор диапазонов у сервера — это копия правила, даже если числа те же.
  if (/Number\.isInteger\(v\)\s*&&\s*v\s*[<>]/.test(server) || /\bint\s*\(/.test(server)) {
    fail(
      `правило: границы точки трассы — ${SERVER} разбирает точку своими числами: ` +
        `правило живёт у владельца (${OWNER})`,
    );
  } else {
    ok(`правило: границы точки трассы — ${SERVER} не разбирает точку своими числами`);
  }

  // 3. Клиент берёт канонический пример и одолжает по общей границе.
  const client = codeByFile.get(CLIENT) ?? "";
  if (/pointClamp/.test(client) && /from "\.\/track-limits\.ts"/.test(client)) {
    ok(`правило: границы точки трассы — ${CLIENT} берёт канонический пример`);
  } else {
    fail(
      `правило: границы точки трассы — ${CLIENT} не берёт канонический пример ` +
        `(нужен pointClamp из ${OWNER})`,
    );
  }

  // 4. Числа точки не написаны руками вне владельца.
  //
  // ⚠️ Числа, у которых есть СВОЙ смысл в другом правиле, глобальным запретом не ловятся:
  // `2_147_483_647` — это ещё и граница int4 для идентификаторов (`DB_INT_MAX`,
  // `lib/request-input.ts`), и запрещать его везде было бы ложью. Поэтому верхняя граница
  // времени проверяется только у потребителей правила точки, а остальные числа — везде.
  const UNIQUE = ["65_535", "65_534", "900_000_000", "1_800_000_000"];
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    for (const v of UNIQUE) {
      if (code.includes(v)) copies.push(`${f}: число ${v} (граница точки) написано руками`);
    }
  }
  for (const f of [SERVER, CLIENT, "lib/track-client.ts"]) {
    const code = codeByFile.get(f) ?? "";
    if (code.includes("2_147_483_647")) {
      copies.push(`${f}: число 2_147_483_647 (верхняя граница времени точки) написано руками`);
    }
  }
  if (copies.length === 0) {
    ok(`правило: границы точки трассы — числа не написаны руками вне владельца (${OWNER})`);
  } else {
    fail(
      "правило: границы точки трассы — числа написаны руками: " + copies.join(", ") +
        ` — границы живут у владельца (${OWNER}), и правка их ничего не скажет потребителям`,
    );
  }
}

// ── 5.34 Заявка «это мой бизнес»: клиент рисует по статусу, который вернул сервер ───────
//
// ⚠️ Что было (промт КАРМАНА #1104). Сервер различал «заявку создали» и «заявка осталась
// прежней» (`created`/`exists`), но ответа «каков статус заявки СЕЙЧАС» вовсе не было.
// Клиент это различение НЕ ЧИТАЛ и рисовал безусловно «заявка отправлена — мы позвоним
// подтвердить» — по ЛЮБОМУ ответу.
//
// Чем это обернулось. Кнопка «Это мой бизнес» видна, пока заявки нет или она истекла
// (статус 3). Но между открытием страницы и нажатием персонал мог заявку ОТКЛОНИТЬ
// (статус 2) или ПОДТВЕРДИТЬ (статус 1), — и тогда кнопка ничего не создаёт: переоткрыть
// можно только истёкшую, а решение человека обходить нельзя. Человек, чью заявку отклонили,
// ждал звонка, которого не будет, — и интерфейс говорил, что всё в порядке. Замерено на
// живой базе: сервер отвечает «exists», в базе `status = 2`, на экране «заявка отправлена».
//
// Правило: сервер — источник правды о состоянии, и клиент рисует по нему ТЕМ ЖЕ правилом,
// что и при первой отрисовке карточки (`claimed` с сервера). Одна копия правила.
{
  const ROUTE = "app/(app)/api/claim/route.ts";
  const WIDGET = "components/EntryActions.tsx";
  const route = codeByFile.get(ROUTE) ?? "";
  const widget = codeByFile.get(WIDGET) ?? "";
  const problems = [];

  // 1. Сервер отдаёт статус заявки.
  if (!/status:\s*r\.status\b/.test(route)) {
    problems.push(`${ROUTE}: ответ не называет статус заявки — клиенту нечем нарисовать правду`);
  }
  // 2. Клиент берёт статус ОТВЕТА, а не ставит свой.
  if (!/setClaim\(\s*typeof\s+j\.status\s*===\s*"number"\s*\?\s*j\.status\s*:\s*0\s*\)/.test(widget)) {
    problems.push(`${WIDGET}: состояние заявки не берётся из ответа сервера`);
  }
  // 3. Безусловного «отправлена» быть не должно: это и есть та ложь.
  if (/setClaim\(\s*0\s*\)/.test(widget)) {
    problems.push(`${WIDGET}: заявка помечается «отправлена» безусловно — по отказу это враньё`);
  }
  // 4. Модуль отдаёт статус заявки наружу (lib/market.ts → createClaim).
  const market = codeByFile.get("lib/market.ts") ?? "";
  if (!/status:\s*number/.test(market) || !/r\.rows\[0\]\?\.status|r\.rows\[0\]\.status/.test(market)) {
    problems.push("lib/market.ts: createClaim не отдаёт фактический статус заявки");
  }

  if (problems.length === 0) {
    ok("правило: заявка «это мой бизнес» — клиент рисует по статусу, который вернул сервер");
  } else {
    fail("правило: заявка «это мой бизнес» — " + problems.join("; "));
  }
}

// ── 5.35 Поле карточки без цифр — не номер: ссылки «позвонить» и отметки о звонке нет ─────
//
// ⚠️ Что было (промт КАРМАНА #1131). Поле карточки — это свободный текст, и «по договору»
// или «уточняйте» в нём обычное дело (`collections/Entries.ts`: `phones[].number` — text).
// Признак «поле — это номер» в проекте есть (`isRealPhone`, `lib/phone-key.ts`), и по нему
// уже прятался виджет кармы. А вот ССЫЛКА «позвонить» строилась ВСЕГДА:
//
//   <a className="dir-phone" href={telHref(p.number)} onClick={onCall}>{p.number}</a>
//
// то есть поле без цифр получало `tel:` без номера — ссылку в пустоту, набирать нечего.
//
// Чем это обернулось. По нажатию на такое поле клиент ещё и ПИСАЛ отметку о звонке
// (`crowd.signal`, `/api/signal`) и спрашивал «дозвонились?». То есть карточка, у которой
// номер не набирается, собирала звонки в агрегате, и «не ответили» по полю, которое
// номером не является, могло выбить её из «быстрого набора» (`lib/hot-numbers.ts`,
// `excluded`: `noAnswer >= 3 && noAnswer * 2 > answered + noAnswer`).
//
// Правило: ссылка «позвонить» и отметка о звонке полагаются ТОЛЬКО настоящему номеру, и
// решает это ВЛАДЕЛЕЦ правила (`telHref` отказывает сам) — потребитель не может построить
// ссылку мимо признака «поле — это номер».
//
// ⚠️ Проверка — НАСТОЯЩИМИ функциями (в `check:client`: `telHref("по договору") === null`),
// а здесь — структурная часть: ссылка строится только владельцем, и отметка о звонке
// висит на ссылке владельца, а не на поле.
{
  const OWNER = "lib/phone-key.ts";
  const CALLER = "components/CallPhones.tsx";
  const problems = [];

  // 1. Ссылка «позвонить» — только из владельца. По ВСЕМ файлам: копия правила в
  //    потребителе — это ровно тот класс, что линза называет «правка в одном месте
  //    ничего не скажет остальным».
  //
  //    Исключение одно — эталон проверки (`scripts/check-client.mjs`): он хранит
  //    ожидаемые значения, а не правило. Сам гейт из проверки исключён выше.
  const EXCEPT = new Set([OWNER, "scripts/check-client.mjs"]);
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (EXCEPT.has(f)) continue;
    if (/tel:/.test(code)) copies.push(f);
  }
  if (copies.length > 0) {
    problems.push(`ссылка «позвонить» строится мимо владельца в: ${copies.join(", ")}`);
  }

  // 2. Отметка о звонке — на ссылке владельца, и только на ней. Раньше обработчик стоял
  //    на поле без проверки, и поле без цифр писало звонок в агрегат карточки.
  const caller = codeByFile.get(CALLER) ?? "";
  const hrefVar = caller.match(/const\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\btelHref\s*\(/);
  const handlers = caller.match(/onClick=\{onCall\}/g) ?? [];
  if (!hrefVar) {
    problems.push(`${CALLER}: ссылка «позвонить» не берётся у владельца (telHref)`);
  } else if (handlers.length !== 1) {
    problems.push(
      `${CALLER}: обработчик отметки о звонке встречается ${handlers.length} раз — он должен быть один, на ссылке`,
    );
  } else {
    const at = caller.indexOf("onClick={onCall}");
    const open = caller.lastIndexOf("<a", at);
    const close = caller.indexOf(">", at);
    const tag = open >= 0 && close > at ? caller.slice(open, close) : "";
    if (!tag.includes(`href={${hrefVar[1]}}`)) {
      problems.push(`${CALLER}: отметка о звонке висит не на ссылке владельца (${hrefVar[1]})`);
    }
  }

  if (problems.length === 0) {
    ok("правило: поле без цифр — не номер: ссылки «позвонить» и отметки о звонке у него нет");
  } else {
    fail("правило: поле без цифр — не номер — " + problems.join("; "));
  }
}

// ── 5.36 Календарные сутки: копия правила ищется ПО ВСЕМ файлам ───────────────────────
//
// ⚠️ Что было. У примитивов «календарная дата суток» (`utcDay`) и «начало календарных
// суток» (`utcDayStart`) копии искались по ЗАКРЫТЫМ спискам: у первого список был из одного
// файла, у второго — не было вовсе. Список закрытый — значит копия в любом другом месте
// проходила молча (тот же урок, что в §5.5, §5.7, §5.9, §5.10, §5.12, §5.13 и §5.15).
//
// И копии были. «Начало суток» было написано руками в трёх местах `lib/track-maintenance.ts`
// (`new Date(Date.UTC(...))`, `new Date(last + "T00:00:00Z")`, `new Date(`${upper}T00:00:00Z`)`)
// и в одном месте гейта `scripts/check-track.mjs`; «календарная дата суток» — в
// `scripts/check-authz.mjs`.
//
// ⚠️ Чем это обернулось. Разбор границы партиции стоял в ДВУХ местах и различался: в
// «удалять ли партицию по сроку» непрочитанная граница давала «не пора» (её проверяли), а в
// «сколько суток осталось» — `NaN`. А `NaN` в сравнении всегда ложь: тревога «запас партиций
// на исходе» — единственное, что предупреждает об остановке приёма точек, — МОЛЧА ГАСЛА
// ровно тогда, когда счёт вычислить не удалось.
//
// Теперь копия ищется по ВСЕМ файлам, а правило разбирается общим примитивом
// (`utcDay`, `utcDayStart`, `utcDayStartOf` — `lib/day.ts`).
{
  const OWNER = "lib/day.ts";
  // 1. «Какая сегодня дата» — свой разбор ISO-строки до дня.
  const DAY_LABEL = /toISOString\(\)\.slice\(\s*0\s*,\s*10\s*\)/;
  // 2. «Начало суток» из момента — своя запись полуночи UTC.
  const START_FROM_MOMENT = /new Date\(\s*Date\.UTC\(|setUTCHours\(\s*0\b/;
  // 3. «Начало суток» из записи дня — своя запись полуночи UTC.
  //
  //    ⚠️ Аргумент `new Date(...)` должен быть НЕ строковым литералом: литерал — это входные
  //    данные проверки («2026-12-01T00:00:00.000Z»), а не построение момента. Иначе гейт
  //    ругался бы на каждое фиксированное время в тестах.
  const START_FROM_LABEL = /new Date\(\s*[^"'`][^)]*T00:00:00/;

  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    const why = [];
    if (DAY_LABEL.test(code)) why.push("свой разбор даты суток");
    if (START_FROM_MOMENT.test(code)) why.push("своё начало суток из момента");
    if (START_FROM_LABEL.test(code)) why.push("своё начало суток из записи дня");
    if (why.length > 0) copies.push(`${f} (${why.join("; ")})`);
  }
  if (copies.length === 0) {
    ok("правило: календарные сутки — копий нет (и разбор даты, и начало суток — только у владельца)");
  } else {
    fail(
      `правило: календарные сутки — своя копия правила в: ${copies.join("; ")} — ` +
        `календарь живёт в ${OWNER}, а копия в потребителе ничего ему не скажет`,
    );
  }
}

// ── 5.37 Потолок переписки и окно её чтения — одно число ───────────────────────────────
//
// ⚠️ Что было. «Сколько сообщений можно написать в поездку» (потолок записи, 300) и
// «сколько сообщений видно» (окно чтения, 200) были ДВУМЯ числами об одном правиле: одно
// жило в `lib/track-chat.ts` константой, второе — параметром по умолчанию в той же функции
// `listMessages`. Владельца у границы не было вовсе: оба числа стояли в потребителе.
//
// ⚠️ Чем это обернулось. В поездке с 201 и более сообщениями первые сто были не видны
// НИКОМУ — ни пассажиру, ни контакту по ссылке. Их не выбрасывали: их шифровали, считали по
// ним лимит записи, хранили по сроку хранения и удаляли вместе с сырьём поездки. А показать
// их не мог никто: `listMessages` отдавал только последние 200 (`ORDER BY seq DESC LIMIT 200`),
// а клиент перезаписывает список ответом целиком (`components/ShareTripPanel.tsx`). Документ
// обещает «до 300 сообщений на поездку» (`docs/SHARING.md`) — то есть обещанное человек
// получал не полностью, и молча.
//
// ⚠️ Почему это проверяется структурно, а не «просто числом». Число границы уже в реестре
// (§5.9): потолок определён один раз, у владельца (`lib/track-limits.ts`). Здесь проверяется
// другое — что ОКНО ЧТЕНИЯ не может разойтись с потолком: рядом с `limit` не должно быть
// числа, написанного руками, и никто не должен сужать окно числом в вызове.
{
  const CHAT = "lib/track-chat.ts";
  const chat = codeByFile.get(CHAT) ?? "";
  const problems = [];
  // 1. Окно чтения — имя владельца, а не число.
  if (!/limit\s*(?::\s*number\s*)?=\s*MAX_PER_TRIP\b/.test(chat)) {
    problems.push("окно чтения переписки не берётся у владельца (MAX_PER_TRIP)");
  }
  // 2. Рядом с «limit» нет числа, написанного руками: окно не может стать своим.
  if (/limit\s*(?::\s*number\s*)?=\s*\d/.test(chat)) {
    problems.push("окно чтения переписки написано руками");
  }
  // 3. Никто не сужает окно числом в вызове — «показать последние 20» снова не появится.
  for (const [f, code] of codeByFile) {
    if (/\blistMessages\(\s*[^,)]+,\s*\d/.test(code)) {
      problems.push(`${f}: окно переписки сужено числом в вызове`);
    }
  }
  if (problems.length === 0) {
    ok("правило: потолок переписки и окно её чтения — одно число (всё, что можно написать, видно)");
  } else {
    fail(
      "правило: потолок переписки и окно её чтения — одно число: " + problems.join("; ") +
        " — окно меньше потолка прячет сообщения от всех сразу: их шифруют, хранят по сроку и " +
        "удаляют вместе с сырьём, а показать не может никто",
    );
  }
}

// ── 5.38 Вызов с адресом: что человек видит в поле — то и уходит в запрос ─────────────────
//
// ⚠️ Что было (промт КАРМАНА #1157). Форма вызова держала значение адреса В ТРЁХ местах:
// подпись выбранной подсказки (`hit`), текст поля (`data.address`) и координаты той же
// подсказки. Поле было НЕКОНТРОЛИРУЕМЫМ с `defaultValue`, а запрос собирался по приоритету
// «подсказка важнее написанного»:
//
//   address: hit?.label ?? data.address,
//
// Что это значило для человека. Выбрал адрес из подсказок, потом ИСПРАВИЛ его в поле — и в
// запрос ушло ПРЕЖНЕЕ значение: бизнес получал адрес, которого человек не выбирал и не видел в
// отправленном. Побочно: `lat`/`lng` брались из подсказки и после правки описывали ДРУГУЮ
// точку — ту, что была выбрана до правки.
//
// Теперь правило одно и у владельца (`lib/address-pick.ts`): адрес в запросе — текст поля, а
// координаты — только пока они описывают ИМЕННО этот адрес. Поле сделано управляемым: у
// значения в поле и значения в запросе не может быть двух копий.
//
// ⚠️ Почему здесь СТРУКТУРНАЯ проверка. Поведение правила проверяется настоящими функциями в
// `check:client` (`addressToSend` — все шесть сценариев). Здесь — то, чего сценарий не видит:
// у формы не должно остаться СВОЕЙ копии правила. Список копий был бы закрытым, поэтому
// поиск идёт по ВСЕМ файлам (тот же урок, что в §5.35–§5.37).
{
  const CONSUMER = "components/EntryActions.tsx";
  const problems = [];
  const consumer = codeByFile.get(CONSUMER) ?? "";

  // 1. Поле адреса — управляемое. Неконтролируемое поле с `defaultValue` показывает одно
  //    значение, а отправляет другое, и расхождение не видно ни человеку, ни по diff'у.
  if (/defaultValue\s*=/.test(consumer)) {
    problems.push(
      `${CONSUMER}: поле адреса неконтролируемое (defaultValue) — в поле и в запросе могут быть разные значения`,
    );
  }

  // 2. У управляемого поля есть значение и обработчик правки — иначе «управляемым» оно
  //    только называется.
  const tag = consumer.match(/<input[^>]*name="address"[\s\S]*?\/>/)?.[0] ?? "";
  if (!tag) {
    problems.push(`${CONSUMER}: не найдено поле адреса (name="address")`);
  } else if (!/value=\{/.test(tag) || !/onChange=\{/.test(tag)) {
    problems.push(`${CONSUMER}: поле адреса не управляется текстом (value/onChange)`);
  }

  // 3. Адрес и координаты в запросе — из владельца, а не из подсказки напрямую.
  if (!/addressToSend\(/.test(consumer)) {
    problems.push(`${CONSUMER}: правило «что уходит в запрос» не берётся у владельца (addressToSend)`);
  }
  // 4. Выбор из подсказок ПИШЕТ подпись в поле — иначе в поле было бы одно, а уехало бы
  //    другое (ровно та поломка, что и была).
  if (!/setAddress\(\s*\w+\.label\s*\)/.test(consumer)) {
    problems.push(`${CONSUMER}: выбор из подсказок не пишет подпись в поле`);
  }

  // 5. Копии правила — по ВСЕМ файлам, а не по закрытому списку.
  const OWNER = "lib/address-pick.ts";
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (/address:\s*\w+\?\.label\s*\?\?/.test(code)) copies.push(`${f} (адрес из подписи напрямую)`);
    else if (/\blat:\s*\w+\?\.lat\b/.test(code) || /\blng:\s*\w+\?\.lon\b/.test(code)) {
      copies.push(`${f} (координаты из подписи напрямую)`);
    }
  }
  if (copies.length > 0) {
    problems.push(`своя копия правила в: ${copies.join(", ")}`);
  }

  if (problems.length === 0) {
    ok("правило: что человек видит в поле — то и уходит в запрос (у формы нет своей копии значения)");
  } else {
    fail("правило: что человек видит в поле — то и уходит в запрос — " + problems.join("; "));
  }
}

// ── 5.39 Чтение из Payload — ЦЕЛИКОМ: потолок чтения не решает, что увидит человек ────────
//
// ⚠️ Что было (промт КАРМАНА #1163). У `payload.find` есть параметр `limit`, и он НИЧЕГО не
// говорит о том, что прочитано ВСЕ: код, который его ставит, получает ПЕРВЫЕ N записей и
// считает, что получил всех. Правило «прочитать по идентификаторам» было написано в трёх
// местах и в трёх видах — с потолками 200, 200 и 300 рядом с пределами СВОИХ выборок.
//
// ⚠️ Чем это обернулось. «Мои карточки» владельца читались с `limit: 50`: владелец с
// пятьюдесятью одной карточкой терял её во всех списках сразу (вызовы, комментарии,
// рейтинг) и получал отказ на права к ней, хотя правку самой карточки мог. Очередь заявок
// персоналу читалась с `limit: 200` при выборке БЕЗ предела: живая запись за пределом
// показывалась как «#<id> (запись удалена)» и БЕЗ телефона — запись объявлялась удалённой,
// и позвонить по ней было нельзя.
//
// ⚠️ И вторая ловушка того же класса: `pagination: false` в Payload означает «все записи»,
// но ЯВНЫЙ `limit` рядом с ним перебивает это — адаптер строит `LIMIT` по числу, а не по
// флажку. Так «все» на самом деле было «первые 1000» (корпус подсказок и поиск близнека по
// названию в форме предложения).
//
// Теперь правило одно и у владельца (`lib/payload-read.ts`): `readByIds` (по списку
// идентификаторов) и `readAll` (по условию) читают ЦЕЛИКОМ, страницами.
//
// ⚠️ Почему здесь СТРУКТУРНАЯ проверка, а не «просто поведение». Поведение проверяется
// гейтом `check:track` (заглушка Payload, которая читает «как настоящий адаптер» — с
// потолком и постранично). Здесь — то, чего сценарий не видит: у потребителя не должно
// остаться СВОЕЙ копии правила. Поиск идёт по ВСЕМ файлам (тот же урок, что в §5.35–§5.38).
//
// ⚠️ Что проверка НЕ запрещает: срез страницы (`DIRECTORY_SLICE`, 500 записей на `/nomera`).
// Это ДРУГОЕ правило, у него свой владелец (`lib/shelves.ts`), и оно обещано человеку
// («500+ номеров»). Проверка ловит только чтение ПО СПИСКУ и запрет «все», разбитый
// явным потолком.
{
  const OWNER = "lib/payload-read.ts";
  const problems = [];

  // 1. Чтение по списку идентификаторов (`id: { in: … }`) — только у владельца.
  //    Одиночное чтение (`id: { equals: … }`) — не список, и оно обрезаться не может.
  const LIST_BY_IDS = /id\s*:\s*\{\s*in\s*:/;
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (LIST_BY_IDS.test(code)) {
      problems.push(`${f}: своё чтение по списку идентификаторов — правило живёт в ${OWNER}`);
    }
  }

  // 2. «Все записи» (`pagination: false`) и явный потолок рядом — противоречие: флажок
  //    обещает «все», а число оставляет «первые N». Читать надо целиком, страницами.
  const ALL_WITH_CAP = /pagination\s*:\s*false[\s\S]{0,200}?\blimit\s*:|limit\s*:\s*\d+[\s\S]{0,200}?pagination\s*:\s*false/;
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (ALL_WITH_CAP.test(code)) {
      problems.push(`${f}: «все записи» (pagination: false) с явным limit — это «первые N»`);
    }
  }

  // 3. Потребители берут канонического владельца.
  for (const f of [
    "lib/market.ts",
    "lib/entry-edits.ts",
    "lib/comments.ts",
    "lib/org-cache.ts",
    "app/(app)/api/suggest/route.ts",
  ]) {
    const code = codeByFile.get(f) ?? "";
    if (!/from\s+["'](@\/lib\/payload-read|\.\/payload-read\.ts)["']/.test(code)) {
      problems.push(`${f}: правило «прочитать из Payload целиком» не берётся у владельца`);
    }
  }

  if (problems.length === 0) {
    ok("правило: чтение из Payload — целиком (своих копий нет, «все» не разбито потолком)");
  } else {
    fail("правило: чтение из Payload — целиком — " + problems.join("; "));
  }
}

// ── 5.40 Очередь регламента идёт через владельца изоляции ──────────────────────────────
//
// ⚠️ Что здесь проверяется и почему именно это. Правило «отказ одного элемента очереди —
// не отказ очереди» живёт у владельца (`lib/queue-isolation.ts`), и реестр примитивов
// (§5) проверяет, что оно определено один раз и что потребители берут канонический
// экземпляр. Но этого мало: потребитель может взять канонический экземпляр И ОДНОВРЕМЕННО
// оставить свою очередь рукописным циклом со своей изоляцией — и тогда изоляция будет
// работать наполовину, ровно как было с аккаунтами.
//
// Чем это обернулось. Перепроверка «аккаунт всё ещё просрочен» бросала наружу, тогда как
// удаление перехватывало ошибку: правило было выполнено для половины шагов, а очередь
// аккаунтов останавливалась на первом битом — навсегда (кандидаты по `ORDER BY id`).
//
// Проверка — по форме, а не по смыслу: очередь регламента выражается СПИСКОМ элементов,
// который отдаётся владельцу, а не рукописным циклом. Цикл, вернувшийся в потребителя,
// означает ровно ту половинчатость, из-за которой всё и началось.
//
// Ищем по КОДУ (комментарии выкинуты): иначе объяснение в тексте считалось бы за копию.
{
  const OWNER = "lib/queue-isolation.ts";
  const problems = [];
  const QUEUES = [
    // файл, запрещённая форма рукописной очереди (цикл по списку кандидатов)
    ["lib/account-retention.ts", /for\s*\(\s*const\s+\w+\s+of\s+due\b/],
    ["lib/track-maintenance.ts", /for\s*\(\s*const\s+\w+\s+of\s+due\.rows\b/],
  ];
  for (const [f, handWritten] of QUEUES) {
    const code = codeByFile.get(f) ?? "";
    if (!/isolateQueue\(/.test(code)) {
      problems.push(`${f}: правило «отказ одного элемента — не отказ очереди» не берётся у владельца`);
    }
    if (handWritten.test(code)) {
      problems.push(`${f}: очередь написана рукописным циклом — своя изоляция живёт наполовину`);
    }
  }
  const owner = codeByFile.get(OWNER) ?? "";
  if (!/export\s+async\s+function\s+isolateQueue\b/.test(owner)) {
    problems.push(`${OWNER}: владелец правила изоляции не найден`);
  }
  if (problems.length === 0) {
    ok("правило: очередь регламента изолирована через владельца (своих очередей нет)");
  } else {
    fail("правило: очередь регламента изолирована через владельца — " + problems.join("; "));
  }
}

// ── 5.41 Выключатель записи поездки — один владелец ──────────────────────────────────────
//
// ⚠️ Что здесь проверяется. Правило «открыт ли этап записи» — это мастер-выключатель
// `TRACK_RECORDING=on`, и он был написан в ЧЕТЫРЁХ местах:
//
//   • `lib/track-gate.ts` — у владельца;
//   • `app/(app)/api/track/route.ts` — «выключенная запись невидима целиком»;
//   • `app/(app)/zapis/page.tsx` — страница записи;
//   • `components/ProfileButton.tsx` — пункт меню «Запись поездки».
//
// Все четыре читали одну и ту же переменную и сравнивали её с одним и тем же значением —
// то есть ПОВЕДЕНИЕ БЫЛО ОДИНАКОВЫМ. Именно поэтому это не поломка, а ловушка: правка
// правила в одном месте ничего не сказала бы остальным, и по diff'у это не видно.
//
// Чем это обернулось бы. Выключатель существует ровно затем, чтобы владелец закрыл этап
// записи ОДНОЙ строкой в env на боксе, без выкатки. Стоит ему однажды добавить к нему
// второе условие (окно дат, флаг по площадке), и три копии из четырёх разойдутся молча:
// меню покажет ссылку в 404, а приём точек продолжится, — или наоборот, страница скажет
// «запись закрыта», а эндпоинт поездку примет.
//
// ⚠️ Реестр примитивов (§5) этот выключатель не ловил: правило «по одному экземпляру на
// правило» проверяет ОПРЕДЕЛЕНИЕ функции, а здесь копия — это не определение, а чтение
// переменной. Правило в списке гейта не значило бы ничего, поэтому выключатель вынесен
// владельцу (`recordingEnabled`, `lib/track-gate.ts`) и проверяется отдельно.
//
// ⚠️ Ищем по КОДУ (комментарии выкинуты): объяснение в тексте считалось бы за копию.
{
  const OWNER = "lib/track-gate.ts";
  // Потребители выключателя: обязаны брать предикат у владельца.
  const CONSUMERS = [
    "app/(app)/api/track/route.ts",
    "app/(app)/zapis/page.tsx",
    "components/ProfileButton.tsx",
  ];
  // Кто переменную трогать может, НЕ решая по ней: гейт ставит и снимает её.
  const EXCEPTIONS = [
    ["scripts/check-track.mjs", "гейт сам ставит и снимает выключатель, чтобы проверить оба положения"],
  ];
  // РЕШЕНИЕ по выключателю — сравнение с «on». Присваивание и чтение без сравнения
  // решением не являются (гейт читает переменную, чтобы вернуть её как было).
  const DECIDE = /TRACK_RECORDING\s*(===|!==)\s*["']on["']/;
  const MENTION = /TRACK_RECORDING/;

  const problems = [];
  const owner = codeByFile.get(OWNER) ?? "";
  if (!/export\s+function\s+recordingEnabled\b/.test(owner)) {
    problems.push(`${OWNER}: владелец правила не найден (recordingEnabled)`);
  }
  if (!DECIDE.test(owner)) {
    problems.push(`${OWNER}: владелец не решает по выключателю — решение должно быть у него`);
  }

  const exempt = new Map(EXCEPTIONS);
  const deciders = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (DECIDE.test(code)) {
      if (exempt.has(f)) problems.push(`${f}: в исключении, но решает по выключателю — исключение не по делу`);
      else deciders.push(f);
      continue;
    }
    // Переменную упоминать можно только там, где её ставят и снимают, — иначе это
    // зачаток второй копии правила.
    if (MENTION.test(code) && !exempt.has(f)) {
      problems.push(`${f}: упоминает выключатель записи, а решать по нему не в праве — бери предикат у владельца`);
    }
  }
  if (deciders.length > 0) {
    problems.push(`выключатель записи решается в ${deciders.length} местах вместо одного: ${deciders.join(", ")}`);
  }

  for (const f of CONSUMERS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: потребитель выключателя исчез — список гниёт`);
      continue;
    }
    if (!/from\s+["']@\/lib\/track-gate["']/.test(code) || !/recordingEnabled\s*\(/.test(code)) {
      problems.push(`${f}: предикат выключателя не берётся у владельца (${OWNER})`);
    }
  }

  // Исключение без выключателя — список гниёт: правило перестало быть актуальным.
  const stale = EXCEPTIONS.filter(([f]) => !MENTION.test(codeByFile.get(f) ?? "")).map(([f]) => f);
  if (stale.length > 0) {
    problems.push(`исключения без выключателя: ${stale.join(", ")} — список гниёт`);
  }

  if (problems.length === 0) {
    ok(`правило: выключатель записи поездки — один владелец (${OWNER}), потребителей ${CONSUMERS.length}`);
  } else {
    fail("правило: выключатель записи поездки — один владелец — " + problems.join("; "));
  }
}

// ── 5.42 Строка поездки в переписке — замок и чтение одним запросом ───────────────────────
//
// ⚠️ Что здесь проверяется. В `lib/track-chat.ts` строка поездки бралась ДВАЖДЫ: сначала
// `SELECT id FROM track.trip … FOR UPDATE`, результат которого ВЫБРАСЫВАЛСЯ, а потом ещё
// один `SELECT` тех же полей. То есть на каждое сообщение — лишний круглёт к базе в пуле,
// общем с приёмом точек поездки (`max: 4`).
//
// Ровно тот класс, что уже закрыт в `lib/track-share.ts`: «строка поездки читалась дважды:
// здесь — на проверке права, и ещё раз — на свойстве». Там это убрали, а здесь — нет.
//
// ⚠️ Проверка по форме, а не по смыслу: отдельный запрос, выбирающий из строки поездки ТОЛЬКО
// `id`, — это и есть «чтение, результат которого выбрасывается». Замок должен браться тем же
// запросом, который читает строку.
{
  const MODULE = "lib/track-chat.ts";
  const code = codeByFile.get(MODULE) ?? "";
  const problems = [];
  if (/SELECT\s+id\s+FROM\s+track\.trip/i.test(code)) {
    problems.push(`${MODULE}: строка поездки берётся отдельным запросом только ради id — замок и чтение должны быть одним запросом`);
  }
  if (!/FOR UPDATE/.test(code)) {
    problems.push(`${MODULE}: замок на строку поездки не берётся`);
  }
  if (problems.length === 0) {
    ok("правило: строка поездки в переписке читается одним запросом (замок и чтение вместе)");
  } else {
    fail("правило: строка поездки в переписке читается одним запросом — " + problems.join("; "));
  }
}

// ── 5.43 Граница района — один владелец ──────────────────────────────────────────────────
//
// ⚠️ Что было. Граница Малмыжа была написана в ТРЁХ местах и в трёх видах:
//
//   • `components/MapView.tsx` — `BOUNDS` (углы видимой карты) и `MIN_ZOOM`;
//   • `scripts/build_map_extract.py` — `CITY` + `MARGIN_KM` (та же граница, из которой
//     считается вырезка тайлов) и `--min-zoom`;
//   • `app/(app)/api/order/route.ts` — границы широты и долготы, которые принимает вызов
//     с адресом.
//
// Поведение у них было ОДНО, а правка одной копии ничего не сказала бы остальным. Расхождение
// между картой и вырезкой выглядит так: тайлов за границей вырезки просто нет, и по краю
// карты остаётся полоса пустоты. Расхождение между границей вызова и городом — точка из
// подсказок адреса, которую вызов с адресом не принимает.
//
// ⚠️ Почему числа лежат в ФАЙЛЕ ДАННЫХ, а не в модуле. Их читают ДВА языка: Python (вырезка
// карты) и TypeScript (карта и приём координат), а общего импорта между ними нет. Владелец
// чисел — `data/region.json`; владелец ПРАВИЛА в TypeScript — `lib/region.ts`, и он
// единственный, кто этот файл читает.
//
// ⚠️ Проверка — по четырём независимым признакам, и каждый ловит свой класс расхождения:
//
//   1. числа района есть только у владельца: и точные числа владельца, и любая ПАРА
//      координатных литералов в коде (так ловится и новая копия, и старая округлённая);
//   2. потребители берут числа у владельца — по форме импорта и по отсутствию своих
//      границ рядом;
//   3. смысловая граница: окно приёма координат содержит весь город;
//   4. данные подтверждают правило: весь корпус адресов (точки, из которых человек
//      реально выбирает адрес) лежит внутри окна приёма.
{
  const OWNER_FILE = "data/region.json";
  const OWNER_MODULE = "lib/region.ts";
  const MAP_VIEW = "components/MapView.tsx";
  const ORDER_ROUTE = "app/(app)/api/order/route.ts";
  const EXTRACT = "scripts/build_map_extract.py";
  const problems = [];

  let region = null;
  try {
    region = JSON.parse(read(OWNER_FILE));
  } catch (e) {
    problems.push(`${OWNER_FILE}: не читается или не JSON — ${e.message}`);
  }

  if (region) {
    const isBox = (b) =>
      b && ["west", "south", "east", "north"].every((k) => typeof b[k] === "number" && Number.isFinite(b[k]));
    if (!isBox(region.city)) problems.push(`${OWNER_FILE}: «city» — не прямоугольник из четырёх чисел`);
    if (!isBox(region.served)) problems.push(`${OWNER_FILE}: «served» — не прямоугольник из четырёх чисел`);
    if (typeof region.minZoom !== "number") problems.push(`${OWNER_FILE}: нет числа «minZoom»`);
    if (isBox(region.city)) {
      if (region.city.west >= region.city.east) problems.push(`${OWNER_FILE}: запад не меньше востока`);
      if (region.city.south >= region.city.north) problems.push(`${OWNER_FILE}: юг не меньше севера`);
    }

    // ⚠️ Окно приёма координат обязано содержать весь город. Иначе точка из подсказок
    // адреса (а она внутри города) не примет вызов с адресом — и человек получит
    // отказ на правильном адресе.
    const call = region.call;
    const callOk =
      call && ["latMin", "latMax", "lngMin", "lngMax"].every((k) => typeof call[k] === "number");
    if (!callOk) {
      problems.push(`${OWNER_FILE}: «call» — не четыре числа (latMin/latMax/lngMin/lngMax)`);
    } else if (isBox(region.city)) {
      if (call.latMin > region.city.south || call.latMax < region.city.north) {
        problems.push(
          `${OWNER_FILE}: окно приёма по широте (${call.latMin}…${call.latMax}) не содержит ` +
            `город (${region.city.south}…${region.city.north})`,
        );
      }
      if (call.lngMin > region.city.west || call.lngMax < region.city.east) {
        problems.push(
          `${OWNER_FILE}: окно приёма по долготе (${call.lngMin}…${call.lngMax}) не содержит ` +
            `город (${region.city.west}…${region.city.east})`,
        );
      }
    }

    // ⚠️ Данные подтверждают правило: корпус адресов — это точки, из которых человек
    // выбирает адрес в форме вызова. Вне окна приёма они быть не должны.
    try {
      const index = JSON.parse(read("data/addresses.json"));
      let west = 180, east = -180, south = 90, north = -90;
      for (const [, , lat, lon] of index.addresses) {
        if (lat < south) south = lat;
        if (lat > north) north = lat;
        if (lon < west) west = lon;
        if (lon > east) east = lon;
      }
      if (callOk) {
        if (south < call.latMin || north > call.latMax || west < call.lngMin || east > call.lngMax) {
          problems.push(
            `корпус адресов (шир. ${south}…${north}, долг. ${west}…${east}) выходит за окно ` +
              `приёма (шир. ${call.latMin}…${call.latMax}, долг. ${call.lngMin}…${call.lngMax}) — ` +
              "вызов с адресом откажет человеку на его же адресе",
          );
        }
      }
    } catch (e) {
      problems.push(`корпус адресов не читается — сверка окна приёма не выполнена: ${e.message}`);
    }
  }

  // ⚠️ Числа района — только у владельца. Ищутся и точные числа владельца, и ЛЮБАЯ пара
  // координатных литералов: так ловится и новая копия границы, и старая округлённая
  // (она отличается от точной на 5,5 м, но форма у неё та же — пара чисел подряд).
  //
  // Совпадение — ПО ГРАНИЦЕ СЛОВА: `56.4` не должно ловиться в `56.45`, иначе в коде
  // нельзя было бы написать никакую соседнюю долготу.
  const owned = [];
  if (region) {
    for (const box of [region.city, region.served]) {
      if (!box) continue;
      for (const k of ["west", "south", "east", "north"]) {
        if (typeof box[k] === "number") {
          owned.push(String(box[k]));
          owned.push(box[k].toFixed(4));
        }
      }
    }
    if (region.call) {
      for (const k of ["latMin", "latMax", "lngMin", "lngMax"]) {
        if (typeof region.call[k] === "number") owned.push(String(region.call[k]));
      }
    }
  }
  const litRe = (lit) =>
    new RegExp(`(?<![0-9A-Za-z_.])${lit.replace(/\./g, "\\.")}(?![0-9A-Za-z_])`);
  const PAIR = /\b5[06]\.\d+\b[^0-9A-Za-z_]*,\s*5[06]\.\d+\b/;
  for (const [f, code] of codeByFile) {
    for (const lit of owned) {
      if (litRe(lit).test(code)) problems.push(`${f}: число границы района (${lit}) — числа у владельца (${OWNER_FILE})`);
    }
    if (PAIR.test(code)) {
      problems.push(`${f}: пара координатных литералов — граница района пишется у владельца (${OWNER_FILE})`);
    }
  }
  // Python-вырезка — не в `codeByFile` (там только ts/tsx/mjs), поэтому проверяется отдельно.
  const extractCode = read(EXTRACT);
  for (const lit of owned) {
    if (litRe(lit).test(extractCode)) problems.push(`${EXTRACT}: число границы района (${lit}) — числа у владельца (${OWNER_FILE})`);
  }

  // ⚠️ Потребители берут числа у владельца — по форме импорта и по отсутствию своих копий.
  const mapCode = codeByFile.get(MAP_VIEW) ?? "";
  if (!/from "@\/lib\/region"/.test(mapCode)) problems.push(`${MAP_VIEW}: не берёт границу у владельца (@/lib/region)`);
  if (!/MAP_BOUNDS/.test(mapCode)) problems.push(`${MAP_VIEW}: не использует MAP_BOUNDS владельца`);
  if (!/MIN_ZOOM/.test(mapCode)) problems.push(`${MAP_VIEW}: не использует MIN_ZOOM владельца`);
  if (/\bBOUNDS\b\s*[:=]/.test(mapCode)) problems.push(`${MAP_VIEW}: своя граница карты — она должна быть у владельца`);

  const orderCode = codeByFile.get(ORDER_ROUTE) ?? "";
  if (!/from "@\/lib\/region"/.test(orderCode)) problems.push(`${ORDER_ROUTE}: не берёт границы координат у владельца (@/lib/region)`);
  if (!/callLat\(/.test(orderCode) || !/callLng\(/.test(orderCode)) {
    problems.push(`${ORDER_ROUTE}: не использует callLat/callLng владельца`);
  }
  if (/\bnum\s*\(/.test(orderCode)) problems.push(`${ORDER_ROUTE}: своя проверка границ координат — она должна быть у владельца`);

  if (!/region\.json/.test(extractCode)) problems.push(`${EXTRACT}: не читает границу из ${OWNER_FILE}`);
  if (/CITY\s*=\s*\(/.test(extractCode)) problems.push(`${EXTRACT}: своя копия границы города — она должна быть у владельца`);

  // Владелец правила в TypeScript — единственный, кто читает файл чисел. Гейты читать
  // могут (они проверяют, а не пользуются), но продуктовый код — не может: второй путь
  // импорта к границе означал бы, что её правка разойдётся по двум местам молча.
  const importers = [...codeByFile.entries()]
    .filter(([f, code]) => !f.startsWith("scripts/") && /data\/region\.json/.test(code))
    .map(([f]) => f);
  if (importers.length !== 1 || importers[0] !== OWNER_MODULE) {
    problems.push(
      `файл границы читает не только владелец правила: ${importers.join(", ") || "никто"} ` +
        `(ожидался только ${OWNER_MODULE})`,
    );
  }

  if (problems.length === 0) {
    ok(
      `правило: граница района — один владелец (${OWNER_FILE} → ${OWNER_MODULE}); ` +
        `потребителей 3, копий чисел нет`,
    );
  } else {
    fail("правило: граница района — один владелец — " + problems.join("; "));
  }
}

// ── 5.44 Ответ на вопрос — один: потребитель спрашивает владельца ───────────────────────
//
// ⚠️ Что было. Три вопроса, у которых есть ВЛАДЕЛЕЦ, потребители задавали заново — и
// отвечали по-своему:
//
//   • «моя ли карточка?» — правило `isOwnCard` (`lib/entry-owner.ts`). Кабинет отвечал на
//     него СПИСКОМ своих карточек (`ownedEntries`) и сравнивал сам: один вопрос — два
//     ответа, а вопрос про ОДНУ карточку стоил чтения ВСЕХ карточек владельца.
//
//   • «какое целое примет база?» — правило `isDbInt` (`lib/request-input.ts`). Клиент
//     точки проверял номер точки своей строкой (`Number.isInteger`), тогда как сервер —
//     `isDbInt`, то есть int4. «Целое» и «целое, которое примет база» — разные вещи.
//
//   • «отозвана ли ссылка?» — правило владельца (`lib/track-share.ts`). Отзыв срабатывал
//     РОВНО ОДИН РАЗ (`revoked_at IS NULL`), и повторный вызов показывал человеку «не
//     удалось отозвать» на действии, которое удалось.
//
// ⚠️ И — ГЛАВНОЕ — гейт, который это проверял, искал копии по ЗАКРЫТЫМ спискам файлов. У
// примитива «владелец карточки» список потребителей был из трёх файлов, а копия в
// `app/(app)/api/cabinet/route.ts` проходила МОЛЧА: гейт говорил «правило определено один
// раз», и это была ложь — правило определялось один раз, а РЕШАЛИ его в двух местах.
//
// Теперь копия ищется по ВСЕМ файлам (тот же урок, что в §5.36, §5.38 и §5.39), и
// потребитель, который задаёт вопрос, спрашивает владельца.
{
  const problems = [];

  // ── 1. «Моя ли карточка?» — решение принимает правило владельца ──────────────────────
  {
    const OWNER = "lib/entry-owner.ts";
    // Свой разбор значения владельца («число или объект отношения»).
    const HAND_ROLLED = /Number\(\s*\w+\.owner\s*\)|typeof\s+\w+\.owner\s*===/;
    // Прямое сравнение владельца с пользователем.
    const DIRECT = /owner\s*(===|!==)\s*\w*(?:[Uu]ser|[Vv]iewer)\w*/;
    // Решение вопроса про КАРТОЧку сканированием списка «моих карточек».
    const LIST_SCAN = /ownedEntries\([^)]*\)\s*\)?\s*\.\s*(some|map|find|filter)\s*\(/;
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      if (HAND_ROLLED.test(code)) {
        problems.push(`${f}: свой разбор значения владельца — правило у ${OWNER} (isOwnCard)`);
      }
      if (DIRECT.test(code)) {
        problems.push(`${f}: прямое сравнение владельца с пользователем — правило у ${OWNER} (isOwnCard)`);
      }
      if (LIST_SCAN.test(code)) {
        problems.push(`${f}: вопрос «моя ли карточка» решён сканированием списка — правило у ${OWNER} (isOwnCard)`);
      }
    }
    // Потребитель, который спрашивает правило, — обязан взять его у владельца.
    const CABINET = "app/(app)/api/cabinet/route.ts";
    const cabinet = codeByFile.get(CABINET) ?? "";
    if (!/\bownsEntry\s*\(/.test(cabinet)) {
      problems.push(`${CABINET}: не спрашивает правило владельца карточки (ownsEntry)`);
    }
  }

  // ── 2. «Какое целое примет база?» — клиент точки и сервер понимают её одинаково ───────
  //
  // ⚠️ Клиент проверяет номер точки ДО отправки, и сервер отклоняет ПАЧКУ целиком, если плоха
  // хотя бы одна точка в ней. Клиент при этом считает отказ 4xx ПОСТОЯННЫМ (см.
  // `isPermanentFailure`, `lib/track-client.ts`) — то есть одна точка, которую сервер не
  // примет, заблокировала бы доставку ВСЕХ точек поездки навсегда. Поэтому «какой номер
  // примет база» должно быть ОДНО правило — то, что у сервера (`isDbInt`, int4).
  {
    const CLIENT = "lib/track-client.ts";
    const client = codeByFile.get(CLIENT) ?? "";
    if (!/isDbInt\(\s*\w+\.nextSeq\s*\)/.test(client)) {
      problems.push(`${CLIENT}: счётчик точек (nextSeq) проверяется не тем правилом, что у сервера (isDbInt)`);
    }
    if (!/isDbInt\(\s*\w+\.seq\s*\)/.test(client)) {
      problems.push(`${CLIENT}: номер точки (seq) проверяется не тем правилом, что у сервера (isDbInt)`);
    }
    // По ВСЕМ файлам: своей проверки «целое» для номера точки быть не должно.
    const OWNER = "lib/request-input.ts";
    const OWN_INTEGER = /Number\.isInteger\(\s*[A-Za-z_$][\w$]*\.?(?:nextSeq|seq)\b/;
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      if (OWN_INTEGER.test(code)) {
        problems.push(`${f}: своя проверка «целое» для номера точки — правило у ${OWNER} (isDbInt)`);
      }
    }
  }

  // ── 3. «Отозвана ли ссылка?» — отзыв это состояние, а не разовое действие ─────────────
  //
  // ⚠️ Отзыв срабатывал РОВНО ОДИН РАЗ, и повторный вызов (двойное нажатие, потерянный
  // ответ, вторая вкладка) получал 404 — то есть человек, который только что успешно
  // отозвал ссылку, читал «не удалось отозвать». Отзыв идемпотентен: отозванная ссылка —
  // успех, и отказ остаётся только у действительно несуществующей ссылки.
  {
    const OWNER = "lib/track-share.ts";
    const owner = codeByFile.get(OWNER) ?? "";
    if (!/revoked_at\s+IS\s+NOT\s+NULL/.test(owner)) {
      problems.push(
        `${OWNER}: отзыв не отличает «уже отозвана» от «такой ссылки нет» — повторный отзыв будет отказом`,
      );
    }
    // Панель: свой отказ она показывает, только спросив сервер, что он думает о ссылке.
    const PANEL = "components/ShareTripPanel.tsx";
    const panel = codeByFile.get(PANEL) ?? "";
    const revokeFn = panel.match(/async function revoke\([\s\S]*?\n {2}\}/)?.[0] ?? "";
    if (!revokeFn) {
      problems.push(`${PANEL}: не найден обработчик отзыва ссылки`);
    } else if ((revokeFn.match(/\brefresh\(/g) ?? []).length < 2) {
      problems.push(`${PANEL}: отказ от отзыва показывается, не спросив сервер, что он думает о ссылке`);
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: ответ на вопрос — один (владелец карточки, целое для база, отзыв ссылки) — " +
        "потребители спрашивают владельца, копий нет (искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: ответ на вопрос — один — " + problems.join("; ") +
        " — свой ответ в потребителе разойдётся с правилом молча, и по diff'у это не видно",
    );
  }
}

// ── 5.45 Контракт «сервер ↔ браузер» — один: форма ответа живёт у владельца ───────────────
//
// ⚠️ Что здесь проверяется. ФОРМА ответа сервера — то, что кладётся в JSON и читается
// браузером, — была написана в компоненте, а не у того, кто ответ строит. Это последний
// класс копий, который линза ещё не называла: все прочие проверяли ПРАВИЛА (число,
// предикат, приёмку), а здесь проверяется ФОРМА.
//
// Что было. Два контракта из двух:
//
//   • «подсказка адреса» (`GET /api/search`) — форма `Hit` была объявлена ДВАЖДЫ: у
//     модуля, который подсказки производит (`lib/addresses.ts`), и у компонента, который
//     их рисует (`components/MapView.tsx`). Браузер брал форму у виджета, а ответ сервера
//     проверялся по форме ВИДЖЕТА, а не по той, которую сервер на самом деле шлёт;
//   • «подсказка организации» (`GET /api/orgs`) — форма была написана в ТРЁХ местах: у
//     модуля (`lib/org-search.ts`), списком полей при сборке ответа в роуте и у компонента
//     (`components/OrgPicker.tsx`). Формы разошлись УЖЕ: у владельца адрес —
//     `string | null` (всегда есть), у компонента — `address?: string | null` (может не
//     быть вовсе).
//
// Чем это грозит. TypeScript проверяет ответ сервера по той форме, которую объявил
// потребитель, — то есть по копии. Сервер добавляет поле, или перестаёт его слать, или
// меняет его тип: копия в компоненте об этом не знает, и ошибка видна только глазами —
// то есть на живом человеке. Это ровно тот класс, что линза называла «правка в одном
// месте ничего не скажет остальным», только формой: вместо двух правил — две ФОРМЫ.
//
// ⚠️ Ищем по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39 и §5.44): список
// закрытых адресов давал бы ложную гарантию — копия в любом другом месте прошла бы
// молча.
//
// ⚠️ И контракт не берут из компонента. Форма ответа — это договор СЕРВЕРА и браузера,
// и живёт она у того, кто ответ строит. «Виджет объявил, как выглядит ответ» — это
// вторая копия договора, просто написанная в другом файле.
{
  const problems = [];

  // [имя контракта, файл-владелец, путь импорта владельца, потребители в браузере,
  //  роут, который этот контракт кладёт в ответ]
  const CONTRACTS = [
    [
      "Hit",
      "lib/addresses.ts",
      "@/lib/addresses",
      ["components/AddressSearch.tsx", "components/MapView.tsx", "components/HomeMap.tsx"],
      "app/(app)/api/search/route.ts",
    ],
    [
      "OrgSuggestion",
      "lib/org-search.ts",
      "@/lib/org-search",
      ["components/OrgPicker.tsx", "components/SuggestForm.tsx"],
      "app/(app)/api/orgs/route.ts",
    ],
    // ⚠️ ФОРМА ОТВЕТА (а не только её содержимое). Пока в списке были только два контракта —
    // подсказка адреса и подсказка организации, — а остальные ответы (лента комментариев,
    // голос, оценка, вид поездки) писались формой ВДВАЖДЫ: в роуте, как сервер кладёт, и в
    // компоненте, как браузер читает. Про формы, которые УЖЕ расходились, линза писала
    // отдельно (см. §5.45 в тексте), но гейт молчал — потому что контракта в списке не было.
    //
    // Копия формы в компоненте — это ровно тот класс, что линза называет «правка в одном
    // месте ничего не скажет остальным», только формой: вместо двух правил — две ФОРМЫ.
    [
      "SearchAnswer",
      "lib/addresses.ts",
      "@/lib/addresses",
      ["components/AddressSearch.tsx"],
      "app/(app)/api/search/route.ts",
    ],
    [
      "OrgAnswer",
      "lib/org-search.ts",
      "@/lib/org-search",
      ["components/OrgPicker.tsx"],
      "app/(app)/api/orgs/route.ts",
    ],
    [
      "KarmaAnswer",
      "lib/karma.ts",
      "@/lib/karma",
      ["components/KarmaVote.tsx"],
      "app/(app)/api/karma/route.ts",
    ],
    [
      "RateAnswer",
      "lib/ratings.ts",
      "@/lib/ratings",
      ["components/RateWidget.tsx"],
      "app/(app)/api/rate/route.ts",
    ],
    [
      "CommentFeedAnswer",
      "lib/comments.ts",
      "@/lib/comments",
      ["components/EntryComments.tsx"],
      "app/(app)/api/comment/route.ts",
    ],
    [
      "CommentActionAnswer",
      "lib/comments.ts",
      "@/lib/comments",
      ["components/EntryComments.tsx"],
      "app/(app)/api/comment/route.ts",
    ],
    [
      "CommentItem",
      "lib/comments.ts",
      "@/lib/comments",
      ["components/EntryComments.tsx"],
      "app/(app)/api/comment/route.ts",
    ],
    // ⚠️ Вид поездки — владелец у него был (`ShareView`, `lib/track-share.ts`), а в списке
    // контрактов его не было: гейт проверял «объявлено один раз» только для двух форм, и
    // копия `ShareView` в компоненте прошла бы молча.
    [
      "ShareView",
      "lib/track-share.ts",
      "@/lib/track-share",
      ["components/TripView.tsx"],
      "app/(app)/api/t/[lookup]/route.ts",
    ],
    // ⚠️ ФОРМА ОТВЕТА `/api/track` — десять действий на один эндпоинт, и формы не было
    // НИГДЕ. Роут собирал тела по памяти (`NextResponse.json({…})`, а `json()` принимает
    // `any` — TypeScript эти тела не проверял), а браузер читал поля по именам и без
    // формы: `Number(r.tripId)`, `String(r.writeToken)`, `r.shares as ShareInfo[]`.
    // Теперь форма одна и у того, кто ответ строит (`TrackAnswer`, `lib/track-answer.ts`).
    [
      "TrackAnswer",
      "lib/track-answer.ts",
      "@/lib/track-answer",
      ["components/TripRecorder.tsx", "components/ShareTripPanel.tsx"],
      "app/(app)/api/track/route.ts",
    ],
    // ⚠️ Форма ответа отправки сообщения (`POST /api/t/<lookup>/chat`) — эндпоинт другой,
    // а договор с браузером тот же. Она была в списке контрактов? Нет: её и не было — роут
    // отдавал `{ ok: true, seq }` и `{ error }` по памяти, а браузер тело не читал вовсе.
    [
      "ChatAnswer",
      "lib/chat-answer.ts",
      "@/lib/chat-answer",
      ["components/TripView.tsx"],
      "app/(app)/api/t/[lookup]/chat/route.ts",
    ],
    // ⚠️ ФОРМА ОТВЕТА УСПЕХА — последний класс копий формы. Пока были объявлены только формы
    // ЧТЕНИЯ (ответы с данными) и тело отказа, а тела УСПЕХА у девяти «простых» роутов не
    // были объявлены НИГДЕ: `{ok: true}`, `{ok: true, result}`, `{ok: true, worker}`,
    // `{ok: true, status}`, `{ok: true, id}` собирались руками (`NextResponse.json()` принимает
    // `any` — то есть TypeScript эти тела НЕ проверял вовсе), а браузер читал поля по КОПИИ
    // формы: `r.body as { result?: string }` в четырёх компонентах кабинета и
    // `r.body as { status?: number }` в действии «это мой бизнес».
    //
    // Копия формы в браузере — это ровно тот класс, что линза называет «правка в одном месте
    // ничего не скажет остальным», только формой: вместо двух правил — две ФОРМЫ. И формы
    // разошлись УЖЕ: копия объявляла работника `WorkerStats` (`{id, name, avg, count}`), а
    // сервер шлёт `Worker` (`{id, name, active}`) — то есть обещала два поля, которых в
    // ответе нет, и скрывала третье, которое есть.
    [
      "CabinetAnswer",
      "lib/cabinet-answer.ts",
      "@/lib/cabinet-answer",
      [
        "components/CabinetStaff.tsx",
        "components/CabinetWorkers.tsx",
        "components/CabinetOwner.tsx",
      ],
      "app/(app)/api/cabinet/route.ts",
    ],
    // ⚠️ ФОРМЫ С ИСХОДОМ — узкие (промт КАРМАНА #1440). У трёх действий кабинета исходы из
    // РАЗНЫХ наборов, и общая форма разрешала положить в ответ приёмки исход требования — а
    // браузер рисовал «добавлено в карточку», то есть врал о действии персонала. Формы стали
    // три, и каждая живёт у владельца и проверяется отдельно.
    [
      "EditAnswer",
      "lib/cabinet-answer.ts",
      "@/lib/cabinet-answer",
      ["components/CabinetStaff.tsx"],
      "app/(app)/api/cabinet/route.ts",
    ],
    [
      "DemandAnswer",
      "lib/cabinet-answer.ts",
      "@/lib/cabinet-answer",
      ["components/CabinetComments.tsx"],
      "app/(app)/api/cabinet/route.ts",
    ],
    [
      "ClaimAnswer",
      "lib/market.ts",
      "@/lib/market",
      ["components/EntryActions.tsx"],
      "app/(app)/api/claim/route.ts",
    ],
    [
      "OrderAnswer",
      "lib/market.ts",
      "@/lib/market",
      ["components/EntryActions.tsx"],
      "app/(app)/api/order/route.ts",
    ],
    [
      "SignalAnswer",
      "lib/crowd-signals.ts",
      "@/lib/crowd-signals",
      ["components/CallPhones.tsx"],
      "app/(app)/api/signal/route.ts",
    ],
    [
      "SuggestAnswer",
      "lib/entry-edits.ts",
      "@/lib/entry-edits",
      ["components/SuggestForm.tsx"],
      "app/(app)/api/suggest/route.ts",
    ],
  ];

  /** Объявление типа — экспортируемое или локальное, `type` или `interface`. */
  const declOf = (name) =>
    new RegExp(`^(?:export\\s+)?(?:type|interface)\\s+${name}\\b`, "m");

  /**
   * Имена, которые в проекте означают ОДНУ вещь, — и потому объявлены ровно один раз.
   *
   * ⚠️ `OrgHit` — служебная, ранжированная подсказка: она живёт у владельца
   * (`lib/org-search.ts`) и в браузер не уходит. Но именно под этим именем в браузере
   * была ВТОРАЯ форма — без оценки, то есть другая вещь под тем же именем. Имя,
   * которое в проекте значит две разные формы, — это не опечатка, а заготовка для
   * разъезда: правка одной формы молча разъедется с другой. Поэтому «объявлено один
   * раз» проверяется и для служебного имени тоже.
   */
  const UNIQUE = [
    ["Hit", "lib/addresses.ts"],
    ["OrgSuggestion", "lib/org-search.ts"],
    ["OrgHit", "lib/org-search.ts"],
  ];
  for (const [name, owner] of UNIQUE) {
    const declared = [...codeByFile.entries()]
      .filter(([, code]) => declOf(name).test(code))
      .map(([f]) => f);
    if (declared.length === 0) {
      problems.push(`${owner}: контракт «${name}» не объявлен нигде — список гниёт`);
      continue;
    }
    if (declared.length > 1) {
      problems.push(`имя «${name}» объявлено в ${declared.length} местах: ${declared.join(", ")} — одно имя значит одну форму`);
    }
    if (!declared.includes(owner)) {
      problems.push(`имя «${name}» объявлено не у владельца (${owner}), а здесь: ${declared.join(", ")}`);
    }
  }

  /**
   * Импортирует ли файл ИМЕННО ТИП по контракту у владельца.
   *
   * ⚠️ Две формы: `import type { X } from "..."` и `import { y, type X } from "..."`.
   * Обе годны, и обе означают одно и то же — контракт взят у владельца.
   */
  const importsContract = (code, name, from) => {
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`import\\s+(?:type\\s+)?\\{[^}]*\\}\\s*from\\s*["']${escaped}["']`, "g");
    for (const m of code.matchAll(re)) {
      const stmt = m[0];
      const braces = stmt.match(/\{([^}]*)\}/)?.[1] ?? "";
      const parts = braces.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.includes(`type ${name}`)) return true;
      if (/^import\s+type\b/.test(stmt) && parts.includes(name)) return true;
    }
    return false;
  };

  for (const [name, owner, ownerPath, consumers, route] of CONTRACTS) {
    const ownerCode = codeByFile.get(owner);
    if (ownerCode === undefined) {
      problems.push(`${owner}: владелец контракта «${name}» исчез — список гниёт`);
      continue;
    }
    // 1. Владелец контракт объявляет.
    if (!declOf(name).test(ownerCode)) {
      problems.push(`${owner}: владелец контракта «${name}» его не объявляет`);
    }
    // 2. Копии — по ВСЕМ файлам.
    for (const [f, code] of codeByFile) {
      if (f === owner) continue;
      if (declOf(name).test(code)) {
        problems.push(`${f}: своя копия контракта «${name}» — владелец ${owner}`);
      }
    }
    // 3. Браузер берёт контракт у владельца.
    for (const f of consumers) {
      const code = codeByFile.get(f);
      if (code === undefined) {
        problems.push(`${f}: потребитель контракта «${name}» исчез — список гниёт`);
        continue;
      }
      if (!importsContract(code, name, ownerPath)) {
        problems.push(`${f}: контракт «${name}» не берётся у владельца (${ownerPath})`);
      }
    }
    // 4. Контракт не берут из компонента: форма ответа живёт у модуля, а не у виджета.
    for (const [f, code] of codeByFile) {
      if (f === owner) continue;
      const fromComponent = new RegExp(
        `import\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*["'][^"']*components/`,
      );
      if (fromComponent.test(code)) {
        problems.push(`${f}: контракт «${name}» берётся из компонента — владелец ${owner}`);
      }
    }
    // 5. Роут, который кладёт контракт в ответ, НАЗЫВАЕТ его: иначе ответ и форма могут
    //    разойтись, а TypeScript проверит ответ по форме потребителя, а не по форме владельца.
    const routeCode = codeByFile.get(route);
    if (routeCode === undefined) {
      problems.push(`${route}: роут контракта «${name}» исчез — список гниёт`);
      continue;
    }
    if (!importsContract(routeCode, name, ownerPath)) {
      problems.push(`${route}: контракт «${name}» не назван у владельца (${ownerPath}) — ответ и форма разойдутся`);
    }
    // 6. Служебное — служебным: оценка ранжирования не уходит ни в роут, ни в браузер.
    //    Она нужна сортировке внутри модуля, и в контракте ей не место.
    for (const f of [route, ...consumers]) {
      const code = codeByFile.get(f) ?? "";
      if (/\bscore\b/.test(code)) {
        problems.push(`${f}: служебная оценка ранжирования (score) — внутреннее дело модуля, в ответе ей не место`);
      }
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: контракт «сервер ↔ браузер» — один (${CONTRACTS.length} контракта, ` +
        `копий нет — искано по ВСЕМ файлам)`,
    );
  } else {
    fail(
      "правило: контракт «сервер ↔ браузер» — один — " + problems.join("; ") +
        " — форма ответа разойдётся с формой владельца молча, и по diff'у это не видно",
    );
  }
}

// ── 5.46 Ловушка для ботов: поле — одно ─────────────────────────────────────────────────
//
// ⚠️ Что здесь. Правило «ловушка для ботов» состоит из ДВУХ половин, и под присмотром была
// только одна:
//
//   • ПРОВЕРКА (сервер): «поле заполнено → отвечаем как будто всё хорошо» — `honeypotFilled`,
//     `lib/request-input.ts`. Её гейт §5.9 держал (три роута).
//   • ПОЛЕ (клиент): скрытое поле, которое человек не видит и не заполняет, а бот заполняет.
//     Оно было написано в трёх формах (`components/EntryActions.tsx`,
//     `components/EntryComments.tsx`, `components/SuggestForm.tsx`) — и ни одна копия ничем
//     не проверялась.
//
// Имя поля — ДОГОВОР между формой и роутом: форма рисует поле под этим именем, клиент
// кладёт значение в тело запроса под этим же именем, роут читает тело запроса по этому же
// имени. Собой они нигде не связаны — связаны только этим словом. И слово было написано в
// ШЕСТИ местах: разметка поля (три формы), чтение из `FormData` (две формы) и чтение из
// тела запроса (три роута).
//
// ⚠️ Чем это грозит. Ловушка сделана так, что отказ НЕВИДИМ: сервер отвечает «как будто всё
// хорошо» именно для того, чтобы бот не узнал, что его поймали. Поэтому расхождение имени
// не даёт ошибки — оно даёт ТИХУЮ потерю барьера: переименуют поле в одной форме, и бот
// пройдёт как человек, а человек ничего не увидит. Правило «ловец живёт у владельца»
// было написано — и обеспечено наполовину.
//
// Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44 и §5.45),
// и проверяет четыре вещи:
//
//   1. имя поля объявлено РОВНО ОДИН РАЗ — у владельца;
//   2. литерал имени не встречается больше нигде (по ВСЕМ файлам): ни в разметке поля,
//      ни в чтении из `FormData`, ни в чтении из тела запроса;
//   3. поле-ловушка РИСУЕТСЯ в одном месте: скрытое поле с тройкой атрибутов
//      (`aria-hidden` + `tabIndex` + `autoComplete`) есть только у владельца разметки;
//   4. каждая форма и каждый роут берут имя у владельца, а не пишут его рядом.
{
  const NAME_OWNER = "lib/request-input.ts";
  const FIELD_OWNER = "components/Honeypot.tsx";

  // 1. Имя объявлено один раз — у владельца. Проверяется и таблицей примитивов, но здесь
  //    важно другое: имя должно быть ОДНОЙ строкой во всём проекте.
  const declared = [...codeByFile.entries()].filter(([, code]) =>
    /^(?:export\s+)?const\s+HONEYPOT_FIELD\b/m.test(code),
  ).map(([f]) => f);

  // 2. Литерал имени — по ВСЕМ файлам. Иглы точечные: `type: "website"` из разметки
  //    schema.org (`app/(app)/nomera/page.tsx`) — это НЕ поле-ловушка, и ловить его нельзя.
  const NEEDLES = [
    [/name=["']website["']/, "своё поле-ловушка в разметке"],
    [/get\(["']website["']\)/, "своё чтение ловушки из FormData"],
    [/body\.website\b/, "своё чтение ловушки из тела запроса"],
    [/\bwebsite\s*[:,]/, "своё имя ловушки в теле запроса"],
  ];
  const copies = [];
  for (const [f, code] of codeByFile) {
    if (f === NAME_OWNER) continue;
    for (const [re, what] of NEEDLES) {
      if (re.test(code)) copies.push(`${f}: ${what}`);
    }
  }

  // 3. Поле-ловушка рисуется в одном месте. Тройка атрибутов (`aria-hidden`, `tabIndex`,
  //    `autoComplete`) — её отпечаток: по отдельности они встречаются и у других полей.
  const painters = [];
  for (const [f, code] of codeByFile) {
    if (
      /aria-hidden=["']true["']/.test(code) &&
      /tabIndex=\{-1\}/.test(code) &&
      /autoComplete=["']off["']/.test(code)
    ) {
      painters.push(f);
    }
  }

  // 4. Потребители берут имя у владельца.
  const CONSUMERS = [
    "components/Honeypot.tsx",
    "components/EntryActions.tsx",
    "components/EntryComments.tsx",
    "components/SuggestForm.tsx",
    "app/(app)/api/order/route.ts",
    "app/(app)/api/comment/route.ts",
    "app/(app)/api/suggest/route.ts",
  ];
  const notFromOwner = [];
  for (const f of CONSUMERS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      notFromOwner.push(`${f}: файла нет`);
      continue;
    }
    if (!/from "@\/lib\/request-input"/.test(code)) {
      notFromOwner.push(`${f}: имя ловушки не берётся у владельца`);
    }
  }

  const problems = [];
  if (declared.length !== 1 || declared[0] !== NAME_OWNER) {
    problems.push(
      `имя ловушки объявлено ${declared.length} (${declared.join(", ") || "ни разу"}), ` +
        `ожидалось один раз в ${NAME_OWNER}`,
    );
  }
  if (copies.length > 0) problems.push(...copies);
  if (painters.length !== 1 || painters[0] !== FIELD_OWNER) {
    problems.push(
      `поле-ловушка рисуется в ${painters.length} местах (${painters.join(", ") || "нигде"}), ` +
        `ожидалось одно — ${FIELD_OWNER}`,
    );
  }
  if (notFromOwner.length > 0) problems.push(...notFromOwner);

  if (problems.length === 0) {
    ok(
      "правило: ловушка для ботов — поле одно (имя у владельца, разметка в одном месте, " +
        "форма и роут берут у владельца — копий нет, искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: ловушка для ботов — поле одно — " + problems.join("; ") +
        " — расхождение имени не даёт ошибки, а тихо снимает барьер от ботов",
    );
  }
}

// ── 5.47 Тело запроса: одно правило ──────────────────────────────────────────────────────
//
// ⚠️ Что здесь. «Прочитать тело запроса» — правило одно на продукт, и владелец у него один:
// `readJsonBody` (`lib/request-input.ts`). Пока правило было написано в ОДИННАДЦАТИ роутах
// (девять — одинаково, просмотр поездки и переписка — каждый по-своему), оно не только
// разъезжалось, но и ПРОПУСКАЛО тело, которое объектом не является.
//
// ⚠️ Чем это грозило. `request.json()` разбирает тело БЕЗ ОШИБКИ, если тело — JSON-литерал
// `null`: `null` ведь тоже валидный JSON. И возвращает он `null`, а не объект. Приведение
// `as Record<string, unknown>` — ложь времени компиляции: в рантайме `body` — `null`, и
// следующая же строка роута (`body.entryId`) бросала `TypeError`. Исключение уходило наружу
// пятисоткой — в том числе на ПУБЛИЧНЫЕ эндпоинты, не требующие входа (карма, краудсигнал,
// звёзды, вызов, комментарий, предложение номера, поездка, кабинет, заявка).
//
// Канон проекта это уже запрещал — для другого случая, тем же модулем: «значение, которое
// база не примет, не должно доезжать до запроса» (шапка `lib/request-input.ts`).
//
// ⚠️ Почему проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44,
// §5.45 и §5.46): список адресов закрытый — значит копия в третьем месте прошла бы молча.
// Проверяет четыре вещи:
//
//   1. в `app/` нет ни одного прямого разбора тела (`.json()`) — тело читает только владелец;
//   2. в `lib/` прямой разбор тела запроса — тоже только у владельца;
//   3. каждый из одиннадцати читателей берёт правило у владельца и вызывает его;
//   4. каждый из них ПРОВЕРЯЕТ, что тело есть, прежде чем читать поля: без этой проверки
//      тело `null` снова окажется под `body.entryId` — то есть падение вернётся.
{
  const BODY_OWNER = "lib/request-input.ts";

  // Читатели тела запроса — все, кто вообще его читает. Список закрытый, но копия
  // ищется по ВСЕМ файлам (пункты 1 и 2), а этот список говорит лишь о том, что
  // владельца ЗАБЫТЬ НЕЛЬЗЯ: забытый потребитель — это тело, прочитанное мимо правила.
  const BODY_READERS = [
    "app/(app)/api/claim/route.ts",
    "app/(app)/api/cabinet/route.ts",
    "app/(app)/api/comment/route.ts",
    "app/(app)/api/karma/route.ts",
    "app/(app)/api/order/route.ts",
    "app/(app)/api/rate/route.ts",
    "app/(app)/api/signal/route.ts",
    "app/(app)/api/suggest/route.ts",
    "app/(app)/api/track/route.ts",
    "app/(app)/api/t/[lookup]/route.ts",
    "app/(app)/api/t/[lookup]/chat/route.ts",
  ];

  // 1. В `app/` тело запроса не разбирают сами — ни разу, ни в каком виде.
  //
  // ⚠️ Игла — `\.json\(\)`, а не `request\.json\(\)`: имя параметра роута может быть
  // любым (`req`, `r`), и закрытая игла пропустила бы копию. `NextResponse.json({…})` под
  // иглу не попадает: там скобки не пустые.
  const directReads = [];
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("app/")) continue;
    if (/\.json\(\)/.test(code)) directReads.push(`${f}: своё чтение тела запроса`);
  }

  // 2. В `lib/` — прямой разбор тела запроса только у владельца. (Ответы на ВНЕШНИЕ
  //    запросы — другое правило: `lib/oidc.ts` читает ответ единого входа, `lib/client-post.ts`
  //    — ответ своего API, и оба живут по своим правилам.)
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("lib/") || f === BODY_OWNER) continue;
    if (/\b(?:request|req)\.json\(\)/.test(code)) {
      directReads.push(`${f}: свой разбор тела запроса`);
    }
  }

  // 3 и 4. Потребители: берут правило у владельца и ПРОВЕРЯЮТ, что тело есть.
  const notFromOwner = [];
  const notChecked = [];
  for (const f of BODY_READERS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      notFromOwner.push(`${f}: файла нет`);
      continue;
    }
    if (!/from "@\/lib\/request-input"/.test(code)) {
      notFromOwner.push(`${f}: правило не берётся у владельца`);
    } else if (!/\breadJsonBody\s*\(/.test(code)) {
      notFromOwner.push(`${f}: владелец не вызван`);
    }
    // Проверка «тело есть» — до чтения полей. Знаки: `if (!body)` (тела нет — отказ) и
    // `if (body)` (тело есть — читаем). Оба допустимы: ответы у них разные по смыслу
    // (просмотр поездки тела не требует, переписка — требует).
    if (!/\bif\s*\(\s*!?\s*body\s*\)/.test(code)) {
      notChecked.push(`${f}: тело не проверено на «есть ли оно»`);
    }
  }

  const problems = [...directReads, ...notFromOwner, ...notChecked];
  if (problems.length === 0) {
    ok(
      "правило: тело запроса — одно (владелец читает, роуты берут у него и проверяют, " +
        "что тело есть — копий нет, искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: тело запроса — одно — " + problems.join("; ") +
        " — тело, которое не объект, снова окажется под чтением поля, и публичный эндпоинт " +
        "ответит пятисоткой вместо отказа",
    );
  }
}

// ── 5.48 Тело ответа: одно чтение ──────────────────────────────────────────────────────
//
// ⚠️ Что здесь. «Прочитать тело ОТВЕТА» — правило одно на продукт, и владелец у него один:
// `readAnswerBody` (`lib/answer.ts`). Пока правила не было, тело ответа читали ДЕСЯТЬ раз в
// ВОСЬМИ компонентах, и каждое место писало своё:
//
//   const j = (await r.json()) as { error?: string };
//
// Это зеркало §5.47 (тело ЗАПРОСА): там одиннадцать роутов читали тело запроса, здесь —
// десять мест читают тело ответа. И разъезд был ТЕМ ЖЕ, с той же общей причиной:
//
// ⚠️ Чем это грозило.
//
//   • ТЕЛО-`null`. `response.json()` разбирает тело БЕЗ ОШИБКИ, если тело — JSON-литерал
//     `null` (`null` ведь тоже валидный JSON), и возвращает `null`, а не объект. Приведение
//     `as {…}` — ложь времени компиляции: в рантайме тело — `null`, и следующая строка
//     (`j.error`) бросала `TypeError`. Исключение ловил ВНЕШНИЙ `catch` — тот, что честно
//     различает «связь оборвалась». То есть сервер ОТВЕТИЛ, а человек читал «нет связи».
//   • ТЕЛО-НЕ-JSON. Ответ промежуточного узла (HTML-страница ошибки) не разбирается вовсе,
//     и `r.json()` бросает — в том числе в ветке отказа, где причина отказа («Слишком часто
//     — попробуйте позже») терялась, а человек получал «нет связи».
//   • ФОРМА ОТВЕТА — вторым текстом. Писалась и в роуте (как сервер кладёт), и в компоненте
//     (как браузер читает); см. §5.45, где теперь перечислены и формы ответов.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44, §5.45,
// §5.46 и §5.47). Список потребителей закрытый, но он говорит лишь о том, что владельца
// ЗАБЫТЬ НЕЛЬЗЯ: забытый потребитель — это тело, прочитанное мимо правила.
//
// Проверяет три вещи:
//
//   1. в `components/` и `app/` нет ни одного прямого разбора тела (`.json()`);
//   2. в `lib/` прямой разбор тела ОТВЕТА — только у владельца (тело ЗАПРОСА — другое
//      правило и другой владелец: `lib/request-input.ts`);
//   3. каждый потребитель берёт правило у владельца и вызывает его.
{
  const ANSWER_OWNER = "lib/answer.ts";
  const REQUEST_OWNER = "lib/request-input.ts";

  const ANSWER_READERS = [
    "components/AddressSearch.tsx",
    "components/EntryComments.tsx",
    "components/KarmaVote.tsx",
    "components/OrgPicker.tsx",
    "components/RateWidget.tsx",
    "components/SuggestForm.tsx",
    "components/TripRecorder.tsx",
    "components/TripView.tsx",
    "lib/client-post.ts",
    "lib/oidc.ts",
  ];

  // 1 и 2. Прямой разбор тела — только у владельцев.
  //
  // ⚠️ Игла — `\.json\(\)`, а не `res\.json\(\)`: имя переменной может быть любым (`r`,
  // `res`, `response`), и закрытая игла пропустила бы копию. `NextResponse.json({…})` под
  // иглу не попадает: там скобки не пустые.
  const directReads = [];
  for (const [f, code] of codeByFile) {
    if (f === ANSWER_OWNER || f === REQUEST_OWNER) continue;
    if (!f.startsWith("lib/") && !f.startsWith("components/") && !f.startsWith("app/")) continue;
    if (/\.json\(\)/.test(code)) directReads.push(`${f}: свой разбор тела ответа`);
  }

  // 3. Потребители берут правило у владельца и вызывают его.
  const notFromOwner = [];
  for (const f of ANSWER_READERS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      notFromOwner.push(`${f}: файла нет`);
      continue;
    }
    if (!/from\s+["'](?:@\/lib\/answer|\.\/answer\.ts)["']/.test(code)) {
      notFromOwner.push(`${f}: правило не берётся у владельца`);
    } else if (!/\breadAnswerBody\s*(?:<[^>]*>)?\s*\(/.test(code)) {
      // ⚠️ Игла с обобщением: `readAnswerBody<SearchAnswer>(r)` — форма с именем контракта
      // впереди скобок. Игла без него пропустила бы потребителя, который взял правило у
      // владельца, но НИ РАЗУ его не вызвал.
      notFromOwner.push(`${f}: владелец не вызван`);
    }
  }

  const problems = [...directReads, ...notFromOwner];
  if (problems.length === 0) {
    ok(
      "правило: тело ответа — одно (владелец читает, потребители берут у него — копий нет, " +
        "искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: тело ответа — одно — " + problems.join("; ") +
        " — сервер ответит, а человек прочитает «нет связи», и причина отказа потеряется",
    );
  }
}

// ── 5.49 Ответ поездки: форма — одна, и читает её браузер по правилу владельца ──────────
//
// ⚠️ Что здесь. §5.45 следит за тем, чтобы ФОРМА ответа была объявлена один раз и бралась
// у владельца. Но сама по себе форма ничего не говорит о том, СОБИРАЕТСЯ ли ответ по ней:
// `NextResponse.json({…})` принимает `any`, и тело, собранное мимо формы, TypeScript не
// поймает. Ровно это и было в `/api/track`: десять действий, десять тел ответа — и ни одно
// не было объявлено нигде, а браузер читал поля по именам и приводил их к форме своими
// руками (`r.shares as ShareInfo[]`), то есть форма читалась ПО КОПИИ.
//
// ⚠️ И второе, что форма сама по себе не ловит: поле, прочитанное мимо правила. Форма
// объявлена — а потребитель всё равно достаёт поле руками. Это проверяется здесь.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44, §5.45,
// §5.46, §5.47 и §5.48): список потребителей закрытый, но список ручных приведений —
// открытый, и копия в любом другом месте прошла бы молча.
//
// Проверяет четыре вещи:
//
//   1. владелец формы на месте (`lib/track-answer.ts`) и объявляет её;
//   2. роут `/api/track` кладёт тело в JSON ОДИН раз — через типизированного помощника;
//      второе место, где тело собирается мимо формы, — красный;
//   3. браузер читает поля ПРАВИЛАМИ владельца (`readTripHandle`/`readShare`/`readShares`/
//      `readMessages`), а не приводит их к форме своими руками;
//   4. правила чтения объявлены ровно один раз — у владельца.
{
  const OWNER = "lib/track-answer.ts";
  const ROUTE = "app/(app)/api/track/route.ts";
  const BROWSER = ["components/TripRecorder.tsx", "components/ShareTripPanel.tsx"];
  const RULES = ["readTripHandle", "readShare", "readShares", "readMessages"];
  const problems = [];

  // 1. Владелец формы на месте и объявляет её.
  const ownerCode = codeByFile.get(OWNER);
  if (ownerCode === undefined) {
    problems.push(`${OWNER}: владелец формы ответа поездки исчез — список гниёт`);
  } else if (!/^(?:export\s+)?type\s+TrackAnswer\b/m.test(ownerCode)) {
    problems.push(`${OWNER}: владелец не объявляет форму ответа поездки`);
  }

  // 4. Правила чтения — по одному разу, и у владельца.
  for (const rule of RULES) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) =>
        new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${rule}\\b`, "m").test(code),
      )
      .map(([f]) => f);
    if (defined.length === 0) {
      problems.push(`правило «${rule}» не объявлено нигде — список гниёт`);
    } else if (defined.length > 1 || defined[0] !== OWNER) {
      problems.push(
        `правило «${rule}» объявлено в ${defined.join(", ")} — оно должно быть ровно одно и у владельца`,
      );
    }
  }

  // 2. Роут кладёт тело в JSON один раз — через форму.
  const routeCode = codeByFile.get(ROUTE);
  if (routeCode === undefined) {
    problems.push(`${ROUTE}: роут ответа поездки исчез — список гниёт`);
  } else {
    const jsonCalls = (routeCode.match(/NextResponse\.json\(/g) ?? []).length;
    if (jsonCalls !== 1) {
      problems.push(
        `${ROUTE}: тело ответа кладётся в JSON ${jsonCalls} раз — форма ответа одна, значит и место одно`,
      );
    }
    if (!/from\s+["']@\/lib\/track-answer["']/.test(routeCode)) {
      problems.push(`${ROUTE}: форма ответа не берётся у владельца (@/lib/track-answer)`);
    }
  }

  // 3. Браузер читает поля правилами владельца.
  for (const f of BROWSER) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: потребитель ответа поездки исчез — список гниёт`);
      continue;
    }
    if (!/from\s+["']@\/lib\/track-answer["']/.test(code)) {
      problems.push(`${f}: правила чтения ответа не берутся у владельца (@/lib/track-answer)`);
      continue;
    }
    const called = RULES.filter((rule) => new RegExp(`\\b${rule}\\s*\\(`).test(code));
    if (called.length === 0) {
      problems.push(`${f}: правило чтения ответа не вызвано — поля читаются мимо владельца`);
    }
  }

  // 3б. Ручных приведений полей ответа к форме — нет (по ВСЕМ файлам).
  //
  // ⚠️ Игла — по ИМЕНИ формы, а не по месту: приведение `r.shares as ShareInfo[]` — это
  // ровно та копия формы, ради которой §5.45 и существует. А объяснения в комментариях
  // снимаются: `codeOnly` убирает строки-комментарии, а JSX-комментарии — отдельно.
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("components/") && !f.startsWith("app/")) continue;
    const bare = code.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    const casts = bare.match(/\bas\s+(?:ShareInfo|ChatMessage|TrackAnswer)\b/g);
    if (casts) {
      problems.push(`${f}: ручное приведение полей ответа (${casts.join(", ")}) — форма читается по копии`);
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: ответ поездки — по форме владельца (форма одна, ответ собирается по ней, " +
        "браузер читает правилами владельца, ручных приведений нет)",
    );
  } else {
    fail(
      "правило: ответ поездки — по форме владельца — " + problems.join("; ") +
        " — ответ и форма разойдутся молча, и TypeScript проверит ответ по копии",
    );
  }
}

// ── 5.50 Причина отказа переписки — одна на оба пути, и доходит до человека ───────────────
//
// ⚠️ Что здесь. Переписка ДВУСТОРОННЯЯ: пассажир пишет с экрана записи (`/api/track`,
// действие `chat`), контакт — со страницы ссылки (`/api/t/<lookup>/chat`). Правило «почему
// сообщение не отправилось» ОДНО, а писали его дважды и в двух видах: у пассажира — словами
// прямо в роуте («Переписка закрыта.», «Слишком много сообщений.»), у контакта — МАШИННЫМИ
// кодами (`{ error: "closed" }`, `{ error: "too_many" }`, `{ error: "revoked" }`).
//
// ⚠️ Чем это грозит. Код — это не ответ человеку. У контакта браузер смотрел только на
// `res.ok` и показывал «не отправилось — попробуйте ещё раз» — на ЛЮБОЙ отказ, — а сервер
// отвечал конкретно: ссылку отозвали, переписку закрыли, потолок исчерпан. Человек повторял
// отправку, которая не могла удаться НИКОГДА. У пассажира было наоборот: сервер называл
// причину словами, а компонент её ВЫБРАСЫВАЛ (`catch { return false; }`) и говорил то же
// самое. То есть сервер причину назвал, а человек её не увидел.
//
// ⚠️ Тот же класс, что линза уже называла для десяти других мест («причина отказа из тела —
// тоже одним правилом», `errorText`, `lib/answer.ts`), — и он был открыт в двух последних
// местах.
//
// Проверяются четыре вещи:
//
//   1. причина отказа объявлена РОВНО ОДИН РАЗ — у владельца (`lib/chat-answer.ts`), и её
//      слова не встречаются больше нигде (по ВСЕМ файлам): копия слов — это правка одной
//      копии, которая ничего не скажет другой;
//   2. оба роута берут причину у владельца, а не пишут рядом;
//   3. в браузере нет СВОИХ слов об отказе переписки: свои слова — тоже у владельца;
//   4. каждый запрос из браузера ЧИТАЕТ тело ответа: иначе причина отказа теряется, даже
//      если сервер её назвал.
//
// ⚠️ Четвёртая проверка — общая, а не про переписку: она ловит любое место, где ответ
// пришёл, а человек его не прочитал. Пока она искала только прямые `.json()`, место, где тело
// НЕ читали вовсе, проходило молча.
{
  const OWNER = "lib/chat-answer.ts";
  const ROUTES = [
    "app/(app)/api/track/route.ts",
    "app/(app)/api/t/[lookup]/chat/route.ts",
  ];
  const CLIENTS = [
    "components/TripChat.tsx",
    "components/ShareTripPanel.tsx",
    "components/TripView.tsx",
  ];
  const problems = [];

  // 1. Причина — у владельца, и копий нет.
  const ownerCode = codeByFile.get(OWNER);
  if (ownerCode === undefined) {
    problems.push(`${OWNER}: владелец причины отказа переписки исчез — список гниёт`);
  } else {
    if (!/^(?:export\s+)?function\s+chatRefusal\b/m.test(ownerCode)) {
      problems.push(`${OWNER}: владелец правила не найден (chatRefusal)`);
    }
    // Слова причины — в одном месте. Ищутся по ВСЕМ файлам: список закрытый означал бы, что
    // копия в третьем месте прошла бы молча.
    //
    // ⚠️ Слова — ТОЛЬКО те, что принадлежат переписке. «Поездка не найдена.» и «Доступ к
    // этой поездке отозван.» говорят и другие эндпоинты (просмотр поездки, действия
    // `/api/track`), и это общий словарь продукта, а не правило переписки. Проверка на
    // них ловила бы чужую правку и в итоге была бы отключена.
    const WORDS = [
      "Переписка закрыта.",
      "Слишком много сообщений.",
      "Текст от 1 до ",
    ];
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      // ⚠️ Гейты — не продукт. Ожидаемое значение в проверке это ПРЕДЪЯВЛЕНИЕ («человек
      // должен прочитать вот это»), а не вторая реализация правила: именно поэтому слова
      // зафиксированы в проверке текстом, а не взяты у владельца (иначе проверка была бы
      // тавтологией и не ловила бы смену формулировки). Копия в `scripts/` — не беда.
      if (f.startsWith("scripts/")) continue;
      for (const w of WORDS) {
        if (code.includes(w)) problems.push(`${f}: своя копия слов отказа переписки («${w}»)`);
      }
    }
  }

  // 2. Оба роута берут причину у владельца.
  for (const f of ROUTES) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: потребитель причины отказа исчез — список гниёт`);
    } else if (!/import\s+\{[^}]*chatRefusal[^}]*\}\s*from\s*["']@\/lib\/chat-answer["']/.test(code)) {
      problems.push(`${f}: причина отказа переписки не берётся у владельца (@/lib/chat-answer)`);
    }
  }

  // 3. У браузера нет своих слов об отказе.
  for (const f of CLIENTS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: потребитель причины отказа исчез — список гниёт`);
      continue;
    }
    if (/не отправилось/.test(code)) {
      problems.push(`${f}: свои слова об отказе переписки — причина названа сервером, а не компонентом`);
    }
  }

  // 4. Каждый запрос из браузера читает тело ответа.
  //
  // ⚠️ Считаются ЗАПРОСЫ и ПРОЧТЕНИЯ в одном файле: запросов не должно быть больше, чем
  // прочтений тела. `postJson` читает тело сам (владелец — `lib/client-post.ts`),
  // `readAnswerBody` — тоже (владелец — `lib/answer.ts`), то есть оба считаются прочтением.
  //
  // ⚠️ Прочтение — это ВЫЗОВ, а не упоминание: `readAnswerBody<SearchAnswer>(r)` — вызов с
  // типовым аргументом, и голое имя (например, в строке импорта) прочтением не считается.
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("components/")) continue;
    const requests = (code.match(/await fetch\(/g) ?? []).length;
    const reads =
      (code.match(/readAnswerBody\s*(?:<[^>]*>)?\s*\(/g) ?? []).length +
      (code.match(/postJson\s*\(/g) ?? []).length;
    if (requests > reads) {
      problems.push(
        `${f}: запросов ${requests}, а прочтений тела ответа ${reads} — тело не прочитано, ` +
          "и причина отказа теряется",
      );
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: причина отказа переписки — одна на оба пути (слова у владельца, оба роута и " +
        "браузер берут её у него, каждый запрос из браузера читает тело ответа)",
    );
  } else {
    fail(
      "правило: причина отказа переписки — одна на оба пути — " + problems.join("; ") +
        " — человек читает «не отправилось» вместо причины, и повтор там, где он бессмыслен",
    );
  }
}

// ── 5.51 Тело отказа — одна форма и один владелец ─────────────────────────────────────────
//
// ⚠️ Что здесь. «Тело отказа» — тело, которым сервер отвечает отказом, — это ДОГОВОР
// сервера и браузера, и он один на продукт: поле `error`, причина строкой. Читало его одно
// правило (`errorText`, `lib/answer.ts`), а вот ПИСАЛО его тело одиннадцать роутов, каждый
// по-своему, — и формы у него не было НИГДЕ.
//
// Что было. Шесть роутов (заявка «это мой бизнес», кабинет, карма, вызов с адресом, звёзды,
// краудсигналы) держали СЛОВНО одинаковую копию:
//
//   const bad = (m: string, status = 400) => NextResponse.json({ error: m }, { status });
//
// Остальные писали то же тело руками — в предложении номера, в просмотре поездки, в
// переписке. И три компонента кабинета тащили СВОЮ копию формы отказа в браузер:
// `r.body as { result?: string; error?: string }` — приведение, которое было ложью (поле
// могло прийти не строкой) и которое никто не читал: отказ читался из `r.error`, а не отсюда.
//
// ⚠️ Чем это грозит. `NextResponse.json()` принимает `any` — то есть TypeScript тела отказа
// НЕ проверял вовсе (тот же вывод, что и в §5.49: «форма ответа одна, значит и место одно»,
// а `json()` этой проверки не даёт). Значит:
//
//   • поле можно назвать не тем (`errors`, `message`, `reason`) — и человек прочитает
//     «не получилось — попробуйте ещё раз» вместо причины;
//   • поле можно положить не строкой (`{ code: "too_many" }`) — а `errorText` вернёт `null`,
//     и причина отказа потеряется.
//
// И то и другое — тихо: сервер ОТВЕТИЛ, а человек прочитал «ничего не понятно». Ровно тот
// класс, что линза уже называла для тела запроса (§5.47) и тела ответа (§5.48).
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44, §5.45,
// §5.46, §5.47, §5.48, §5.49 и §5.50): список адресов закрытый — значит копия в другом
// месте прошла бы молча.
//
// Проверяет шесть вещей:
//
//   1. форма отказа объявлена РОВНО ОДИН РАЗ — у владельца (`lib/answer.ts`);
//   2. тело отказа собирается одним сборщиком (`refusalBody`) — у него же;
//   3. HTTP-ответ об отказе собирается одним сборщиком (`refusal`) — у него же
//      (`lib/refusal.ts`);
//   4. нигде (кроме владельца формы) нет тела отказа, написанного руками: объектного
//      литерала с полем `error` там быть не должно вовсе;
//   5. каждый роут, который отказывает, берёт сборщик у владельца;
//   6. формы эндпоинтов (`TrackAnswer`, `ChatAnswer`) поле отказа объявляют НЕ у себя, а
//      берут у владельца — иначе правило «поле `error` одно» снова разъедется.
{
  const FORM_OWNER = "lib/answer.ts";
  const HTTP_OWNER = "lib/refusal.ts";

  // 1. Форма отказа объявлена один раз — у владельца.
  const formDecl = new RegExp("^(?:export\\s+)?(?:type|interface)\\s+RefusalAnswer\\b", "m");
  const formDeclared = [...codeByFile.entries()]
    .filter(([, code]) => formDecl.test(code))
    .map(([f]) => f);
  const problems = [];
  if (formDeclared.length === 0) {
    problems.push(`${FORM_OWNER}: форма отказа не объявлена нигде — список гниёт`);
  } else if (formDeclared.length > 1 || formDeclared[0] !== FORM_OWNER) {
    problems.push(
      `форма отказа объявлена в ${formDeclared.join(", ")} — она должна быть ровно одна и у владельца (${FORM_OWNER})`,
    );
  }

  // 2 и 3. Сборщики — по одному, у владельцев.
  for (const [name, owner] of [["refusalBody", FORM_OWNER], ["refusal", HTTP_OWNER]]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(name).test(code))
      .map(([f]) => f);
    if (defined.length === 0) {
      problems.push(`${owner}: сборщик «${name}» не объявлен нигде — список гниёт`);
    } else if (defined.length > 1 || defined[0] !== owner) {
      problems.push(
        `сборщик «${name}» объявлен в ${defined.join(", ")} — он должен быть ровно один и у владельца (${owner})`,
      );
    }
  }

  // 4. Тело отказа руками не пишется — нигде, кроме владельца формы.
  //
  // ⚠️ Игла — по ОБЪЕКТНОМУ ЛИТЕРАЛУ с полем `error` (`{ error:`), а не по слову `error`:
  // `error` встречается и в других местах (ошибка элемента очереди, исход запроса из
  // браузера), и это ДРУГИЕ правила. А вот объектный литерал с полем `error` — это всегда
  // тело отказа.
  //
  // ⚠️ Владелец исключён: у него `refusalBody` возвращает `{ error: reason }` — это и есть
  // форма, а не копия.
  //
  // ⚠️ `scripts/` исключён — по тому же доводу, что и в §5.50: гейт хранит ожидаемые
  // значения ПРЕДЪЯВЛЕНИЕМ («сервер должен положить в тело вот это»), а не второй
  // реализацией правила. `check-client.mjs` подставляет такой ответ сервера в стенд — и
  // без этого гейт ругался бы на собственную проверку.
  const handWritten = [];
  for (const [f, code] of codeByFile) {
    if (f === FORM_OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    if (/\{\s*error\s*:/.test(code)) handWritten.push(f);
  }
  if (handWritten.length > 0) {
    problems.push(
      `${handWritten.join(", ")}: тело отказа написано руками — форма одна (${FORM_OWNER})`,
    );
  }

  // 5. Каждый отказывающий роут берёт сборщик у владельца.
  //
  // ⚠️ Список роутов закрытый, но он говорит лишь о том, что владельца ЗАБЫТЬ НЕЛЬЗЯ:
  // забытый потребитель — это тело отказа, собранное мимо правила. Сама копия ищется по
  // ВСЕМ файлам (проверка 4).
  const REFUSING_ROUTES = [
    "app/(app)/api/cabinet/route.ts",
    "app/(app)/api/claim/route.ts",
    "app/(app)/api/comment/route.ts",
    "app/(app)/api/karma/route.ts",
    "app/(app)/api/order/route.ts",
    "app/(app)/api/rate/route.ts",
    "app/(app)/api/signal/route.ts",
    "app/(app)/api/suggest/route.ts",
    "app/(app)/api/t/[lookup]/route.ts",
    "app/(app)/api/t/[lookup]/chat/route.ts",
    "app/(app)/api/track/route.ts",
  ];
  for (const f of REFUSING_ROUTES) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: отказывающий роут исчез — список гниёт`);
      continue;
    }
    if (!/from\s+["']@\/lib\/refusal["']/.test(code)) {
      problems.push(`${f}: сборщик отказа не берётся у владельца (@/lib/refusal)`);
    } else if (!/\b(?:refusal|refusalOf)\s*\(/.test(code)) {
      // ⚠️ `refusalOf` — сборщик ответа по ПРИЧИНЕ отказа (§5.65): код ответа приходит из
      // причины целиком, а не отдельным аргументом. Роут, который отказывает по причине,
      // зовёт его; роут, который отказывает словами без кода, — `refusal`.
      problems.push(`${f}: сборщик отказа не вызван`);
    }
  }

  // 5б. Прокси отвечает ДО приложения и несёт в теле ещё и машинный код правила
  //     происхождения, — поэтому он берёт форму у владельца (а не сборщик HTTP-ответа).
  {
    const code = codeByFile.get("proxy.ts");
    if (code === undefined) {
      problems.push("proxy.ts: файл исчез — список гниёт");
    } else if (!/from\s+["'][^"']*lib\/answer["']/.test(code)) {
      problems.push("proxy.ts: форма отказа не берётся у владельца (lib/answer.ts)");
    } else if (!/\brefusals?Body\s*\(/.test(code)) {
      problems.push("proxy.ts: тело отказа не собрано по форме владельца");
    }
  }

  // 6. Формы эндпоинтов поле отказа объявляют НЕ у себя.
  //
  // ⚠️ Формы ответа — договор каждого эндпоинта, и §5.45 следит, чтобы такая форма была
  // одна. Но поле `error` — общее у ВСЕХ ответов, и объявлять его в формах эндпоинтов —
  // значит завести вторую копию правила «поле `error` одно на продукт». Форма эндпоинта
  // берёт его у владельца (`Partial<RefusalAnswer>`).
  for (const f of ["lib/track-answer.ts", "lib/chat-answer.ts"]) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: форма ответа исчезла — список гниёт`);
      continue;
    }
    if (!/\bRefusalAnswer\b/.test(code)) {
      problems.push(`${f}: поле отказа не взято у владельца (RefusalAnswer, lib/answer.ts)`);
    }
    if (/\berror\??\s*:/.test(code)) {
      problems.push(`${f}: поле отказа объявлено здесь — оно одно на продукт (lib/answer.ts)`);
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: тело отказа — одна форма и один владелец (форма у владельца, сборщики по " +
        "одному, руками не пишется — искано по ВСЕМ файлам, роуты берут у владельца)",
    );
  } else {
    fail(
      "правило: тело отказа — одна форма и один владелец — " + problems.join("; ") +
        " — сервер ответит, а человек прочитает «не получилось» вместо причины",
    );
  }
}

// ── 5.52 Тело успеха — одна форма и один владелец ───────────────────────────────────────
//
// ⚠️ Что здесь. §5.45 следит за тем, чтобы ФОРМА ответа была объявлена один раз и бралась
// у владельца. §5.51 — за тем, чтобы ТЕЛО ОТКАЗА собиралось одним сборщиком и руками не
// писалось. А тело УСПЕХА осталось без присмотра: девять «простых» роутов отвечали
// `{ok: true}`, `{ok: true, result}`, `{ok: true, worker}`, `{ok: true, status}`,
// `{ok: true, id}` — по памяти, руками.
//
// Чем это грозит. `NextResponse.json()` принимает `any` — то есть TypeScript тела успеха
// НЕ проверял вовсе (тот же вывод, что и в §5.49: «форма ответа одна, значит и место одно»,
// а `json()` этой проверки не даёт). Значит: поле можно назвать не тем, забыть или положить
// не того типа — и сборка зелёная. А браузер при этом читал поля по СВОЕЙ копии формы
// (`r.body as { result?: string }`), то есть TypeScript проверял ответ по копии, а не по той
// форме, которую сервер шлёт на самом деле. И разрыв такого контракта не виден: у кабинета
// он превращается в «добавлено в карточку» или «принято» — то есть в ложь о действии
// персонала.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44, §5.45,
// §5.46, §5.47, §5.48, §5.49, §5.50 и §5.51): список адресов закрытый — значит копия в
// другом месте прошла бы молча.
//
// Проверяет пять вещей:
//
//   1. тело успеха руками не пишется НИГДЕ в `app/`: объектного литерала, поданного прямо в
//      `NextResponse.json(`, быть не должно — тело всегда идёт через типизированную
//      переменную;
//   2. роут, у которого есть форма успеха, кладёт тело в JSON РОВНО ОДИН раз — через
//      типизированного помощника; второе место, где тело собирается мимо формы, — красный;
//   3. браузер не приводит тело ответа к САМОПИСНОЙ форме: `r.body as { … }` — по ВСЕМ
//      файлам `components/` и `app/`; форма берётся у владельца;
//   4. каждый роут с формой успеха НАЗЫВАЕТ её (иначе ответ и форма разойдутся, а
//      TypeScript проверит ответ по форме потребителя);
//   5. форма успеха объявлена ровно один раз — у владельца.
{
  const problems = [];

  // [имя формы, файл-владелец, путь импорта владельца, роут]
  const SUCCESS = [
    ["CabinetAnswer", "lib/cabinet-answer.ts", "@/lib/cabinet-answer", "app/(app)/api/cabinet/route.ts"],
    // ⚠️ Формы с исходом — узкие (промт КАРМАНА #1440): место, где тело кладётся в JSON,
    // одно, а форм три — и каждая проверяется отдельно.
    ["EditAnswer", "lib/cabinet-answer.ts", "@/lib/cabinet-answer", "app/(app)/api/cabinet/route.ts"],
    ["DemandAnswer", "lib/cabinet-answer.ts", "@/lib/cabinet-answer", "app/(app)/api/cabinet/route.ts"],
    ["ClaimAnswer", "lib/market.ts", "@/lib/market", "app/(app)/api/claim/route.ts"],
    ["OrderAnswer", "lib/market.ts", "@/lib/market", "app/(app)/api/order/route.ts"],
    ["SignalAnswer", "lib/crowd-signals.ts", "@/lib/crowd-signals", "app/(app)/api/signal/route.ts"],
    ["SuggestAnswer", "lib/entry-edits.ts", "@/lib/entry-edits", "app/(app)/api/suggest/route.ts"],
  ];

  // 1. Тело успеха руками не пишется — нигде в app/.
  //
  // ⚠️ Игла — по ОБЪЕКТНОМУ ЛИТЕРАЛУ, поданному прямо в `NextResponse.json(`: тело,
  //  собранное по форме, идёт переменной (`NextResponse.json(answer)`), и литерала там нет.
  //  То же, что в §5.51 для тела отказа.
  //
  // ⚠️ `proxy.ts` вне `app/` и не проверяется: он отвечает ДО приложения и несёт в теле
  //  машинный код правила происхождения, — тело отказа там собирает владелец
  //  (`refusalBody`, `lib/answer.ts`), и §5.51 следит за этим отдельно.
  const handWritten = [];
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("app/")) continue;
    if (/NextResponse\.json\(\s*\{/.test(code)) handWritten.push(f);
  }
  if (handWritten.length > 0) {
    problems.push(
      `${handWritten.join(", ")}: тело успеха написано руками — форма одна, значит и место одно`,
    );
  }

  // 2, 4 и 5. Роут называет форму, кладёт тело в JSON один раз, форма объявлена один раз.
  for (const [name, owner, ownerPath, route] of SUCCESS) {
    const ownerCode = codeByFile.get(owner);
    if (ownerCode === undefined) {
      problems.push(`${owner}: владелец формы успеха «${name}» исчез — список гниёт`);
      continue;
    }
    const decl = new RegExp(`^(?:export\\s+)?(?:type|interface)\\s+${name}\\b`, "m");
    const declared = [...codeByFile.entries()]
      .filter(([, code]) => decl.test(code))
      .map(([f]) => f);
    if (declared.length === 0) {
      problems.push(`${owner}: форма успеха «${name}» не объявлена нигде — список гниёт`);
    } else if (declared.length > 1 || declared[0] !== owner) {
      problems.push(
        `форма успеха «${name}» объявлена в ${declared.join(", ")} — она должна быть ровно одна и у владельца (${owner})`,
      );
    }

    const routeCode = codeByFile.get(route);
    if (routeCode === undefined) {
      problems.push(`${route}: роут формы успеха «${name}» исчез — список гниёт`);
      continue;
    }
    const jsonCalls = (routeCode.match(/NextResponse\.json\(/g) ?? []).length;
    if (jsonCalls !== 1) {
      problems.push(
        `${route}: тело успеха кладётся в JSON ${jsonCalls} раз — форма ответа одна, значит и место одно`,
      );
    }
    const escaped = ownerPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const importRe = new RegExp(
      `import\\s+(?:type\\s+)?\\{[^}]*\\}\\s*from\\s*["']${escaped}["']`,
    );
    if (!importRe.test(routeCode)) {
      problems.push(`${route}: форма успеха «${name}» не названа у владельца (${ownerPath})`);
    }
  }

  // 3. Ручных приведений тела ответа к самописной форме — нет (по ВСЕМ файлам).
  //
  // ⚠️ Игла — по САМОМУ ПРИВЕДЕНИЮ: `r.body as { result?: string }` — это ровно та копия
  //  формы, ради которой §5.45 и §5.52 и существуют. Форма, объявленная у владельца,
  //  приезжает к потребителю ТИПОМ (`postJson<CabinetAnswer>`), а не приведением.
  //
  // ⚠️ Комментарии снимаются: объяснения в комментариях — не правило, и §5.49 уже снимает
  //  их своим приёмом.
  for (const [f, code] of codeByFile) {
    if (!f.startsWith("components/") && !f.startsWith("app/")) continue;
    const bare = code.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    const casts = bare.match(/\.body\s+as\s*\{/g);
    if (casts) {
      problems.push(
        `${f}: тело ответа приведено к самописной форме (${casts.length}) — форму берут у владельца`,
      );
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: тело успеха — одна форма и один владелец (форма у владельца, роут её " +
        "называет, тело руками не пишется — искано по ВСЕМ файлам, ручных приведений нет)",
    );
  } else {
    fail(
      "правило: тело успеха — одна форма и один владелец — " + problems.join("; ") +
        " — TypeScript проверит ответ по копии, а человек прочитает последствие молча",
    );
  }
}

// ── 5.53 Экземпляр Payload и «кто пришёл» — один владелец ───────────────────────────────
//
// ⚠️ Что здесь. Подъём экземпляра Payload — это три строки (`await import("payload")`,
// `await import("@payload-config")`, `getPayload({ config })`), и они стояли в СЕМНАДЦАТИ
// местах ТРЁНАДЦАТИ файлов: восемь в `lib/` (`session.ts` — ДВАЖДЫ в одном файле,
// `track-gate.ts`, `market.ts`, `org-cache.ts`, `published-entry.ts`, `shelves.ts`,
// `track-scheduler.ts`) и девять в `app/` (роуты `claim`, `cabinet`, `order`,
// `account/delete`, `auth/oidc/start`, `auth/oidc/callback`, `auth/logout`, `suggest` и
// страницы `/`, `/nomera`, `/kabinet` — последние три поднимали Payload СТАТИЧЕСКИМ
// импортом, то есть правило было написано ещё и в другом виде).
//
// ⚠️ Чем это грозит. Поведение у копий было одно, а правка одной копии ничего не сказала
// бы остальным — ровно тот класс, который линза называет «правка в одном месте ломает
// другой, а по diff'у это не видно». И разъезд уже был: часть копий поднимала Payload
// внутри `try` (ошибка — гость), часть — без него (ошибка — пятисотка), а часть —
// статическим импортом, то есть ошибка подъёма приходила при ЗАГРУЗКЕ модуля, а не при
// запросе.
//
// Второе правило — «кто пришёл» (`payload.auth({ headers })`) — было написано в ДЕСЯТИ
// местах (в том числе дважды в одном файле `lib/session.ts`), и ответы у них разошлись:
// `api/claim` и `api/cabinet` роняли ошибку чтения сессии наружу пятисоткой, `api/order`
// и `api/auth/oidc/start` съедали её и считали человека гостем, а `lib/session.ts` — снова
// гостем. Одно правило — и четыре разных ответа на «сессию не прочитали».
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.52):
// список адресов закрытый — значит копия в другом месте прошла бы молча.
//
// Проверяет четыре вещи:
//
//   1. `payloadInstance` определён РОВНО ОДИН РАЗ — у владельца;
//   2. экземпляр Payload не поднимается больше нигде: ни `getPayload(`, ни
//      `await import("payload")` вне владельца (по ВСЕМ файлам);
//   3. `payload.auth(` встречается только у владельца сессии;
//   4. потребители берут правило у владельца: кто поднимает Payload — импорт у владельца
//      экземпляра, кто читает сессию — импорт у владельца сессии.
{
  const problems = [];

  const INSTANCE_OWNER = "lib/payload-instance.ts";
  const SESSION_OWNER = "lib/session.ts";

  // 1. Определение `payloadInstance` — ровно одно.
  const instanceDefs = [...codeByFile.entries()]
    .filter(([, code]) => defOf("payloadInstance").test(code))
    .map(([f]) => f);
  if (instanceDefs.length !== 1 || instanceDefs[0] !== INSTANCE_OWNER) {
    problems.push(
      `правило «экземпляр Payload» определено в ${instanceDefs.join(", ") || "нигде"} — ` +
        `ожидался ровно один экземпляр, у владельца (${INSTANCE_OWNER})`,
    );
  }

  // 2 и 3. Копии подъёма и копии чтения сессии — по ВСЕМ файлам.
  //
  // ⚠️ `scripts/` из проверки исключён: гейты и разведки поднимают Payload для СВОИХ
  // проверок (например `scripts/tmp-*.mjs` — временные файлы разведки), и это не копия
  // правила продукта. То же, что в §5.50 для `scripts/`.
  for (const [f, code] of codeByFile) {
    if (f === INSTANCE_OWNER || f === SESSION_OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    if (/\bgetPayload\s*\(/.test(code) || /await import\(\s*["']payload["']\s*\)/.test(code)) {
      problems.push(
        `${f}: экземпляр Payload поднимается здесь — правило одно, у владельца (${INSTANCE_OWNER})`,
      );
    }
    if (/\bpayload\.auth\s*\(/.test(code)) {
      problems.push(
        `${f}: сессия читается здесь — правило «кто пришёл» одно, у владельца (${SESSION_OWNER})`,
      );
    }
  }

  // 4. Потребители берут у владельца.
  //
  // ⚠️ Список потребителей — из кода: файлы, которым нужен экземпляр Payload или
  // «кто пришёл». Он не закрытый (завтра появится новый роут), поэтому проверка идёт
  // по ВСЕМ файлам: правило брать у владельца обязано там, где оно нужно.
  for (const [f, code] of codeByFile) {
    if (f === INSTANCE_OWNER || f === SESSION_OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    const needsInstance = /\bgetPayload\s*\(/.test(code) || /await import\(\s*["']payload["']\s*\)/.test(code);
    if (needsInstance && !/from\s+["'][^"']*payload-instance["']/.test(code)) {
      problems.push(`${f}: экземпляр Payload берётся не у владельца (${INSTANCE_OWNER})`);
    }
    const needsSession = /\bpayload\.auth\s*\(/.test(code);
    if (needsSession && !/from\s+["'][^"']*lib\/session["']/.test(code)) {
      problems.push(`${f}: «кто пришёл» берётся не у владельца (${SESSION_OWNER})`);
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: экземпляр Payload и «кто пришёл» — один владелец каждый (подъём — в одном " +
        "месте, сессия читается у владельца — искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: экземпляр Payload и «кто пришёл» — один владелец каждый — " +
        problems.join("; ") +
        " — правка одного места ничего не скажет остальным, а сессия будет читаться по-разному",
    );
  }
}

// ── 5.54 Хранилище браузера и тема — по одному владельцу ────────────────────────────────
//
// ⚠️ Что здесь. Правило «как обращаться к хранилищу браузера» было написано в ШЕСТИ
// местах и в шести видах: узкий интерфейс `Store` жил в `lib/track-client.ts` (то есть в
// модуле про запись поездки, а правило продукта — у одного из его потребителей), а
// `lib/install-id.ts`, `components/Favorites.tsx`, `components/ThemeSwitch.tsx`,
// `components/KarmaVote.tsx` и `components/EntryComments.tsx` ходили в `localStorage`
// сами — каждый со своим `try/catch`.
//
// ⚠️ И второе правило, из той же семьи: значение, разделяемое между вкладками. Кэш был у
// двух потребителей из трёх, подписка на чужую вкладку — у двух, а обработчик «storage»
// не смотрел на ключ: ЛЮБОЕ изменение ЛЮБОГО ключа в ЛЮБОЙ вкладке сбрасывало кэш и
// будило всех подписчиков. На `/nomera` звезда рисуется у каждой карточки, и каждая
// подписывалась на своё событие «storage» — то есть голос по карме в соседней вкладке
// перерисовывал ВСЕ звёзды страницы.
//
// ⚠️ И третье, самое дорогое: ТЕМА живёт в двух местах — в хранилище и в атрибуте
// `data-theme` на `<html>`. Ключ и атрибут были написаны словами в двух файлах и связаны
// были только этим словом, а чужая вкладка меняла надпись кнопки и НЕ применяла тему:
// человек переключал тему в одной вкладке, а в другой надпись говорила «Тема: тёмная»,
// а страница оставалась светлой. Интерфейс врал человеку — ровно тот класс отказов,
// который линза уже называла.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.53):
// список адресов закрытый — значит копия в другом месте прошла бы молча.
//
// Проверяет пять вещей:
//
//   1. правила хранилища определены РОВНО ОДИН РАЗ — у владельца;
//   2. прямое обращение к `localStorage` — только у владельца и в скрипте темы (он
//      обязан быть инлайновым: тема ставится ДО первого paint, модуль к тому моменту ещё
//      не загружен);
//   3. браузерное событие «storage» слушает ТОЛЬКО владелец;
//   4. ключ и атрибут темы написаны один раз — у владельца темы;
//   5. потребители берут правило у владельца: кто берёт значение — импорт у владельца
//      хранилища, кто берёт тему — импорт у владельца темы.
{
  const STORE_OWNER = "lib/browser-store.ts";
  const THEME_OWNER = "lib/theme.ts";
  const problems = [];

  // 1. Определения правил — ровно одно, у владельца.
  for (const [name, owner] of [
    ["browserStore", STORE_OWNER],
    ["storeGet", STORE_OWNER],
    ["storeSet", STORE_OWNER],
    ["storeRemove", STORE_OWNER],
    ["sharedValue", STORE_OWNER],
    ["THEME_KEY", THEME_OWNER],
    ["parseTheme", THEME_OWNER],
    ["serializeTheme", THEME_OWNER],
    ["applyTheme", THEME_OWNER],
    ["themeBootScript", THEME_OWNER],
    ["themeValue", THEME_OWNER],
  ]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(name).test(code))
      .map(([f]) => f);
    if (defined.length !== 1 || defined[0] !== owner) {
      problems.push(
        `правило «${name}» определено в ${defined.join(", ") || "нигде"} — ` +
          `ожидался ровно один экземпляр, у владельца (${owner})`,
      );
    }
  }

  // 2, 3, 4. Копии — по ВСЕМ файлам.
  //
  // ⚠️ `scripts/` из проверки исключён: гейт и разведки подставляют хранилище для своих
  // проверок и упоминают `localStorage` в словах. То же, что в §5.50 и §5.53.
  for (const [f, code] of codeByFile) {
    if (f.startsWith("scripts/")) continue;
    if (f === STORE_OWNER || f === THEME_OWNER) continue;

    // Прямое обращение к хранилищу — копия правила «доступ не роняет действие человека».
    if (/\blocalStorage\b/.test(code)) {
      problems.push(
        `${f}: прямое обращение к localStorage — правило хранения живёт в ${STORE_OWNER}`,
      );
    }
    // Слушатель чужой вкладки — копия правила «значение, разделяемое между вкладками».
    if (/addEventListener\(\s*["']storage["']/.test(code)) {
      problems.push(
        `${f}: браузерное событие «storage» слушается здесь — правило живёт в ${STORE_OWNER}`,
      );
    }
    // Ключ и атрибут темы — написаны один раз, у владельца темы.
    if (/["']pozvoni-theme["']/.test(code)) {
      problems.push(`${f}: ключ темы «pozvoni-theme» написан ещё раз — он у ${THEME_OWNER}`);
    }
    if (/["']data-theme["']/.test(code)) {
      problems.push(`${f}: атрибут темы «data-theme» назван ещё раз — он у ${THEME_OWNER}`);
    }
    // ⚠️ Применение темы — ТОЛЬКО у владельца.
    //
    // Что было. Правило «записал — примени» жило в двух местах: свою половину выполнял
    // потребитель (`components/ThemeSwitch.tsx` звал `applyTheme` сам), а владелец применял
    // тему только когда значение приходило из чужой вкладки. То есть правка одного места
    // ничего не говорила другому, а любой второй писатель выбора темы записал бы его и НЕ
    // применил: надпись сказала бы «Тема: тёмная», а страница осталась бы светлой. Ровно тот
    // дефект, который `lib/theme.ts` объявляет закрытым.
    //
    // Теперь применяет владелец значения (`apply` в `lib/browser-store.ts`) — оба пути, свои
    // и чужие, одним правилом. Значит, вызов `applyTheme` вне владельца — это копия
    // правила, и она запрещена.
    if (/\bapplyTheme\s*\(/.test(code)) {
      problems.push(
        `${f}: тема применяется здесь — правило «записал — примени» живёт у ${THEME_OWNER}`,
      );
    }
  }

  // 5. Потребители берут правило у владельца.
  //
  // ⚠️ Список потребителей — из кода: он не закрытый (завтра появится новый компонент),
  // поэтому проверка идёт по ВСЕМ файлам.
  for (const [f, code] of codeByFile) {
    if (f === STORE_OWNER || f === THEME_OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    const needsStore = /\bsharedValue\s*\(|\bstoreGet\s*\(|\bstoreSet\s*\(|\bstoreRemove\s*\(|\bbrowserStore\s*\(/.test(code);
    if (needsStore && !/from\s+["'][^"']*browser-store(?:\.[cm]?[jt]sx?)?["']/.test(code)) {
      problems.push(`${f}: правило хранения берётся не у владельца (${STORE_OWNER})`);
    }
    const needsTheme = /\bTHEME_KEY\b|\bparseTheme\s*\(|\bserializeTheme\s*\(|\bapplyTheme\s*\(|\bthemeBootScript\s*\(|\bthemeValue\s*\(/.test(code);
    if (needsTheme && !/from\s+["'][^"']*lib\/theme(?:\.[cm]?[jt]sx?)?["']/.test(code)) {
      problems.push(`${f}: правило темы берётся не у владельца (${THEME_OWNER})`);
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: хранилище браузера и тема — по одному владельцу (доступ, значение между " +
        "вкладками, ключ и атрибут темы — искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: хранилище браузера и тема — по одному владельцу — " +
        problems.join("; ") +
        " — правка одного места ничего не скажет остальным, а чужая вкладка будет вести себя по-своему",
    );
  }
}

// ── 5.55. Правило номера: из чего он состоит и сколько в нём цифр — по одному владельцу ──
//
// ⚠️ Что за правило. У номера в продукте было ДВА вопроса, и оба отвечались в разных местах:
// «есть ли в строке цифры» (`isRealPhone`, `lib/phone-key.ts`) и «сколько их» (`phoneDigitCount`,
// там же). А третий вопрос — «записана ли строка как НОМЕР» — не был задан вовсе, и на него
// отвечали первым: любое поле, в котором нашлось N цифр, считалось номером.
//
// Чем это обернулось. В очередь правок справочника и в черновик карточки проходило всё, в чём
// нашлось пять цифр: «цена 150 - 200», «тел 8912000 вожу газель». Приёмка персоналом
// публиковала такую строку в карточке КАК НОМЕР, а из поля «телефон» строилась ссылка
// «позвонить» — то есть витрина показывала «цена 150 - 200», а ссылка звала `tel:150200`.
// То же с телефоном для обратного звонка: клиент писал «тел 8912000 вожу газель», и в
// кабинете бизнеса это было ссылкой `tel:8912000` на фразу. И комментарий в кабинете прямо
// обещал обратное: «телефон клиента сервер принимает только с цифрами» (`components/
// CabinetOwner.tsx`) — код расходился с тем, что сам же объявлял.
//
// ⚠️ И второе: ПОРОГ «сколько цифр» стоял числом у трёх потребителей и в двух значениях
// (пять в очереди правок, шесть в вызове и в фильтре комментариев). Разные значения —
// не ошибка (это решение владельца, см. `docs/PENDING_FOLLOWUPS.md`), но числа стояли
// числами: подняли одно и забыли другое — и человек узнавал об отказе без объяснения.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.54):
// список потребителей не закрытый — завтра появится новый. `scripts/` из проверки исключён:
// гейт хранит ожидаемые значения как данные (то же, что в §5.50, §5.53 и §5.54).
{
  const PHONE_OWNER = "lib/phone-key.ts";
  const problems = [];

  // 1. Правило определено РОВНО ОДИН раз — у владельца.
  for (const name of [
    "isPhoneShaped",
    "phoneAccepted",
    "PHONE_SEPARATOR_CLASS",
    "PHONE_SEPARATORS",
    "MIN_DIGITS_PUBLISH",
    "MIN_DIGITS_CALLBACK",
    "MIN_DIGITS_COMMENT",
  ]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(name).test(code))
      .map(([f]) => f);
    if (defined.length !== 1 || defined[0] !== PHONE_OWNER) {
      problems.push(
        `правило «${name}» определено в ${defined.join(", ") || "нигде"} — ` +
          `ожидался ровно один экземпляр, у владельца (${PHONE_OWNER})`,
      );
    }
  }

  for (const [f, code] of codeByFile) {
    if (f.startsWith("scripts/")) continue;

    // 2. Копия ПОРОГА: сравнение счёта цифр с ЧИСЛОМ или число вместо имени порога в
    //    общем правиле. Порог — у владельца.
    if (/phoneDigitCount\s*\([^)]*\)\s*(?:>=|<=|>|<|===|==)\s*\d/.test(code)) {
      problems.push(
        `${f}: порог «сколько цифр в номере» написан числом здесь — пороги у ${PHONE_OWNER}`,
      );
    }
    if (/phoneAccepted\s*\([^)]*,\s*\d/.test(code)) {
      problems.push(
        `${f}: порог в общем правиле «номер» написан числом здесь — пороги у ${PHONE_OWNER}`,
      );
    }

    // 3. Копия ФОРМЫ номера: свой регулярный набор разделителей номера.
    if (/\[\\s\(\)-\]/.test(code)) {
      problems.push(
        `${f}: набор разделителей номера написан здесь ещё раз — он у ${PHONE_OWNER}`,
      );
    }

    // 4. Потребитель берёт правило у владельца.
    const needsOwner =
      /\bphoneDigitCount\s*\(|\bphoneAccepted\s*\(|\bisPhoneShaped\s*\(|\bPHONE_SEPARATOR_CLASS\b|\bMIN_DIGITS_(?:PUBLISH|CALLBACK|COMMENT)\b/.test(
        code,
      );
    if (needsOwner && f !== PHONE_OWNER && !/from\s+["'][^"']*phone-key(?:\.[cm]?[jt]sx?)?["']/.test(code)) {
      problems.push(`${f}: правило номера берётся не у владельца (${PHONE_OWNER})`);
    }
  }

  if (problems.length === 0) {
    ok(
      "правило: номер — по одному владельцу (форма номера и пороги цифр — искано по ВСЕМ файлам)",
    );
  } else {
    fail(
      "правило: номер — по одному владельцу — " +
        problems.join("; ") +
        " — правка одного места ничего не скажет остальным, а в карточку попадёт не номер",
    );
  }
}

// ── 5.56 Причина отказа поездки: слова и код — по одному владельцу на каждый путь ────────
//
// ⚠️ Что здесь. Правило «почему отказали» у поездки было написано в ТРЁХ местах и в трёх
// видах, и ни одно из них не было его владельцем:
//
//   • `app/(app)/api/t/[lookup]/route.ts` — МАШИННЫМИ кодами в теле отказа:
//     `{ error: "not_found" }`, `{ error: "too_many" }`, `{ error: "revoked" }`;
//   • `components/TripView.tsx` — СВОИМИ словами, выведенными из кода ответа: 410 → «Доступ к
//     этой поездке отозван.», 429 → «Слишком много запросов — подождите минуту.», остальное →
//     «Поездка не найдена. Проверьте, что ссылка скопирована целиком.» или «В ссылке нет ключа
//     доступа…» — в зависимости от того, прислал ли человек ключ;
//   • `app/(app)/api/track/route.ts` — «Поездка не найдена.» ВОСЕМЬ РАЗ в одном файле.
//
// ⚠️ Чем это обернулось. Тело отказа, которое сервер отправлял, НИКТО НЕ ЧИТАЛ: браузер
// разбирал код ответа и подставлял свои слова. То есть правило «почему отказали» жило в
// браузере, а сервер держал вторую, мёртвую копию, и правка одной ничего не говорила другой.
// Это ТОТ ЖЕ класс, что закрыт для переписки (§5.50): «причина отказа — одна на оба пути».
//
// ⚠️ ПОЧЕМУ НЕ КОДЫ. Коды в теле отказа были не украшением, а попыткой закрыть перебор
// ссылки (M0.A §6.3): «поездки нет» и «не тот ключ» не должны отличаться, иначе по ответу
// можно перебирать, какая ссылка существует. Довод СОХРАНЁН — и стал правилом, а не
// комментарием: слова и код у них ОДНИ И ТЕ ЖЕ (`shareRefusalFor`), и это проверяется
// поведением в `check:client`. Здесь проверяем другое: что правило написано ОДИН раз.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.54):
// список потребителей не закрытый — завтра появится новый. `scripts/` из проверки исключён:
// гейт хранит ожидаемые значения как данные (то же, что в §5.50, §5.53 и §5.54).
{
  const SHARE_OWNER = "lib/share-answer.ts";
  const TRACK_OWNER = "lib/track-answer.ts";
  const VIEW_ROUTE = "app/(app)/api/t/[lookup]/route.ts";
  const TRACK_ROUTE = "app/(app)/api/track/route.ts";
  const VIEW_CLIENT = "components/TripView.tsx";
  const problems = [];

  // 1. Слово отказа — РОВНО ОДИН раз, у своего владельца.
  //
  // ⚠️ Слова зафиксированы ТЕКСТОМ, а не взяты у владельца: ожидаемое значение в проверке —
  // это ПРЕДЪЯВЛЕНИЕ («человек должен прочитать вот это»), а не вторая реализация правила.
  // Иначе проверка была бы тавтологией и не ловила бы смену формулировки (то же, что в
  // §5.50).
  //
  // ⚠️ Слово ищется В КАВЫЧКАХ: «Поездка не найдена.» и «Поездка не найдена. Проверьте, что
  // ссылка скопирована целиком.» — разные слова, и второе не должно ловиться первым.
  const WORDS = [
    ["Поездка не найдена. Проверьте, что ссылка скопирована целиком.", SHARE_OWNER],
    ["В ссылке нет ключа доступа. Откройте её целиком, как получили.", SHARE_OWNER],
    ["Доступ к этой поездке отозван.", SHARE_OWNER],
    ["Слишком много запросов — подождите минуту.", SHARE_OWNER],
    ["Поездка не открылась — попробуйте ещё раз.", SHARE_OWNER],
    ["Поездка не найдена.", TRACK_OWNER],
  ];
  for (const [w, owner] of WORDS) {
    const lit = `"${w}"`;
    const found = [];
    for (const [f, code] of codeByFile) {
      if (f.startsWith("scripts/")) continue;
      const n = code.split(lit).length - 1;
      if (n > 0) found.push(`${f} (${n})`);
    }
    if (found.length !== 1 || !found[0].startsWith(owner)) {
      problems.push(
        `слово отказа «${w}» написано: ${found.join(", ") || "нигде"} — ` +
          `ожидался ровно один экземпляр, у владельца (${owner})`,
      );
    }
  }

  // 2. Владельцы на месте и правило у них — правило, а не комментарий.
  for (const [owner, fn] of [
    [SHARE_OWNER, "shareRefusal"],
    [TRACK_OWNER, "trackRefusal"],
  ]) {
    const code = codeByFile.get(owner);
    if (code === undefined) problems.push(`${owner}: владелец причины отказа исчез — список гниёт`);
    else if (!defOf(fn).test(code)) problems.push(`${owner}: владелец правила не найден (${fn})`);
  }

  // 3. Роут просмотра берёт причину у владельца и не кладёт в тело МАШИННЫЙ код.
  //
  // ⚠️ Код в теле отказа — это не ответ человеку: человек читает слова. А читать он их
  // будет только тогда, когда сервер их пришлёт, — и потому код в теле означал бы, что
  // причина снова потеряется по дороге.
  const viewRoute = codeByFile.get(VIEW_ROUTE);
  if (viewRoute === undefined) {
    problems.push(`${VIEW_ROUTE}: потребитель причины отказа исчез — список гниёт`);
  } else {
    if (!/import\s+\{[^}]*shareRefusal[^}]*\}\s*from\s*["']@\/lib\/share-answer["']/.test(viewRoute)) {
      problems.push(`${VIEW_ROUTE}: причина отказа просмотра не берётся у владельца (@/lib/share-answer)`);
    }
    if (/refusal\(\s*"[a-z_]+"/.test(viewRoute)) {
      problems.push(`${VIEW_ROUTE}: в теле отказа лежит машинный код — человек читает слова, а не коды`);
    }
  }

  // 4. Браузер показывает то, что назвал сервер, и не выводит причину из кода ответа.
  //
  // ⚠️ `res.status === 410` — это ровно то, что было: браузер САМ решал, почему отказали, и
  // подставлял свой текст, а тело, которое сервер отправлял, не читалось вовсе. Правило
  // «почему отказали» жило в браузере, а сервер держал вторую, мёртвую копию.
  const viewClient = codeByFile.get(VIEW_CLIENT);
  if (viewClient === undefined) {
    problems.push(`${VIEW_CLIENT}: потребитель причины отказа исчез — список гниёт`);
  } else {
    if (/res\.status\s*===/.test(viewClient)) {
      problems.push(
        `${VIEW_CLIENT}: причина отказа выводится из кода ответа — её называет сервер, а браузер показывает`,
      );
    }
    if (!/errorText\(/.test(viewClient)) {
      problems.push(`${VIEW_CLIENT}: причина отказа не читается из тела ответа — она потеряется`);
    }
  }

  // 5. Пассажирский путь берёт «поездки нет» у владельца, а не пишет восемь раз.
  const trackRoute = codeByFile.get(TRACK_ROUTE);
  if (trackRoute === undefined) {
    problems.push(`${TRACK_ROUTE}: потребитель причины отказа исчез — список гниёт`);
  } else if (!/import\s+\{[^}]*trackRefusal[^}]*\}\s*from\s*["']@\/lib\/track-answer["']/.test(trackRoute)) {
    problems.push(`${TRACK_ROUTE}: причина отказа «поездки нет» не берётся у владельца (@/lib/track-answer)`);
  }

  if (problems.length === 0) {
    ok(
      "правило: причина отказа поездки — по одному владельцу на каждый путь (слова написаны " +
        "один раз, роуты берут причину у владельца, браузер показывает то, что назвал сервер)",
    );
  } else {
    fail(
      "правило: причина отказа поездки — по одному владельцу — " + problems.join("; ") +
        " — сервер отвечает, а человек читает «не понятно» или копию правила",
    );
  }
}

// ── 5.57 Общий (сайтовый) потолок — другое правило и другое место ─────────────────────────
//
// ⚠️ Что здесь. Потолков в продукте ДВА, и это два разных правила:
//
//   • ОБЩИЙ (сайтовый) потолок защищает САЙТ от нагрузки. Ключ фиксированный и задан
//     кодом: «cmt:all», «karma:all», «sig:all», «rate:all», «order:all», «cmt:report»,
//     «cmt-feed:all», «suggest:all», «search:all», «orgs:query». Живёт в `limitedSite`
//     и в своей карте;
//   • ПОРЕСУРСНЫЙ потолок защищает РЕСУРС (ссылку, поездку, карточку, комментарий). Ключ
//     собирается из ресурса, и часть ключа задаёт клиент. Живёт в `limited` и в карте, из
//     которой лишние ключи вытесняются — память процесса ограничена.
//
// Это то же разделение, что уже записано в `lib/card-limit.ts`: «общий потолок — это другое
// правило и другое место: он защищает САЙТ от нагрузки, а карточный — КАРТОЧКУ от чужих
// запросов».
//
// ⚠️ Что было. Пока обе полки жили в одной карте, вытеснение по порядку последнего обращения
// сносило общие полки ПЕРВЫМИ: под флудом по чужим ключам общая полка — самая старая (её бьют
// реже всего), и её счётчик обнулялся. Флуд по ~5000 ключей, которые задаёт клиент
// (идентификатор комментария из тела запроса), обнулял счётчики ВСЕХ общих полок разом — и
// защита сайта от нагрузки исчезала ровно тогда, когда была нужна. Гейт обещал обратное
// словами («общие потолки … не вытесняются и переживают всё»), а код делал противоположное,
// и проверка не могла этого увидеть: она била полку КАЖДЫМ запросом флуда, а такая полка —
// самая свежая.
//
// ⚠️ Теперь у каждого правила своё место, и проверить это можно поведением
// (`scripts/check-authz.mjs`, раздел 6.2). Здесь проверяется другое: что правило написано
// один раз и что вид потолка выбирается по КЛЮЧУ, а не по привычке.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.54):
// список потребителей не закрытый — завтра появится новый. `scripts/` из проверки исключён:
// гейт хранит ожидаемые значения как данные (то же, что в §5.50, §5.53 и §5.54).
{
  const OWNER = "lib/rate-limit.ts";
  const problems = [];

  // 1. Правило определено один раз — у владельца.
  for (const name of ["limited", "limitedSite"]) {
    const defined = [...codeByFile.entries()].filter(([, code]) => defOf(name).test(code)).map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: потолки — «${name}» определён один раз (${OWNER})`);
    } else {
      problems.push(
        `«${name}» определений ${defined.length} (${defined.join(", ") || "ни одного"}), ` +
          `ожидался один в ${OWNER}`,
      );
    }
  }

  /**
   * Первый аргумент вызова потолка — разбором, а не регуляркой.
   *
   * ⚠️ Возвращает `null`, если первого аргумента-строки нет (переменная, вызов функции,
   * склейка из нескольких выражений), иначе — `{ value, fixed }`, где `fixed` значит «аргумент
   * ЦЕЛИКОМ строковый литерал БЕЗ подстановки», то есть ключ задаёт код, а не клиент.
   *
   * ⚠️ Почему разбор, а не регулярка. Кавычки бывают любые (в том числе обратные), а склейка
   * (`"cmt:" + id`) фиксированным ключом НЕ является. Регулярка вида `limited("…")` пропускала
   * обратные кавычки — и поломка проходила молча.
   */
  const firstKeyArg = (code, parenIndex) => {
    const after = code.slice(parenIndex + 1);
    const m = /^(\s*)(`|'|")([\s\S]*?)\2/.exec(after);
    if (!m) return null;
    // После литерала — запятая или скобка. Иначе это склейка («"cmt:" + id»), а у склейки
    // клиентская часть есть, и такая полка поресурсная.
    if (!/^\s*[,)]/.test(after.slice(m[0].length))) return null;
    return { value: m[3], fixed: !m[3].includes("${") };
  };

  // 2. Фиксированный ключ — это общая полка, и место ей у `limitedSite`.
  //
  // ⚠️ Почему по форме, а не по списку: список полок завтра изменится, а правило — нет. Ключ
  // с клиентской частью («cmt-act:<commentId>», «claim:<uid>», «<правило>:<entryId>») защищает
  // ресурс и вытесняется; ключ без клиентской части защищает сайт — и вытеснить его нельзя.
  //
  // ⚠️ Ключ-шаблон с подстановкой (`${…}`) — это НЕ фиксированный ключ: клиентская часть в
  // нём есть, и такая полка поресурсная.
  const fixed = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    const clean = withoutTailComments(code);
    for (const call of clean.matchAll(/(?<![A-Za-z0-9_$])limited\(/g)) {
      const key = firstKeyArg(clean, call.index + call[0].length - 1);
      if (key !== null && key.fixed) fixed.push(`${f}: фиксированный ключ у поресурсного потолка`);
    }
  }
  if (fixed.length === 0) {
    ok("правило: потолки — фиксированных ключей у поресурсного потолка нет (общие полки живут у limitedSite)");
  } else {
    problems.push(
      "фиксированный ключ у поресурсного потолка в: " + fixed.join(", ") +
        " — такая полка общая, а вытесняет её флуд по чужим ключам",
    );
  }

  // 3. Общая полка — ключ фиксированный: клиентской части у неё быть не может.
  //
  // ⚠️ И форма ключа: «<правило>:<полка>» («cmt:all», «cmt-feed:all», «orgs:query»). Опечатка
  // в имени полки разъединила бы сайт на ДВЕ полки с половинным потолком — и заметить это
  // можно только глазами, а правило проверяется гейтом.
  const notFixed = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    const clean = withoutTailComments(code);
    for (const call of clean.matchAll(/(?<![A-Za-z0-9_$])limitedSite\(/g)) {
      const key = firstKeyArg(clean, call.index + call[0].length - 1);
      if (key === null || !key.fixed) {
        notFixed.push(`${f}: у общей полки ключ не фиксированный`);
        continue;
      }
      if (!/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(key.value)) {
        notFixed.push(`${f}: ключ общей полки «${key.value}» не вида «<правило>:<полка>»`);
      }
    }
  }
  if (notFixed.length === 0) {
    ok("правило: потолки — у общих полок ключ фиксированный (клиентской части нет)");
  } else {
    problems.push(
      "у общей полки ключ не фиксированный: " + notFixed.join(", ") +
        " — общая полка защищает сайт, и её ключ задаёт код, а не клиент",
    );
  }

  if (problems.length === 0) {
    ok(
      "правило: общий (сайтовый) потолок — поресурсному (по одному владельцу на каждый вид: " +
        "фиксированный ключ — общая полка, клиентская часть — поресурсная)",
    );
  } else {
    fail(
      "правило: общий (сайтовый) потолок — " + problems.join("; ") +
        " — флуд по чужим ключам обнуляет защиту сайта",
    );
  }
}

// ── 5.58 Чтение из сырого SQL — ЦЕЛИКОМ: потолок чтения не решает, что увидит человек ─────
//
// ⚠️ Что было (промт КАРМАНА #1386). Для Payload правило «читать целиком» живёт у владельца
// (`lib/payload-read.ts`) и проверяется §5.39. Для СЫРОГО SQL его не было вовсе: `LIMIT` в
// запросе писал ТОТ, кто читает, — и потолок решал, какие строки человек увидит. Гейт §5.39
// смотрел на `payload.find` и на сырой SQL не смотрел вовсе.
//
// ⚠️ Чем это обернулось. Два чтения в кабинете владельца резали его данные молча:
//
//   • `commentsForOwner` (`lib/comments.ts`) — `LIMIT 300`, а обещание в коде и на экране —
//     «ВСЕ комментарии о ней»: карточка с тремястами комментариями прятала остальные, и
//     владелец не мог потребовать их удалить (требование ставится по ВИДИМОЙ строке);
//   • `requestsForOwner` (`lib/market.ts`) — `LIMIT 100`, а счётчик непросмотренных вызовов в
//     шапке считал ВСЕ (`count(*)` без предела): бейдж обещал «5 новых», а список не содержал
//     ни одного из них, и отметить их «видел» было нечем.
//
// ⚠️ И третий потребитель — уже после того, как правило появилось (промт КАРМАНА #1418):
// `sharedWithUser` (`lib/track-share.ts`) — список «поездки знакомых» резался пятьюдесятью
// строками, и поездка человека просто не попадала в его список: без причины, без слова на
// экране и без записи в журнал. Обещания «все» на экране там не было (страница списка), но
// поездка всё равно ПРОПАДАЛА — а список этот и есть то, ради чего человек вошёл.
//
// ⚠️ Теперь у правила — один владелец (`lib/sql-read.ts`), и потолок не может появиться в
// месте чтения: шаг приклеивает владелец, а читатель отдаёт запрос БЕЗ `LIMIT`. Проверяется
// это поведением (`scripts/check-track.mjs`: владелец получает все комментарии и все вызовы),
// а здесь — то, чего сценарий не видит: у потребителя не должно остаться СВОЕГО потолка.
//
// ⚠️ Реестр потолков. У каждого `LIMIT` в сыром SQL — причина, и потолок без причины в
// реестре краснеет. Так новый потолок не проходит молча (тот же приём, что у реестра границ
// форм в §5.9): список потребителей не закрытый, завтра появится новый.
{
  const OWNER = "lib/sql-read.ts";
  const problems = [];

  // 1. Правило определено один раз — у владельца.
  const defined = [...codeByFile.entries()]
    .filter(([, code]) => defOf("readAllRows").test(code))
    .map(([f]) => f);
  if (defined.length === 1 && defined[0] === OWNER) {
    ok(`правило: чтение из сырого SQL целиком — «readAllRows» определён один раз (${OWNER})`);
  } else {
    problems.push(
      `«readAllRows» определений ${defined.length} (${defined.join(", ") || "ни одного"}), ` +
        `ожидался один в ${OWNER}`,
    );
  }

  // 2. Шаг объявлен у владельца: без него потолок пришлось бы писать потребителю.
  const owner = codeByFile.get(OWNER) ?? "";
  if (!/export\s+const\s+SQL_STEP\b/.test(owner)) {
    problems.push(`${OWNER}: шаг чтения не объявлен — потолок пришлось бы писать потребителю`);
  }

  // 3. Потребители берут правило у владельца, и у их чтений нет своего потолка.
  //
  // ⚠️ Проверка идёт по ТЕЛУ функции и по ЕЁ СИГНАТУРЕ: потолок мог приехать и туда
  // (`limit = 100` в аргументах), и туда, где пишется запрос. Тело — блок от фигурной
  // скобки до парной (`enclosingBlock`), а сигнатура — текст от определения до вызова.
  const FULL_READS = [
    ["lib/comments.ts", "commentsForOwner"],
    ["lib/market.ts", "requestsForOwner"],
    ["lib/track-share.ts", "sharedWithUser"],
  ];
  for (const [f, fn] of FULL_READS) {
    const code = codeByFile.get(f) ?? "";
    const def = code.search(defOf(fn));
    if (def < 0) {
      problems.push(`${f}: чтение «${fn}» не найдено — список потребителей правила гниёт`);
      continue;
    }
    const call = code.indexOf("readAllRows", def);
    if (call < 0) {
      problems.push(
        `${f}: «${fn}» читает не через владельца (${OWNER}) — потолок может вернуться`,
      );
      continue;
    }
    // Это ВЫЗОВ, а не упоминание: после имени (и необязательного типового аргумента) стоит
    // скобка. Типовой аргумент — часть вызова, а не отдельное имя.
    const afterName = code.slice(call + "readAllRows".length);
    if (!/^\s*(<[^<>]*>)?\s*\(/.test(afterName)) {
      problems.push(
        `${f}: «${fn}» читает не через владельца (${OWNER}) — потолок может вернуться`,
      );
      continue;
    }
    const body = enclosingBlock(code, call);
    if (/\bLIMIT\b/i.test(body)) {
      problems.push(
        `${f}: «${fn}» — свой LIMIT в чтении: потолок решает, какие данные увидит человек`,
      );
    }
    // ⚠️ Числовой потолок в АРГУМЕНТАХ (`limit = 100`) — тоже потолок. Сравнение `=== 0` не
    // считается: знак `=` перед числом может быть частью `===`, `>=`, `<=`.
    const signature = code.slice(def, code.indexOf("{", def));
    if (/(?<![=!<>])=\s*\d+/.test(signature)) {
      problems.push(
        `${f}: «${fn}» — числовой потолок в аргументах: потолок решает, какие данные увидит человек`,
      );
    }
  }

  // 4. Реестр потолков чтения из сырого SQL: у каждого — причина.
  //
  // ⚠️ Потолок ищется по ВСЕМ файлам продукта (тот же урок, что в §5.36, §5.38, §5.39 и
  // §5.44–§5.57): потолок, написанный руками в новом месте, прошёл бы молча. `scripts/`
  // исключён — гейт хранит ожидаемые значения как данные.
  const SQL_CAPS = [
    ["lib/comments.ts", "listComments", "страница ленты комментариев: сколько строк за один запрос"],
    ["lib/comments.ts", "reviewQueue", "очередь персонала: сколько заявок за раз (решение владельца)"],
    ["lib/entry-edits.ts", "pendingEntryEdits", "очередь персонала: сколько правок за раз (решение владельца)"],
    ["lib/track-chat.ts", "listMessages", "окно переписки: сколько видно (потолок записи — одно число)"],
    ["lib/track-maintenance.ts", "foldDueTrips", "пачка регламента: сколько поездок свёрнуть за раз"],
  ];
  const capKeys = new Set(SQL_CAPS.map(([f, fn]) => `${f}:${fn}`));

  /**
   * Имя функции, в которой стоит символ по индексу: ближайшее определение выше по тексту.
   *
   * ⚠️ Локальные функции тоже считаются: потолок, написанный в помощнике, — тоже потолок.
   */
  const enclosingFunction = (code, index) => {
    const before = code.slice(0, index);
    const m = [...before.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)/g)].pop();
    return m ? m[1] : null;
  };

  const stray = [];
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (f.startsWith("scripts/") || f.startsWith("migrations/")) continue;
    const clean = withoutTailComments(code);
    // ⚠️ `LIMIT` — в верхнем регистре, как пишется SQL в проекте. Регистронезависимая
    // регулярка ловила бы имя параметра `limit` — а это не потолок чтения, а аргумент.
    for (const m of clean.matchAll(/\bLIMIT\b/g)) {
      const fn = enclosingFunction(clean, m.index);
      if (!fn || !capKeys.has(`${f}:${fn}`)) {
        stray.push(`${f}:${fn ?? "?"}`);
      }
    }
  }
  if (stray.length === 0) {
    ok(
      `правило: потолки чтения из сырого SQL — в реестре (${SQL_CAPS.length} шт., у каждого причина)`,
    );
  } else {
    problems.push(
      "потолок чтения из сырого SQL без причины в реестре: " + stray.join(", ") +
        " — потолок решает, какие данные увидит человек",
    );
  }

  if (problems.length === 0) {
    ok(
      "правило: чтение из сырого SQL — целиком (потолка у потребителя нет, шаг приклеивает владелец)",
    );
  } else {
    fail("правило: чтение из сырого SQL — целиком — " + problems.join("; "));
  }
}

// ── 5.59 Потолок чтения из Payload: у каждого среза — владелец и причина ─────────────────
//
// ⚠️ Что здесь (промт КАРМАНА #1394). Гейт §5.39 ловит чтение ПО СПИСКУ и «все записи»,
// разбитое явным потолком, — но не ловит САМ потолок у страницы. Правило «сколько записей
// справочника показывает страница» было написано в проекте ДВАЖДЫ и с РАЗНЫМИ числами:
// `DIRECTORY_SLICE` (500 — каталог `/nomera`, с владельцем и с обещанием «500+ номеров»)
// и голое `limit: 300` на главной — без владельца и без причины. Гейт при этом проходил:
// копию он искал по числу 500, а вторая половина правила имела ДРУГОЕ число. То есть гейт
// обещал «потолок записей справочника — один», а вторую половину увидеть не мог.
//
// ⚠️ Чем это грозит. Потолок чтения решает, какие данные увидит человек, — а это ровно то,
// что §5.39 и §5.58 запрещают. Записи за срезом главной не видны ни на главной, ни в
// «быстром наборе» (кандидаты берутся из того же чтения). А число стояло голым и менялось
// молча в правках других тем: 200 (2026-08-30, матрёшка доменов) → 300 (2026-09-10,
// «быстрый набор»).
//
// ⚠️ Теперь. У каждого потолка чтения из Payload есть либо ВЛАДЕЛЕЦ (константа среза), либо
// ПРИЧИНА (реестр ниже) — как у §5.58 для сырого SQL: у каждой записи реестра причина.
//
// ⚠️ Проверка идёт по ВСЕМ файлам продукта (тот же урок, что в §5.36, §5.38, §5.39 и
// §5.44–§5.58): потолок, написанный руками в новом месте, прошёл бы молча. `scripts/` и
// `migrations/` исключены: гейт хранит ожидаемые значения как данные, а миграции —
// одноразовые по существу.
{
  // Владельцы потолка: константы срезов и шаг чтения у владельца целых списков.
  const ALLOWED_CONSTANTS = ["DIRECTORY_SLICE", "HOME_SLICE", "PAGE_SIZE"];
  // Потолки без владельца-константы, но с ПРИЧИНОЙ: чтение ОДНОЙ строки (обрезать нечего).
  const REGISTERED = [
    ["lib/entry-read.ts", 1, "одна строка по идентификатору карточки"],
    ["lib/published-entry.ts", 1, "одна строка по идентификатору карточки"],
    ["app/(app)/api/auth/oidc/callback/route.ts", 1, "одна строка по уникальному полю oidc_sub"],
  ];
  // Числа, у которых есть СВОЯ форма копии (ловится строже, в любом файле): такие потолки
  // §5.59 не повторяет, иначе одна и та же копия давала бы два сообщения.
  const covered = new Set(
    LIMIT_GROUPS.flatMap((g) => g.constants.filter((c) => c[2]?.copy).map((c) => c[1])),
  );

  /** Тексты вызовов `payload.find({ … })` — потолок ищется только внутри них. */
  const findBlocks = (code) => {
    const out = [];
    const re = /payload\.find\(\{/g;
    let m;
    while ((m = re.exec(code))) {
      let depth = 0;
      let i = m.index + m[0].length - 1; // на `{`
      for (; i < code.length; i += 1) {
        if (code[i] === "{") depth += 1;
        else if (code[i] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      out.push(code.slice(m.index, i + 1));
    }
    return out;
  };

  const problems = [];
  let checked = 0;
  for (const [f, code] of codeByFile) {
    if (f.startsWith("scripts/") || f.startsWith("migrations/")) continue;
    // Комментарии снимаем: упоминание `limit: 300` в пояснении («раньше здесь стояло…») —
    // не потолок в коде. Свою форму копии §5.9–§5.58 проверяют по сырому тексту, потому
    // что там ловят не число, а ПРАВИЛО; здесь ловится потолок чтения.
    const clean = codeOnly(withoutTailComments(code));
    for (const block of findBlocks(clean)) {
      for (const m of block.matchAll(/\blimit\s*:\s*([^,}\n]+)/g)) {
        checked += 1;
        const value = m[1].trim();
        if (ALLOWED_CONSTANTS.includes(value)) continue;
        const num = Number(value);
        if (Number.isFinite(num) && String(num) === value) {
          if (covered.has(num)) continue;
          const known = REGISTERED.find(([file, v]) => file === f && v === num);
          if (known) continue;
          problems.push(`${f}: потолок чтения ${num} без владельца и без причины`);
          continue;
        }
        problems.push(`${f}: потолок чтения «${value}» без владельца — число или константа должна быть названа`);
      }
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: потолок чтения из Payload — у каждого владелец или причина ` +
        `(проверено чтений: ${checked})`,
    );
  } else {
    fail("правило: потолок чтения из Payload — владелец или причина — " + problems.join("; "));
  }
}

// ── 5.60 Срок, названный человеку, — из владельца, а не руками ──────────────────────────
//
// ⚠️ Что здесь (промт КАРМАНА #1412). Правило «человеку назван срок — это то же число,
// которым считает сервер» было написано в проекте РОВНО ОДИН раз — комментарием на
// странице `/pravila`: «Все числа — из констант модулей-владельцев, не переписаны
// руками. Срок хранения в бумаге и в жизни обязан совпадать: расхождение само по себе
// нарушение». Правило было сказано, а исполнялось меньше чем в половине мест: страница
// правил и «Ваши данные» числа брали у владельцев, а девять других мест называли тот же
// срок руками — «через 30 дней вызов удалится», «Вызовы хранятся 30 дней», «сервер
// закроет её через шесть часов», «Через пять минут запись завершится сама», «за последний
// месяц», «за месяц: 12 звонков», «по 12 оценкам за год», «около месяца в сыром виде»,
// «Отметки живут 90 суток».
//
// ⚠️ Чем это грозит. Срок — это ОБЕЩАНИЕ, и оно перестаёт быть правдой молча. Владелец
// сокращает срок вызова вдвое — сервер удаляет через 15 суток, а экран по-прежнему
// обещает 30, и человек ждёт своей строки вдвое дольше, чем она живёт. И наоборот:
// владелец поднял срок, а экран обещал старый — человек пришёл за строкой раньше, чем
// она уехала. Ни один гейт этого не видел: правило было сказано, но не проверялось.
//
// ⚠️ Теперь. Сроки, которые мы называем человеку, живут у владельца
// (`lib/retention-limits.ts`; пауза лестницы напоминаний — у своей, `lib/track-idle.ts`),
// и гейт ловит САМ СЛЕД копии: в тексте, который читает человек, не должно быть срока,
// названного руками — ни цифрой («30 дней»), ни словом («шесть часов»), ни округлённо
// («за месяц»).
//
// ⚠️ Почему по числу владельца, а не «любой срок». Проверка «в тексте нет никаких
// чисел с единицей времени» ругалась бы и на пример того, что пишет посетитель
// («приехали за 10 минут»), и на окно резервных копий хостера («примерно три недели»), —
// то есть на текст, который не про наши сроки. А копия НАШЕГО срока — это ровно тот
// случай, где правка владельца превращает экран во враньё.
{
  // Владельцы сроков: список закрытый, и у каждого — причина.
  const OWNERS = [
    ["lib/retention-limits.ts", "сроки хранения, которые мы называем человеку"],
    ["lib/track-idle.ts", "пауза лестницы напоминаний — её человек читает на экране"],
  ];

  // Единица считывается из ИМЕНИ владельца: `_DAYS` — дни, `_MONTHS` — месяцы, `_HOURS` —
  // часы, `_MIN` — минуты. Число — у владельца, слово — здесь; и то и другое про одно и
  // то же правило, поэтому и проверять их надо вместе.
  const UNIT_BY_SUFFIX = {
    _DAYS: "days",
    _MONTHS: "months",
    _HOURS: "hours",
    _MIN: "minutes",
  };

  // Как единицу пишут в тексте: «дней» и «суток» — одна единица, «часа» и «часов» — одна.
  const UNIT_WORDS = {
    days: /дн(?:ей|я|ь)|сутк(?:и|ам|ах|ов)/,
    months: /месяц(?:ев|а|ь)?/,
    hours: /час(?:ов|а|ь)?/,
    minutes: /минут(?:а|ы|у)?/,
  };

  // Число словами — для копий вида «шесть часов». Словарь маленький и дополняется
  // вместе с владельцем: триста шестьдесят пять словом не пишут.
  const WORD_FOR = { 5: "пять", 6: "шесть", 12: "двенадцать", 30: "тридцать", 90: "девяносто" };

  // Пары «число — единица» собираются У ВЛАДЕЛЬЦЕВ: гейт, который держал бы свою копию
  // числа, проверял бы сам себя и не заметил бы правки числа у владельца.
  const pairs = new Map();
  for (const [file, why] of OWNERS) {
    let mod;
    try {
      mod = await import(pathToFileURL(path.join(ROOT, file)).href);
    } catch {
      fail(
        `правило: срок назван человеку — владелец ${file} не читается (${why}): ` +
          "правило нечем проверять, список владельцев гниёт",
      );
      continue;
    }
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const suffix = Object.keys(UNIT_BY_SUFFIX).find((s) => name.endsWith(s));
      if (!suffix) continue;
      const unit = UNIT_BY_SUFFIX[suffix];
      const key = `${value}|${unit}`;
      const entry = pairs.get(key) ?? { value, unit, names: [] };
      entry.names.push(`${name} (${file})`);
      pairs.set(key, entry);
    }
  }

  const problems = [];
  let checked = 0;
  for (const [file, code] of codeByFile) {
    // `scripts/` и `migrations/` исключены: гейт хранит ожидаемые значения как данные,
    // а миграции — одноразовые по существу (то же, что в §5.59).
    if (file.startsWith("scripts/") || file.startsWith("migrations/")) continue;
    // SQL-комментарии внутри DDL — тоже комментарии: «около месяца» в пояснении к схеме
    // не текст человеку.
    const clean = codeOnly(withoutTailComments(code)).replace(/--[^\n]*/g, "");
    const lines = clean.split("\n");
    lines.forEach((line, i) => {
      for (const { value, unit, names } of pairs.values()) {
        const words = UNIT_WORDS[unit].source;
        const who = names.join(", ");
        // Цифрой.
        const numRe = new RegExp(`(?<![\\w.а-яё])${value}[\\s\\u00A0]+(?:${words})`, "giu");
        let m;
        while ((m = numRe.exec(line))) {
          checked += 1;
          problems.push(
            `${file}:${i + 1}: срок назван руками — «${m[0].trim()}» (владелец: ${who})`,
          );
        }
        // Словом.
        const word = WORD_FOR[value];
        if (!word) continue;
        const wordRe = new RegExp(`(?<![\\wа-яё])${word}[\\s\\u00A0]+(?:${words})`, "giu");
        while ((m = wordRe.exec(line))) {
          checked += 1;
          problems.push(
            `${file}:${i + 1}: срок назван руками — «${m[0].trim()}» (владелец: ${who})`,
          );
        }
      }
      // Округлённо: «за месяц», «около года» — числа здесь нет, и правка срока оставила бы
      // экран враньём. «Сутки» сюда не входят: это ЕДИНИЦА, а не округлённый срок —
      // «не больше 10 всего за сутки» называет число рядом.
      //
      // ⚠️ Кириллица — своими буквами, а не `\w`: в JavaScript `\w` — это только ASCII, и
      // `\w*` после «последн» не взял бы «ий». Проверка молча пропускала бы половину
      // округлённых сроков.
      const roundRe =
        /(?:за|около|через|в\s+течение|последн[а-яё]*|прошл[а-яё]*|цел[а-яё]*)\s+(?:месяц[а-яё]*|год[а-яё]*|недел[а-яё]*|полугода|полгода)/giu;
      let round;
      while ((round = roundRe.exec(line))) {
        checked += 1;
        problems.push(`${file}:${i + 1}: срок назван округлённо — «${round[0].trim()}»`);
      }
    });
  }

  if (pairs.size === 0) {
    fail(
      "правило: срок назван человеку — у владельцев не нашлось ни одного срока: " +
        "правило проверять нечем, список владельцев гниёт",
    );
  } else if (problems.length === 0) {
    ok(
      `правило: срок назван человеку — из владельца (владельцев: ${pairs.size} пар «число — ` +
        `единица», проверено мест: ${checked})`,
    );
  } else {
    fail("правило: срок назван человеку — из владельца — " + problems.join("; "));
  }
}

// ── 5.61 Запись справочника по предложению посетителя создаётся только у владельца ─────
//
// ⚠️ Что здесь (промт КАРМАНА #1413). Правило владельца 2026-08-29 — «предложение НИКОГДА не
// публикуется само» — держалось на ОДНОМ литерале `status: "draft"` в роуте `/api/suggest`, и
// больше ничем:
//
//   • access-правило коллекции (`access.create: superadmin`) на этом пути НЕ ИСПОЛНЯЕТСЯ:
//     локальный API Payload обходит права по умолчанию (`overrideAccess = true` в
//     `node_modules/payload/dist/collections/operations/local/create.js`), а правило вызывается
//     только при `overrideAccess: false`
//     (`node_modules/payload/dist/collections/operations/create.js`: `if (!overrideAccess) …`);
//   • `defaultValue: "draft"` у поля статуса не срабатывает — статус передан явно;
//   • access-правило ЧТЕНИЯ держит черновик невидимым для анонима, но публикацию не запрещает.
//
// Итог: правило было сказано, а исполнялось в одной строке, которую можно переписать, — и ни
// сборка, ни CI этого не видели.
//
// ⚠️ Теперь. Статус черновика ставит владелец правила (`createSuggestedEntry`,
// `lib/entry-edits.ts`), и подсунуть его нельзя: у данных предложения поля `status` нет.
//
// ⚠️ Почему проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39 и §5.60):
// список адресов закрытый — значит копия правила в другом месте прошла бы молча. Создать
// запись справочника можно откуда угодно, и «список известных мест» ничего не гарантирует.
{
  // Владелец правила — единственное место, где анонимное предложение создаёт запись.
  const OWNER = "lib/entry-edits.ts";
  // Сид (`payload.config.ts`) — второе и последнее место: он завёл партию «ищем» с явным
  // `status: "published"` (решение владельца 2026-10-07). Это решение владельца, а не путь
  // посетителя, и ломать его здесь нельзя.
  const SEED = "payload.config.ts";
  const ALLOWED = new Set([OWNER, SEED]);

  // `payload.create` с коллекцией `entries`.
  //
  // ⚠️ Почему не «окно в 600 символов». Окно ловило бы ЛОЖНОЕ срабатывание: у сида сначала
  // идёт `payload.create` для `users`, а строкой ниже — для `entries`, и «в любом месте
  // окна» нашло бы коллекцию чужого вызова. Хуже того, такое окно СЪЕДАЕТ текст: реальное
  // создание записи следом могло бы не попасть в результат вовсе — то есть гейт молчал бы
  // ровно там, где надо кричать. Поэтому: у каждого вызова берётся ПЕРВАЯ `collection:` после
  // него — это и есть коллекция этого вызова.
  const CREATE_CALL = /payload\.create\(/g;
  const COLLECTION_OF = /collection:\s*["']([^"']+)["']/;

  const problems = [];
  let found = 0;
  for (const [file, code] of codeByFile) {
    // `scripts/` и `migrations/` исключены: гейт хранит ожидаемые значения как данные, а
    // миграции — одноразовые по существу (то же, что в §5.59 и §5.60).
    if (file.startsWith("scripts/") || file.startsWith("migrations/")) continue;
    for (const m of code.matchAll(CREATE_CALL)) {
      const col = COLLECTION_OF.exec(code.slice(m.index, m.index + 400));
      if (!col || col[1] !== "entries") continue;
      found += 1;
      if (ALLOWED.has(file)) continue;
      problems.push(
        `${file}: запись справочника создаётся вне владельца (${OWNER}) — правило «предложение ` +
          `не публикуется само» исполняется здесь в обход владельца`,
      );
    }
  }

  // Владелец обязан быть: иначе проверка выше проверяет пустоту.
  const ownerCode = codeByFile.get(OWNER) ?? "";
  if (!/payload\.create\(\{/.test(ownerCode)) {
    problems.push(`${OWNER}: владелец не создаёт запись — правило проверять нечем`);
  }
  // Статус черновика — у владельца, и он черновик.
  if (!/status:\s*SUGGESTION_STATUS/.test(ownerCode)) {
    problems.push(`${OWNER}: владелец не ставит статус из SUGGESTION_STATUS — правило разъехалось`);
  }

  // Роут не упоминает статус записи вовсе: подсунуть его оттуда нельзя (тип не даёт, а
  // гейт не даёт даже текстом).
  const SUGGEST_ROUTE = "app/(app)/api/suggest/route.ts";
  const routeCode = codeByFile.get(SUGGEST_ROUTE) ?? "";
  if (routeCode === "") {
    problems.push(`${SUGGEST_ROUTE}: роут не найден — правило проверять нечем`);
  } else {
    if (/status\s*:/.test(routeCode)) {
      problems.push(`${SUGGEST_ROUTE}: роут упоминает статус записи — статус ставит владелец`);
    }
    if (!/createSuggestedEntry\(/.test(routeCode)) {
      problems.push(`${SUGGEST_ROUTE}: роут не зовёт владельца правила`);
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: запись по предложению посетителя создаётся только у владельца (${OWNER}) — ` +
        `мест создания записи: ${found}, все разрешённые`,
    );
  } else {
    fail("правило: запись по предложению посетителя создаётся только у владельца — " + problems.join("; "));
  }
}

// ── 5.62 Advisory-замок: способ взять — один владелец, ключ — у своего модуля ───────────
//
// ⚠️ Что здесь (промт КАРМАНА #1433). Правило «замок берётся ПОД КЛЮЧОМ ПРАВИЛА, и гейт держит
// ТОТ ЖЕ ключ, что и модуль» было написано в коде ЧЕТЫРЕ раза — комментарием у ключа в
// `lib/ratings.ts` (`workerLockKey`), `lib/market.ts` (`claimLockKey`), `lib/karma.ts`
// (`karmaLockKey`), `lib/entry-edits.ts` (`entryEditLockKey`) — а исполнено было в трёх из них
// плюс ещё в одном, где ключа не было ВОВСЕ:
//
//   • `lib/comments.ts` брал замок по голому `ref.toString("hex")` прямо в запросе: ключа как
//     ПРАВИЛА не было, и взять его гейту было нечем — он доказывал для комментариев только
//     «гонка не проявилась» (окно widened), а не «замок тот же, что и у модуля». То есть в
//     ПЯТОМ месте правило было нарушено, и гейт этого не видел;
//   • сам способ взять замок (`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`) был
//     написан в ШЕСТИ файлах, а в `lib/track-maintenance.ts` — ещё и ДРУГОЙ формой
//     (`pg_advisory_xact_lock($1, $2)`, пара целых). То есть правка одной копии ничего не
//     сказала бы остальным — ровно тот класс, который линза называет «правка в одном месте
//     ничего не скажет остальным, а по diff'у это не видно». И разъезд был уже: в регламенте
//     стоял когда-то замок уровня СЕССИИ, его отпускали вручную, — а он удерживался на
//     соединении, которое после прогона возвращается в пул (разбор промта КАРМАНА #501).
//
// ⚠️ Теперь. Способ взять замок — у владельца (`lib/advisory-lock.ts`), а ключ остаётся
// ИМЕНОВАННОЙ функцией у своего модуля: у каждого правила ключ свой (`claim:<id>`,
// `worker:<id>`, `karma:<id>:<номер>:<устройство>`, `entry-edit:<id>`, псевдоним устройства у
// комментариев), и именно её берёт гейт — «тот же ключ, что и модуль».
//
// ⚠️ Почему проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.59,
// §5.60 и §5.61): список адресов закрытый — значит копия правила в другом месте прошла бы
// молча. Замок можно взять откуда угодно, и «список известных мест» ничего не гарантирует.
{
  const OWNER = "lib/advisory-lock.ts";
  const problems = [];

  // 1. Способ взять замок — один владелец. Копия ищется по ВСЕМ файлам продукта И по гейтам.
  //
  // ⚠️ `scripts/` больше НЕ исключён (промт КАРМАНА #1452). Раньше исключение стояло с
  // обоснованием «гейт держит замок САМ, чтобы доказать правило, — это его работа, а не копия
  // правила продукта». Обоснование было неверным: гейт МОЖЕТ взять замок у владельца
  // (`takeAdvisoryLock`/`takeAdvisoryLockById` — оба берут соединение снаружи), и только так он
  // доказывает «тот же замок, что у модуля», а не «какой-то замок».
  //
  // Чем это обернулось. Копия в гейте была — шесть мест, — и одна из них держала СЕССИОННЫЙ
  // замок с ручным отпусканием: ровно та форма, которую владелец объявляет смертельной
  // («замок уровня сессии… утечь в пул может»). Гейт, который проверяет, что продукт не вернулся
  // к сессионному замку, сам держал сессионный — и потому не мог поймать эту регрессию.
  // Теперь копий нет, и зона, где они жили, под проверкой.
  //
  // ⚠️ `migrations/` исключены: миграции — одноразовые по существу (то же, что в §5.59 и
  // §5.60), и сессионный замок в миграции означал бы «освободить вручную», а не «умрёт с
  // транзакцией».
  const hands = [];
  for (const [file, code] of codeByFile) {
    if (file.startsWith("migrations/")) continue;
    if (/pg_advisory/.test(withoutTailComments(code))) hands.push(file);
  }
  if (hands.length === 1 && hands[0] === OWNER) {
    ok(`правило: advisory-замок — способ взять один (${OWNER}), копий нет`);
  } else {
    problems.push(
      `способ взять advisory-замок написан руками в: ${hands.join(", ") || "нигде"} — ` +
        `взять замок можно только у владельца (${OWNER})`,
    );
  }

  // 1a. Гейт берёт замок у владельца — иначе он доказывает не то, что заявляет.
  //
  // ⚠️ Почему это отдельное утверждение, а не следствие пункта 1. Пункт 1 ловит КОПИЮ SQL.
  // А гейт может взять замок у владельца и при этом... не взять (забыть) — и тогда он не
  // доказывает ничего, а зелёным остаётся. Значит, гейт обязан ВЫЗЫВАТЬ владельца, и это
  // проверяется отдельно: функция взята у владельца и в гейте есть её вызов.
  //
  // ⚠️ Почему важно именно «у владельца», а не «какая-то блокировка». Гейт держит замок на
  // ОТДЕЛЬНОМ соединении и ждёт, что операция модуля встанет. Если гейт держит СВОЙ замок
  // (свой SQL, свой уровень, свой хеш), то он доказывает «какая-то блокировка стоит», а не
  // «замок владельца стоит». А это разные вещи: смена формы замка у владельца (уровень сессии
  // вместо транзакции — форма, которую владелец называет смертельной) оставила бы гейт зелёным.
  const GATE = "scripts/check-track.mjs";
  const gateCode = codeByFile.get(GATE) ?? "";
  if (gateCode === "") {
    problems.push(`${GATE}: гейт не найден — правило проверять нечем`);
  } else {
    if (!/advisory-lock\.ts/.test(gateCode)) {
      problems.push(
        `${GATE}: не берёт канонический advisory-замок (${OWNER}) — гейт доказал бы «какой-то ` +
          `замок», а не «замок владельца»`,
      );
    }
    if (!/takeAdvisoryLock(?:ById)?\s*\(/.test(gateCode)) {
      problems.push(`${GATE}: не зовёт владельца замка (${OWNER}) — гейт ничего не доказывает`);
    }
  }

  // 2. Владелец обязан быть, и обе формы — у него: иначе проверка выше проверяет пустоту.
  const ownerCode = codeByFile.get(OWNER) ?? "";
  if (ownerCode === "") {
    problems.push(`${OWNER}: владелец не найден — правило проверять нечем`);
  } else {
    if (!/pg_advisory_xact_lock\(hashtextextended/.test(ownerCode)) {
      problems.push(`${OWNER}: у владельца нет замка по строковому ключу`);
    }
    if (!/pg_advisory_xact_lock\(\$1, \$2\)/.test(ownerCode)) {
      problems.push(`${OWNER}: у владельца нет замка по паре целых (класс и номер)`);
    }
  }

  // 3. Ключ замка — ИМЕНОВАННАЯ функция своего модуля, и она экспортирована: гейт держит
  //    тот же ключ, что и модуль, а взять ключ можно только из самого модуля.
  //
  // ⚠️ Аргументы вызова режутся по скобкам, а не по запятой: запятая внутри скобок (например
  // в вызове ключа) — это другой уровень вложенности, и наивное деление дало бы «аргумент» из
  // середины ключа.
  //
  // ⚠️ Ключ может быть написан С ИМЕНЕМ МОДУЛЯ перед ним: гейт берёт ключ у модуля
  // пространством (`market.claimLockKey(9)`), а модуль — у себя (`claimLockKey(entryId)`).
  // Имя — ПОСЛЕДНЯЯ часть после точки, а экспортировано оно должно быть там, откуда его
  // берут: свой ключ — у своего модуля, чужой — у того модуля, чьё имя стоит перед точкой.
  //
  // ⚠️ `scripts/` больше не исключён (промт КАРМАНА #1452): гейт — не «потребитель мимо
  // правила», а его проверка, и он обязан брать ключ у модуля так же, как модуль берёт его у
  // себя. Иначе гейт держит «какой-то ключ» и доказывает не то, что заявляет.
  const callArgs = (code, index) => {
    const open = code.indexOf("(", index);
    const args = [];
    let depth = 0;
    let cur = "";
    for (let i = open; i < code.length; i++) {
      const ch = code[i];
      if (ch === "(" || ch === "[" || ch === "{") {
        depth += 1;
        if (depth === 1) continue;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth -= 1;
        if (depth === 0) {
          args.push(cur);
          return args;
        }
      } else if (ch === "," && depth === 1) {
        args.push(cur);
        cur = "";
        continue;
      }
      cur += ch;
    }
    return args;
  };

  // Экспортировано ли имя — и в каких файлах. Ищется по ВСЕМ файлам: ключ может лежать в
  // другом модуле, чем вызов (гейт берёт ключ у модуля пространством).
  const exportedIn = (name, kind) => {
    const re =
      kind === "const"
        ? new RegExp(`export\\s+const\\s+${name}\\b`)
        : new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`);
    return [...codeByFile.keys()].filter((f) => re.test(codeByFile.get(f) ?? ""));
  };

  const LOCK_CALL = /(?<![A-Za-z0-9_$])takeAdvisoryLock(?:ById)?\s*\(/g;
  let calls = 0;
  for (const [file, code] of codeByFile) {
    // Владелец — он и ДЕРЖИТ замок, а не берёт его ключ.
    if (file === OWNER) continue;
    if (file.startsWith("migrations/")) continue;
    for (const m of code.matchAll(LOCK_CALL)) {
      calls += 1;
      const args = callArgs(code, m.index);
      const key = (args[1] ?? "").trim();
      const isById = m[0].includes("ById");
      if (isById) {
        // Класс замка — ИМЯ, а не число руками: класс поездок один на продукт.
        const cls = /^(?:([A-Za-z_$][\w$]*)\.)?([A-Z][A-Z0-9_]*)$/.exec(key);
        if (!cls) {
          problems.push(
            `${file}: класс advisory-замка написан не именем (${key.replace(/\s+/g, " ").slice(0, 40)}) — ` +
              `класс должен быть назван константой своего модуля`,
          );
          continue;
        }
        const constName = cls[2];
        const where = exportedIn(constName, "const");
        if (where.length === 0) {
          problems.push(`${file}: константа класса замка ${constName} не экспортирована — гейт не сможет её взять`);
        } else if (!cls[1] && !where.includes(file)) {
          problems.push(
            `${file}: константа класса замка ${constName} не экспортирована из этого файла — ` +
              `гейт не сможет её взять`,
          );
        }
        continue;
      }
      const named = /^(?:([A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\s*\(/.exec(key);
      if (!named) {
        problems.push(
          `${file}: ключ advisory-замка написан руками (${key.replace(/\s+/g, " ").slice(0, 40)}) — ` +
            `ключ должен быть именованной функцией своего модуля`,
        );
        continue;
      }
      const fnName = named[2];
      if (!fnName.endsWith("LockKey")) {
        problems.push(`${file}: ключ advisory-замка берётся не из функции ключа (${fnName})`);
        continue;
      }
      const where = exportedIn(fnName, "fn");
      if (where.length === 0) {
        problems.push(
          `${file}: функция ключа ${fnName} не экспортирована — гейт не сможет взять тот же ключ, ` +
            `что и модуль`,
        );
      } else if (!named[1] && !where.includes(file)) {
        problems.push(
          `${file}: функция ключа ${fnName} не экспортирована из этого файла — гейт не сможет взять ` +
            `тот же ключ, что и модуль`,
        );
      }
    }
  }

  // 4. Потребители — модули, которые берут замок. Список закрытый, но он говорит лишь о том,
  //    что владельца ЗАБЫТЬ НЕЛЬЗЯ: правило проверяется по ВСЕМ файлам выше, а список — о том,
  //    что модуль, взявший замок сегодня, не перестал брать его завтра.
  const CONSUMERS = [
    "lib/comments.ts",
    "lib/entry-edits.ts",
    "lib/karma.ts",
    "lib/market.ts",
    "lib/ratings.ts",
    "lib/track-maintenance.ts",
  ];
  for (const file of CONSUMERS) {
    const code = codeByFile.get(file) ?? "";
    if (!/from "\.\/advisory-lock\.ts"/.test(code)) {
      problems.push(`${file}: не берёт канонический advisory-замок — способ взять живёт в ${OWNER}`);
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: advisory-замок — способ взять один (${OWNER}), ключи — именованные функции ` +
        `своих модулей (вызовов: ${calls})`,
    );
  } else {
    fail("правило: advisory-замок — " + problems.join("; "));
  }
}

// ── 5.63 Слова об исходах кабинета — у владельца контракта ответа ───────────────────────
//
// ⚠️ Что здесь (промт КАРМАНА #1440). Форма ответа `/api/cabinet` появилась в нитке #1418
// (она закрыла копию формы в браузере), но СЛОВА об исходе остались у двух потребителей:
// `EDIT_SAID` — в `components/CabinetStaff.tsx`, `DEMAND_SAID` — в `components/CabinetComments.tsx`.
// А сами исходы были объявлены как ОБЪЕДИНЕНИЕ двух РАЗНЫХ наборов (`CabinetResult`).
//
// ⚠️ Чем это грозит. Оба словаря были `Record<string, string>` — то есть ничем не связанные с
// наборами исходов. Новое значение у владельца исходов (`ApproveResult`, `lib/entry-edits.ts`;
// `DemandResult`, `lib/comments.ts`) НЕ ломало сборку — а браузер рисовал запасное слово
// («добавлено в карточку» / «принято»), то есть УТВЕРЖДАЛ, что действие выполнено. И наборы
// пересекались в типах: `CabinetResult` разрешал положить в ответ ПРИЁМКИ исход ТРЕБОВАНИЯ.
// Ровно тот класс, что линза называет «правка в одном месте ничего не скажет остальным».
//
// ⚠️ Теперь. Наборы РАЗДЕЛЕНЫ (`EditResult`, `DemandOutcome`), слова — у владельца контракта
// (`lib/cabinet-answer.ts`), и словари ПОЛНЫ по типам: новое значение у владельца исходов
// ломает СБОРКУ (`typecheck` — шаг CI), а не тишину.
//
// ⚠️ Почему проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.59,
// §5.60, §5.61 и §5.62): список адресов закрытый — значит копия правила в другом месте прошла бы
// молча. Словарь можно завести где угодно, и «список известных мест» ничего не гарантирует.
{
  const OWNER = "lib/cabinet-answer.ts";
  const ROUTE = "app/(app)/api/cabinet/route.ts";
  const problems = [];

  // 1. Словари и слова — определены ровно один раз, у владельца.
  //
  // ⚠️ Ищутся и ЭКСПОРТИРУЕМЫЕ, и ЛОКАЛЬНЫЕ определения: локальная копия словаря в
  // потребителе — самая частая форма копии, и «экспорт» её не спасает (то же, что в §5.4).
  for (const name of ["EDIT_SAID", "DEMAND_SAID", "editSaid", "demandSaid"]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(name).test(code))
      .map(([f]) => f);
    if (defined.length !== 1 || defined[0] !== OWNER) {
      problems.push(
        `«${name}» определено в: ${defined.join(", ") || "нигде"} — слова об исходах живут у ${OWNER}`,
      );
    }
  }

  // 2. Наборы исходов объявлены один раз — у владельца.
  //
  // ⚠️ `defOf` ловит только функции, константы и классы, а `type` — нет: набор исходов
  // объявляется словом `type`, и без отдельной проверки второй набор в другом файле прошёл бы
  // молча.
  for (const name of ["EditResult", "DemandOutcome"]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => new RegExp(`^\\s*(?:export\\s+)?type\\s+${name}\\b`, "m").test(code))
      .map(([f]) => f);
    if (defined.length !== 1 || defined[0] !== OWNER) {
      problems.push(
        `набор исходов «${name}» объявлен в: ${defined.join(", ") || "нигде"} — он у ${OWNER}`,
      );
    }
  }

  const ownerCode = codeByFile.get(OWNER) ?? "";
  if (ownerCode === "") {
    problems.push(`${OWNER}: владелец не найден — правило проверять нечем`);
  } else {
    // 3. Слов об исходах — нигде больше: копия словаря разъехалась бы молча.
    //
    // ⚠️ Слова берутся ИЗ СЛОВАРЕЙ владельца, а не списком в гейте: новое слово, добавленное
    // владельцем, проверяется автоматически, и список в гейте не может с ним разойтись.
    //
    // ⚠️ Ищется КАВЫЧКАМИ, а не подстрокой: «возвращён» — часть слова «возвращён
    // персоналом» (состояние комментария), и поиск подстрокой ругался бы на соседнее
    // правило. Кавычка отличает «слово об исходе» от «слова, в которое это слово входит».
    const words = [];
    for (const m of ownerCode.matchAll(
      /const\s+[A-Z][A-Z0-9_]*_SAID\b[^=]*=\s*(\{[\s\S]*?\n\}|"[^"]*")/g,
    )) {
      const chunk = m[1];
      if (chunk.startsWith("{")) {
        for (const w of chunk.matchAll(/:\s*"([^"]+)"/g)) words.push(w[1]);
      } else {
        words.push(chunk.slice(1, -1));
      }
    }
    if (words.length === 0) {
      problems.push(`${OWNER}: слова об исходах не найдены — проверять нечем`);
    }
    for (const word of words) {
      const quoted = `"${word}"`;
      for (const [file, code] of codeByFile) {
        if (file === OWNER) continue;
        // ⚠️ `scripts/` и `migrations/` исключены: гейт хранит ожидаемые значения как данные,
        // и миграции — одноразовые по существу (то же, что в §5.59, §5.60 и §5.62).
        if (file.startsWith("scripts/") || file.startsWith("migrations/")) continue;
        if (code.includes(quoted)) {
          problems.push(
            `${file}: слово об исходе «${word}» написано ещё раз — слова об исходах живут у ${OWNER}`,
          );
        }
      }
    }

    // 4. Общая форма ответа НЕ содержит поля `result`: иначе в неё снова вернётся объединение
    //    двух наборов, и сервер снова сможет положить в ответ приёмки исход требования.
    //
    // ⚠️ Объединение типов TypeScript этого не ловит: `CabinetResult` был законным полем общей
    // формы, пока словари у потребителей были `Record<string, string>`.
    const common = /export type CabinetAnswer\s*=\s*\{([\s\S]*?)\n\}/.exec(ownerCode);
    if (!common) {
      problems.push(`${OWNER}: не найдена общая форма ответа CabinetAnswer`);
    } else if (/\bresult\b/.test(common[1])) {
      problems.push(
        `${OWNER}: в общей форме ответа снова есть поле result — исходы у трёх действий РАЗНЫЕ, ` +
          `и общая форма разрешает положить чужой исход`,
      );
    }

    // 5. Узкие формы есть — и они у владельца.
    for (const name of ["EditAnswer", "DemandAnswer"]) {
      if (!new RegExp(`export type ${name}\\b`).test(ownerCode)) {
        problems.push(`${OWNER}: нет узкой формы ${name} — исход без своего набора не выразить`);
      }
    }
  }

  // 6. Потребители берут слова у владельца: кто зовёт `editSaid`/`demandSaid`/`claimSaid`/
  //    `commentSaid` — тот импортирует их из модуля-владельца.
  //
  // ⚠️ Список потребителей закрытый, но он говорит лишь о том, что владельца ЗАБЫТЬ НЕЛЬЗЯ:
  // проверка идёт по ВСЕМ файлам, а список — о том, что потребитель, взявший слово сегодня, не
  // перестал брать его завтра.
  let users = 0;
  for (const [file, code] of codeByFile) {
    if (file === OWNER) continue;
    const uses = /\b(editSaid|demandSaid|claimSaid|commentSaid)\s*\(/.test(code);
    if (!uses) continue;
    users += 1;
    if (!/from\s+["'][^"']*cabinet-answer(?:\.[cm]?[jt]sx?)?["']/.test(code)) {
      problems.push(
        `${file}: слово об исходе берётся не у владельца — слова об исходах живут в ${OWNER}`,
      );
    }
  }

  // 7. Роут собирает ответы с исходом через УЗКИЕ формы: общая форма исхода не несёт.
  //
  // ⚠️ `answer(` проверяется с запретом буквы перед: иначе под него попали бы `editAnswer(` и
  // `demandAnswer(` — то есть проверка прошла бы наоборот, чем должна.
  //
  // ⚠️ И `toJson(` — общий помощник, который кладёт тело в JSON: звать его с телом руками
  // нельзя, иначе минует узкую форму (и гейт §5.52 требует, чтобы место, где тело кладётся
  // в JSON, было одно).
  const routeCode = codeByFile.get(ROUTE) ?? "";
  if (routeCode === "") {
    problems.push(`${ROUTE}: роут кабинета не найден — ответы с исходом проверять нечем`);
  } else {
    if (/(?<![A-Za-z0-9_$])answer\(\{[^}]*\bresult\b/.test(routeCode)) {
      problems.push(
        `${ROUTE}: ответ с исходом собран общей формой — у приёмки и у требования формы свои`,
      );
    }
    if (/(?<![A-Za-z0-9_$])toJson\(\s*\{/.test(routeCode)) {
      problems.push(
        `${ROUTE}: тело ответа собрано мимо формы (общим помощником) — у каждой формы свой помощник`,
      );
    }
    for (const builder of ["editAnswer", "demandAnswer"]) {
      if (!new RegExp(`\\b${builder}\\(\\{`).test(routeCode)) {
        problems.push(`${ROUTE}: нет ответа через ${builder} — исход уходит в браузер без формы`);
      }
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: слова об исходах кабинета — у владельца (${OWNER}), наборы исходов разведены, ` +
        `потребителей: ${users}`,
    );
  } else {
    fail("правило: слова об исходах кабинета — " + problems.join("; "));
  }
}

// ── 5.64 Подписи категорий: одна копия в продукте ──────────────────────────────────────
//
// ⚠️ Что было (промт КАРМАНА #1456). Подписи категорий живут у владельца
// `lib/category-labels.ts` (`CATEGORY_LABELS`), и §5.23 проверяет, что берут их ТОЛЬКО оттуда —
// один путь импорта. Но в `collections/Entries.ts` лежала ВТОРАЯ копия правила: список опций
// выпадающего списка категории, написанный руками, — семь строк `{ label: "Такси",
// value: "taxi" }`.
//
// ⚠️ Чем это грозит. Правка владельца до коллекции НЕ доходит: подпись у владельца поменяли —
// а в админке у категории осталась старая, и на витрине — новая. Одно правило читалось в двух
// местах, и разъезд был бы МОЛЧАЛИВЫМ: это просто строки, ни типы, ни сборка его не видят.
// Глазами по diff'у такая копия видна хуже всего.
//
// ⚠️ Почему §5.23 это не увидел. Правило «у правила один путь импорта» проверяет ПУТЬ, по
// которому правило берут. Текстовая копия пути не имеет: её ниоткуда не импортируют, и ниоткуда
// она не вытекает — она просто написана рядом. Правило, которое такую копию не ищет, выглядит
// работающим — а это ровно тот случай, когда гейт обязан краснеть.
//
// ⚠️ Значения берутся У ВЛАДЕЛЬЦА, а не списком в гейте: новая категория с новой подписью
// проверяется сама, и список в гейте не может с ней разойтись (то же, что в §5.63 со словами
// об исходах).
{
  const OWNER = "lib/category-labels.ts";
  const COLLECTION = "collections/Entries.ts";
  const problems = [];

  const ownerCode = codeByFile.get(OWNER) ?? "";
  // ⚠️ Словарь разбирается по СОДЕРЖИМОМУ, а не по регулярке «на всё подряд»: иначе подпись
  // искалась бы по любой строке вида `ключ: "значение"` — и в словаре, и в комментарии.
  const dict = /export const CATEGORY_LABELS[^=]*=\s*\{([\s\S]*?)\n\}/.exec(ownerCode);
  if (!dict) {
    problems.push(`${OWNER}: словарь подписей категорий не найден — проверять нечем`);
  } else {
    const labels = [...dict[1].matchAll(/(\w+)\s*:\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]);
    if (labels.length === 0) {
      problems.push(`${OWNER}: в словаре подписей категорий нет ни одной пары — проверять нечем`);
    }

    // 1. Подпись написана руками где-то ещё — молчаливый разъезд.
    //
    // ⚠️ Ищутся ОБЕ кавычки: копия могла прийти из редактора с одинарными.
    // ⚠️ Хвостовые комментарии снимаются: объяснение «здесь была копия подписи» — не копия.
    for (const [key, label] of labels) {
      for (const [file, code] of codeByFile) {
        if (file === OWNER) continue;
        const text = withoutTailComments(code);
        for (const quote of ['"', "'"]) {
          if (text.includes(`${quote}${label}${quote}`)) {
            problems.push(
              `${file}: подпись категории «${label}» (${key}) написана ещё раз — подписи живут у ${OWNER}`,
            );
          }
        }
      }
    }

    // 2. Опции категории перечислены руками — список опций живёт у владельцев.
    //
    // ⚠️ Проверяется не слово, а САМ ФАКТ «опция категории написана руками»: копия с
    // переставленными полями (`{ value: "taxi", label: "Такси" }`) и копия с подписью,
    // написанной не так, как у владельца, — одно и то же нарушение.
    const values = labels.map(([key]) => key).join("|");
    for (const [file, code] of codeByFile) {
      if (file === OWNER) continue;
      const text = withoutTailComments(code);
      const optionRe = new RegExp(
        `\\{\\s*(?:label\\s*:\\s*"[^"]*"\\s*,\\s*value\\s*:\\s*"(?:${values})"` +
          `|value\\s*:\\s*"(?:${values})"\\s*,\\s*label\\s*:\\s*"[^"]*")\\s*\\}`,
        "g",
      );
      for (const m of text.matchAll(optionRe)) {
        problems.push(
          `${file}: опция категории написана руками (${m[0].replace(/\s+/g, " ")}) — опции берутся у ${OWNER}`,
        );
      }
    }
  }

  // 3. Коллекция справочника берёт подписи у владельца.
  //
  // ⚠️ Без этого пункта проверка была бы «пустой»: подписи в коллекции не нужны, пока
  // коллекция их не берёт. Список опций — то самое место, где подпись становится видна
  // человеку, и он обязан быть собран из владельца.
  const collectionCode = codeByFile.get(COLLECTION) ?? "";
  if (collectionCode === "") {
    problems.push(`${COLLECTION}: коллекция справочника не найдена — откуда берутся опции, проверять нечем`);
  } else if (!/from\s+["'][^"']*category-labels(?:\.[cm]?[jt]sx?)?["']/.test(collectionCode)) {
    problems.push(`${COLLECTION}: подписи категорий не берутся у владельца — они живут в ${OWNER}`);
  }

  if (problems.length === 0) {
    ok(
      `правило: подписи категорий — одна копия в продукте (владелец ${OWNER}), ` +
        `опции категории не перечисляются руками`,
    );
  } else {
    fail("правило: подписи категорий — " + problems.join("; "));
  }
}

// ── 5.65 Причина отказа: форма и сборка — по одному владельцу ───────────────────────────
//
// ⚠️ Что было (промт КАРМАНА #1477). У отказа две половины: ТЕЛО (`RefusalAnswer`,
// `lib/answer.ts` — §5.51) и КОД ОТВЕТА. Тело было заведено и введено в гейт, а вот форма
// «отказ = код ответа + слова» жила в ТРЁХ модулях отдельно:
//
//   • `lib/share-answer.ts` — `ShareRefusalAnswer`;
//   • `lib/chat-answer.ts` — `ChatRefusalAnswer`;
//   • `lib/track-answer.ts` — `TrackRefusalAnswer`.
//
// Три одинаковых объявления одного и того же. Хуже всего то, что модули ПЕРЕКРЕСТНО ссылаются
// на содержимое чужих: переписка берёт слово «поездки нет» у владельца поездки
// (`TRIP_NOT_FOUND`) и слово «отозвали» у владельца ссылки (`SHARE_REVOKED`) — то есть
// СОДЕРЖИМОЕ у них уже одно, а ФОРМА у каждого своя. Правка формы в одном месте разошлась бы
// с формой в другом ТИХО: типы у них совпадали структурно, и TypeScript такой разъезд не
// видит.
//
// ⚠️ И второе: HTTP-ответ по причине собирался РУКАМИ в десяти местах —
// `refusal(reason.text, reason.status, headers)`. То есть правило «код ответа берётся у
// владельца причины» было написано в десяти роутах и ни разу в одном. А у сборщика
// `refusal` есть умолчание `status = 400` — то есть код, который владелец причины назвал,
// можно забыть, и человек получит 400 вместо 410. Слова те же, а код другой, и по коду
// браузер отличает «отозвали» от «не найдено».
//
// ⚠️ Почему §5.51 это не увидел. Он следит за ТЕЛОМ отказа (поле `error`) и за тем, чтобы
// HTTP-ответ собирался сборщиком. Но «причина отказа» — это другое правило: у неё есть ещё
// код ответа, и она живёт в других модулях.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.54):
// список потребителей не закрытый — завтра появится новый. `scripts/` исключён: гейт хранит
// ожидаемые значения как данные (то же, что в §5.50, §5.51, §5.53 и §5.54).
{
  const FORM_OWNER = "lib/answer.ts";
  const HTTP_OWNER = "lib/refusal.ts";
  const REASON_OWNERS = [
    "lib/share-answer.ts",
    "lib/chat-answer.ts",
    "lib/track-answer.ts",
  ];
  const problems = [];

  // 1. Форма причины объявлена РОВНО ОДИН раз — у владельца.
  //
  // ⚠️ Ищется по СОДЕРЖИМОМУ объявления, а не по имени: копия могла прийти под другим
  // именем (`RefusalReason` / `ShareRefusalAnswer` / …), и гейт, который знал бы только одно
  // имя, пропустил бы её. Полей должно быть ровно два — код ответа и слова.
  const declRe = /(?:type|interface)\s+(\w+)\s*(?:=\s*)?\{([^}]*)\}/g;
  const declared = [];
  for (const [file, code] of codeByFile) {
    if (file.startsWith("scripts/")) continue;
    for (const m of code.matchAll(declRe)) {
      const body = m[2];
      if (/\bstatus\s*:\s*number\b/.test(body) && /\btext\s*:\s*string\b/.test(body)) {
        declared.push(`${file} (${m[1]})`);
      }
    }
  }
  if (declared.length === 0) {
    problems.push(`форма причины отказа не объявлена нигде — список гниёт`);
  } else if (declared.length > 1 || !declared[0].startsWith(`${FORM_OWNER} (`)) {
    problems.push(
      `форма причины отказа объявлена в ${declared.join(", ")} — она должна быть ровно одна и у владельца (${FORM_OWNER})`,
    );
  }

  // 2. Владельцы причин берут форму у владельца — и не заводят свою.
  //
  // ⚠️ Проверяется не только «владелец на месте», но и то, что форма НЕ объявлена рядом:
  // локальный `type` с теми же двумя полями — это ровно та копия, которую ищем.
  for (const f of REASON_OWNERS) {
    const code = codeByFile.get(f);
    if (code === undefined) {
      problems.push(`${f}: владелец причины отказа исчез — список гниёт`);
      continue;
    }
    if (!/from\s+["'][^"']*answer(?:\.[cm]?[jt]sx?)?["']/.test(code)) {
      problems.push(`${f}: форма причины отказа не берётся у владельца (${FORM_OWNER})`);
    }
    if (!/\bRefusalReason\b/.test(code)) {
      problems.push(`${f}: имя формы причины отказа не взято у владельца (RefusalReason, ${FORM_OWNER})`);
    }
  }

  // 3. Сборщик ответа по причине — один, у владельца транспорта.
  const collector = [...codeByFile.entries()]
    .filter(([, code]) => defOf("refusalOf").test(code))
    .map(([f]) => f);
  if (collector.length === 0) {
    problems.push(`${HTTP_OWNER}: сборщик ответа по причине («refusalOf») не объявлен нигде — список гниёт`);
  } else if (collector.length > 1 || collector[0] !== HTTP_OWNER) {
    problems.push(
      `сборщик ответа по причине объявлен в ${collector.join(", ")} — он должен быть ровно один и у владельца (${HTTP_OWNER})`,
    );
  }

  // 4. Причина распаковывается РУКАМИ — нигде, кроме владельца сборщика.
  //
  // ⚠️ Игла — по ВЫЗОВУ, где первым аргументом идёт ПОЛЕ причины (`x.text`), а не по слову
  // `status`: `status` встречается и в других местах (статус заявки, код ответа, переданный
  // числом), и это ДРУГИЕ правила.
  //
  // ⚠️ Ловится и ЗАБЫТЫЙ КОД, а не только распаковка: `refusal(reason.text)` — это ровно тот
  // отказ, у которого код ответа молча съехал на умолчание `400`. Именно его сборщик
  // `refusalOf` делает невозможным — и именно его гейт не должен пропускать.
  //
  // ⚠️ Владелец исключён: у него `refusalOf` и есть то самое место, где пара собирается в
  // ответ, — это не копия, а единственный сборщик.
  const unpacked = [];
  for (const [f, code] of codeByFile) {
    if (f === HTTP_OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    if (/\b(?:refusal|bad)\s*\(\s*[A-Za-z_$][\w$.]*\.text\b/.test(code)) {
      unpacked.push(f);
    }
  }
  if (unpacked.length > 0) {
    problems.push(
      `${unpacked.join(", ")}: причина отказа распакована руками — код и слова берутся у владельца причины, а ответ собирает ${HTTP_OWNER}`,
    );
  }

  // 5. Потребитель причины зовёт сборщик.
  //
  // ⚠️ Список потребителей не закрытый: ищется по ВСЕМ файлам тот, кто берёт причину у её
  // владельца, — и такой обязан звать `refusalOf`. Иначе он соберёт ответ-отказ сам, и
  // код ответа уедет от кода, названного владельцем причины.
  const reasonConsumers = [...codeByFile.entries()].filter(([f, code]) => {
    if (f.startsWith("scripts/")) return false;
    return /import\s+\{[^}]*\b(?:shareRefusal|shareRefusalFor|chatRefusal|trackRefusal)\b[^}]*\}\s*from\s*["']@\/lib\/(?:share|chat|track)-answer["']/.test(
      code,
    );
  });
  for (const [f, code] of reasonConsumers) {
    if (!/\brefusals?Of\s*\(/.test(code)) {
      problems.push(`${f}: причина отказа не собрана в ответ сборщиком (refusalOf, ${HTTP_OWNER})`);
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: причина отказа — одна форма (владелец ${FORM_OWNER}) и один сборщик (${HTTP_OWNER}); ` +
        `причина распакована руками: нет; потребителей: ${reasonConsumers.length}`,
    );
  } else {
    fail("правило: причина отказа — " + problems.join("; "));
  }
}

// ── 5.66 Номера карточки: ключи и «есть ли такой номер» — у одного владельца ──────────────
//
// ⚠️ Что было (промт КАРМАНА #1398). Правило «есть ли такой номер у карточки» — ОДНО, а
// написано было в ШЕСТИ местах, и ни одно из них не было названо:
//
//   • `lib/comments.ts` — свой набор ключей номеров карточки;
//   • `components/EntryComments.tsx` — свой список номеров для выбора «о чём» (свой фильтр
//     «поле — это номер» и свой дедуп);
//   • `components/SuggestForm.tsx` — «этот номер у неё уже есть»;
//   • `app/(app)/api/karma/route.ts` — слова «У этой карточки нет такого номера.» и код 409;
//   • `app/(app)/api/comment/route.ts` — ТЕ ЖЕ слова и ТОТ ЖЕ код;
//   • `lib/entry-edits.ts` — «номер уже в карточке» (свой поиск по полям).
//
// ⚠️ Чем это грозит. Слова отказа и код ответа были написаны в двух роутах ОДИНАКОВО — то
// есть одна и та же причина жила в двух местах, и правка формулировки в одном разошлась бы
// с другим молча: человек получил бы два разных ответа на один и тот же вопрос. А гейт
// `check:brain` о правиле не знал ВОВСЕ — слово об отказе в нём не встречалось ни разу, —
// и правка одной копии ничего не сказала бы остальным (ровно тот класс, что линза называла
// «правка в одном месте ничего не скажет остальным»).
//
// ⚠️ Теперь правило живёт у владельца (`lib/entry-phones.ts`), и потребители берут его оттуда.
// Поведение прежнее: тело ответа, код ответа, заголовки, ключи и списки в браузере — те же.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.54):
// список потребителей не закрытый — завтра появится новый. `scripts/` исключён: гейт хранит
// ожидаемые значения как данные (то же, что в §5.50, §5.51, §5.53, §5.54). `migrations/`
// исключён: миграции одноразовые по существу (прецедент §5.59–§5.62).
{
  const OWNER = "lib/entry-phones.ts";
  const WORDS = "У этой карточки нет такого номера.";
  const problems = [];

  // 1. Владелец один: каждая функция правила определена РОВНО ОДИН раз — у владельца.
  //
  // ⚠️ Ищется по ВСЕМ файлам: копия правила, объявленная вторым определением, прошла бы
  // молча, если бы проверялся только владелец (тот же урок, что в §5.6 и §5.65).
  for (const fn of ["cardPhoneKeys", "cardPhoneOf", "isPhoneOnCard", "entryPhones"]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(fn).test(code))
      .map(([f]) => f);
    if (defined.length === 0) {
      problems.push(`${OWNER}: функция правила «${fn}» не объявлена нигде — список гниёт`);
    } else if (defined.length > 1 || defined[0] !== OWNER) {
      problems.push(
        `функция правила «${fn}» объявлена в ${defined.join(", ")} — она должна быть ровно одна и у владельца (${OWNER})`,
      );
    }
  }

  // 2. Слова отказа — ОДИН раз в продукте, у владельца.
  //
  // ⚠️ Ищется по СОДЕРЖИМОМУ строки, а не по имени: копия могла прийти под другим именем
  // переменной, и гейт, который знал бы только одно имя, пропустил бы её (приём нити #1477).
  //
  // ⚠️ Комментарии сняты: `codeByFile` — это код без строк-комментариев, — ибо объяснение
  // правила («раньше слова стояли в двух роутах») не копия, а рассказ о ней.
  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    if (f.startsWith("migrations/")) continue;
    if (code.includes(WORDS)) {
      problems.push(`${f}: слова отказа «${WORDS}» написаны ещё раз — формулировка живёт у ${OWNER}`);
    }
  }

  // 3. Копия правила — по форме, во ВСЕХ файлах.
  //
  // ⚠️ Три охвата, потому что копия может выглядеть по-разному:
  //   (а) ключ поля карточки приложен ВНУТРИ проверки «есть ли такой номер»;
  //   (б) ключи полей карточки собраны РУКАМИ (перебором, фильтром или циклом);
  //   (в) поля карточки проверяются на принадлежность руками, а владелец не вызван.
  //
  // ⚠️ Тело колбэка в (б) не должно содержать `{`: блок — это не выражение, и легальный
  // потребитель, который в цикле считает ключ поля (виджет звонка, витрина быстрого набора),
  // не переписывает правило «есть ли такой номер». Тот же приём, что у §5.63.
  const owners = /cardPhoneKeys|cardPhoneOf|isPhoneOnCard|entryPhones/;
  const statements = (code) =>
    code.split(/[;\n]/).map((s) => s.trim()).filter((s) => s.length > 0);
  // Оператор, в котором стоит совпадение: от «;» или перевода строки до следующей строки.
  //
  // ⚠️ Именно оператор, а не весь файл: правило «у карточки есть такой номер» говорит про
  // ПОЛЯ карточки, — и копия может сидеть в файле, где поля карточки не упоминаются вовсе
  // (например, список номеров, собранный из ответа сервера).
  const statementAt = (code, idx) => {
    const start = Math.max(code.lastIndexOf(";", idx), code.lastIndexOf("\n", idx)) + 1;
    const end = code.indexOf("\n", idx);
    return code.slice(start, end === -1 ? code.length : end);
  };

  for (const [f, code] of codeByFile) {
    if (f === OWNER) continue;
    if (f.startsWith("scripts/")) continue;
    if (f.startsWith("migrations/")) continue;

    // (а) ключ поля карточки внутри проверки «есть ли такой номер».
    for (const m of code.matchAll(
      /\.(?:includes|has|some|every|find|findIndex|indexOf)\([^;]*?\bphoneKey\s*\(\s*[\w$.]*\.number\s*\)/g,
    )) {
      problems.push(`${f}: ключ поля карточки проверяется принадлежностью руками (${m[0].replace(/\s+/g, " ").slice(0, 60)})`);
    }

    // (б) ключи полей карточки собраны руками — перебором, фильтром или циклом.
    const byHand = [
      /\.(?:map|filter|some|every|find)\(\s*(?:\(\s*[\w$]+\s*\)|[\w$]+)\s*=>\s*[^{;]*?\bphoneKey\s*\(/g,
      /\.map\(\s*phoneKey\s*\)/g,
      /for\s*\([^)]*\bof\b[^)]*\)[^{;]*?\bphoneKey\s*\(/g,
    ];
    for (const re of byHand) {
      for (const m of code.matchAll(re)) {
        const stmt = statementAt(code, m.index);
        if (/\bphones\b/.test(stmt)) {
          problems.push(`${f}: ключи номеров карточки собраны руками (${m[0].replace(/\s+/g, " ").slice(0, 60)})`);
        }
      }
    }

    // (в) поля карточки проверяются на принадлежность руками.
    for (const stmt of statements(code)) {
      if (!/\bphones\b/.test(stmt)) continue;
      if (owners.test(stmt)) continue;
      if (/\.(?:includes|has|some|every|find|findIndex|indexOf)\s*\(/.test(stmt)) {
        problems.push(`${f}: принадлежность номера карточке проверяется руками (${stmt.replace(/\s+/g, " ").slice(0, 80)})`);
      }
    }
  }

  if (problems.length === 0) {
    ok(
      `правило: номера карточки — ключи и «есть ли такой номер» у одного владельца (${OWNER}); ` +
        `слов отказа в другом месте нет`,
    );
  } else {
    fail("правило: номера карточки — " + problems.join("; "));
  }
}

// ── 5.67 Причины отказа, которые повторяются: слова и код — у одного владельца ─────────
//
// ⚠️ Что было (промт КАРМАНА #1480). У отказа три половины, и две из них уже жили у
// владельцев:
//
//   • ФОРМА отказа (поле `error`) — `RefusalAnswer`/`refusalBody`, `lib/answer.ts` (§5.51);
//   • СБОРЩИК HTTP-ответа — `refusal`/`refusalOf`, `lib/refusal.ts` (§5.65);
//   • СЛОВА и КОД конкретной причины — а вот они не жили ни у кого.
//
// ⚠️ Семьдесят отказов в девяти роутах называли свои причины СВОИМИ словами и СВОИМИ кодами:
// «Неверный запрос.» — в девяти роутах, «Слишком часто — попробуйте позже.» — в девяти местах
// четырёх роутов, «Номер не найден.» — в пяти, и так далее.
//
// ⚠️ Чем это грозит. Один и тот же вопрос получал разные ответы в зависимости от того, в какой
// эндпоинт человек пришёл: «карточки нет» — это «Номер не найден.» в карме и «Карточка не
// найдена.» в комментариях; «потолок исчерпан» — это «Слишком часто — попробуйте позже.» в
// карме и «Слишком много комментариев подряд — попробуйте позже.» в комментариях. Правка
// формулировки в одном месте ничего не говорила остальным: человек получил бы два разных
// ответа на один и тот же вопрос. Ровно тот класс, что линза называет «правка в одном месте
// ничего не скажет остальным».
//
// ⚠️ И второе: код ответа стоял рядом со словами в роуте ВТОРЫМ аргументом, и его можно было
// забыть — сборщик `refusal` по умолчанию отвечает 400, то есть причина «карточки нет» тихо
// стала бы «плохой запрос». Теперь код приходит ОДНИМ аргументом — вместе со словами.
//
// ⚠️ Теперь слова и код повторяющихся причин живут у владельца (`lib/refusal-reasons.ts`),
// потребители берут причину целиком (`refusalOf`), и ответ прежний: тело, код и заголовки —
// те же. Причины, которые встречаются ОДИН раз, остались у своих эндпоинтов: слова отказа —
// на усмотрение эндпоинта (`lib/refusal.ts`).
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.44–§5.54, §5.66):
// список потребителей не закрытый — завтра появится новый. `scripts/` исключён: гейт хранит
// ожидаемые значения как данные (то же, что в §5.50, §5.51, §5.53, §5.54). `migrations/`
// исключён: миграции одноразовые по существу (прецедент §5.59–§5.62).
{
  const OWNER = "lib/refusal-reasons.ts";
  const problems = [];

  const ownerCode = codeByFile.get(OWNER);
  if (ownerCode === undefined) {
    problems.push(`${OWNER}: владелец причин отказа не найден — проверять нечем`);
  } else {
    // 1. Причины объявлены у владельца, и у каждой есть И код, И слова.
    //
    // ⚠️ Слова берутся ИЗ ВЛАДЕЛЬЦА, а не списком в гейте: новая причина, добавленная
    // владельцем, проверяется автоматически, и список в гейте не может с ним разойтись
    // (тот же приём, что в §5.63).
    const reasons = [];
    for (const m of ownerCode.matchAll(
      /export const ([A-Z][A-Z0-9_]*)\s*:\s*RefusalReason\s*=\s*\{([\s\S]*?)\};/g,
    )) {
      const status = /status:\s*(\d+)/.exec(m[2]);
      const text = /text:\s*"([^"]+)"/.exec(m[2]);
      reasons.push({ name: m[1], status: status ? status[1] : null, text: text ? text[1] : null });
    }
    if (reasons.length === 0) {
      problems.push(`${OWNER}: причины отказа не найдены — список гниёт`);
    }

    // 2. Слова причины — ОДИН раз в продукте, у владельца.
    //
    // ⚠️ Ищется по СОДЕРЖИМОМУ строки, а не по имени: копия могла прийти под другим именем
    // переменной, и гейт, который знал бы только одно имя, пропустил бы её (приём нити #1477).
    //
    // ⚠️ Хвостовые комментарии снимаются: объяснение рядом с кодом — не копия (то же, что в
    // §5.13).
    for (const reason of reasons) {
      if (reason.text === null) {
        problems.push(`${OWNER}: у причины «${reason.name}» нет слов — причину без слов не прочитать`);
        continue;
      }
      if (reason.status === null) {
        problems.push(`${OWNER}: у причины «${reason.name}» нет кода ответа — код придётся забыть`);
        continue;
      }
      if (!/^[1-5]\d\d$/.test(reason.status)) {
        problems.push(`${OWNER}: у причины «${reason.name}» код ответа «${reason.status}» — не код HTTP`);
      }
      for (const [file, code] of codeByFile) {
        if (file === OWNER) continue;
        if (file.startsWith("scripts/")) continue;
        if (file.startsWith("migrations/")) continue;
        if (withoutTailComments(code).includes(`"${reason.text}"`)) {
          problems.push(
            `${file}: слова отказа «${reason.text}» написаны ещё раз — формулировка живёт у ${OWNER}`,
          );
        }
      }
    }

    // 3. Одна причина — один набор слов: две причины с ОДНИМИ словами — это одна причина
    //    под двумя именами, и правка одной ничего не скажет другой.
    const seenTexts = new Map();
    for (const reason of reasons) {
      if (reason.text === null) continue;
      const other = seenTexts.get(reason.text);
      if (other) {
        problems.push(
          `${OWNER}: причины «${other}» и «${reason.name}» говорят ОДНИМИ словами («${reason.text}») — ` +
            `это одна причина под двумя именами`,
        );
      }
      seenTexts.set(reason.text, reason.name);
    }

    // 4. Копия причины, объявленная в другом файле, — невозможна: ищется по ВСЕМ файлам.
    //
    // ⚠️ Ищутся и ЭКСПОРТИРУЕМЫЕ, и ЛОКАЛЬНЫЕ определения: локальная копия причины в
    // потребителе — самая частая форма копии, и «экспорт» её не спасает (то же, что в §5.4).
    for (const reason of reasons) {
      const defined = [...codeByFile.entries()]
        .filter(([, code]) => defOf(reason.name).test(code))
        .map(([f]) => f);
      if (defined.length !== 1 || defined[0] !== OWNER) {
        problems.push(
          `причина «${reason.name}» объявлена в: ${defined.join(", ") || "нигде"} — ` +
            `причины живут у ${OWNER}`,
        );
      }
    }

    // 5. Потребитель причины берёт её у владельца: кто зовёт имя причины — тот импортирует
    //    ЕЁ у владельца.
    //
    // ⚠️ Список потребителей не закрытый: ищется по ВСЕМ файлам тот, кто упоминает имя
    // причины, — и такой обязан взять её у владельца, а не завести свою рядом.
    //
    // ⚠️ Проверяется именно ИМЯ: «файл импортирует от владельца» — мало, имя причины может
    // остаться в коде без импорта (и тогда TypeScript не соберёт файл, но гейт — серверный
    // скрипт — увидел бы «всё хорошо»). Поэтому имена берутся ИЗ СПИСКА ИМПОРТА, а не из
    // факта «импорт есть».
    let users = 0;
    for (const [file, code] of codeByFile) {
      if (file === OWNER) continue;
      if (file.startsWith("scripts/")) continue;
      const bare = withoutTailComments(code);
      const imported = new Set();
      for (const m of bare.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'][^"']*refusal-reasons["']/g)) {
        for (const raw of m[1].split(",")) {
          const name = raw.trim().split(/\s+as\s+/)[0].trim();
          if (name) imported.add(name);
        }
      }
      for (const reason of reasons) {
        if (!new RegExp(`\\b${reason.name}\\b`).test(bare)) continue;
        users += 1;
        if (!imported.has(reason.name)) {
          problems.push(
            `${file}: причина «${reason.name}» названа, но не взята у владельца (${OWNER})`,
          );
        }
      }
    }

    // 6. Владелец — ЧИСТЫЙ модуль: слова причины берёт и браузер.
    //
    // ⚠️ Страница кабинета показывает ту же причину («кабинеты недоступны»), что и сервер, —
    // и раньше это была вторая копия слов. Чтобы браузер мог взять слова у владельца, модуль
    // обязан быть чистым: без `next/server` и без базы.
    if (/next\/server/.test(ownerCode)) {
      problems.push(`${OWNER}: владелец причин тянет next/server — слова нельзя будет взять в браузере`);
    }
    if (/\b(?:pool|query|pg)\b/.test(ownerCode)) {
      problems.push(`${OWNER}: владелец причин тянет базу — он обязан быть чистым модулем`);
    }

    if (problems.length === 0) {
      ok(
        `правило: причины отказа — слова и код у одного владельца (${OWNER}); ` +
          `причин: ${reasons.length}, потребителей: ${users}; слов отказа в другом месте нет`,
      );
    } else {
      fail("правило: причины отказа — " + problems.join("; "));
    }
  }
}

// ── 5.68 Канонический адрес страницы — у одного владельца ──────────────────────────────
//
// Что это за правило. «Канонический адрес страницы» — абсолютный адрес этой страницы на
// этом лице матрёшки, и ТОЛЬКО на живом домене: незаведённому домену адрес не ставится
// («ссылка на несуществующий хост хуже, чем её отсутствие»). Адрес живёт у владельца
// (`siteCanonical`, `lib/sites.ts`), а размазывание его в метаданные — у второго владельца
// (`pageMeta`, `lib/page-meta.ts`).
//
// ⚠️ Что было. Правило «канонический адрес собирается руками» жило в ТРЁХ копиях:
// `app/sitemap.ts` (адрес страницы в карте сайта), `app/robots.ts` (адрес самой карты
// сайта) и `app/(app)/page.tsx` (адрес организации в JSON-LD) — а размазывание его в
// метаданные (`alternates: { canonical }`) — ещё в ЧЕТЫРЄХ страницах (`/`, `/nomera`,
// `/kontakty`, `/dannye`). Итого семь мест, и ни одного гейта: правило «канонический адрес
// страницы» не было названо ни в линзе, ни в списке примитивов, — то есть «правка в одном
// месте ничего не скажет остальным» здесь было не гипотезой, а фактом.
//
// ⚠️ Чем это грозит. Канонический адрес — ответ на вопрос «какая страница настоящая».
// Общий корневой canonical из layout отправлял `/nomera` и остальные страницы в дубликат
// главной и душил их индексацию (вскрытие 2026-10-07). Правило стало важным само по
// себе: стоило одному из семи мест взять чужой путь (или забыть правило вовсе) — и
// страница снова сказала бы «я — главная».
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39 и §5.67): список
// адресов закрытый — значит копия в восьмом месте прошла бы молча.
//
// 1. `alternates: { canonical }` встречается РОВНО ОДИН РАЗ — у владельца сборки
//    метаданных (`lib/page-meta.ts`).
// 2. В дереве `app/` нет НИ ОДНОГО `https://${` — ни страница, ни роут не собирают
//    абсолютный адрес сами.
// 3. `siteCanonical` определена один раз — в `lib/sites.ts`; `pageMeta` — один раз, в
//    `lib/page-meta.ts`.
// 4. Поведение прежнее: для каждого лица и каждого пути новая сборка даёт РОВНО то же
//    тело, что давала прежняя сборка руками. Проверяется вызовом, а не чтением текста:
//    гейт, который верил бы глазами, проверял бы сам себя.
{
  const CANON_OWNER = "lib/sites.ts";
  const META_OWNER = "lib/page-meta.ts";
  const problems = [];

  // 1. Размазывание канонического адреса в метаданные — только у владельца.
  {
    const NEEDLE = "alternates: { canonical }";
    let total = 0;
    const where = [];
    for (const [f, code] of codeByFile) {
      const n = withoutTailComments(code).split(NEEDLE).length - 1;
      if (n > 0) {
        total += n;
        where.push(`${f}×${n}`);
      }
    }
    if (total === 1 && where[0].startsWith(`${META_OWNER}×`)) {
      ok(`правило: канонический адрес в метаданных — размазывается один раз (${META_OWNER})`);
    } else {
      fail(
        `правило: канонический адрес в метаданных — вхождений ${total} ` +
          `(${where.join(", ") || "ни одного"}), ожидалось одно в ${META_OWNER}`,
      );
    }
  }

  // 2. В `app/` абсолютный адрес руками не собирается.
  //
  // ⚠️ Именно дерево `app/`, а не весь репозиторий: в `lib/` та же строка собирается
  // ВЛАДЕЛЬЦАМИ ДРУГИХ правил — `siteHref` (ссылка на другое лицо матрёшки, с запасным
  // адресом), `lib/request-origin.ts` (происхождение запроса) и `lib/oidc.ts` (адрес
  // единого входа и redirect URI). Это разные правила, и у каждого свой владелец.
  {
    const NEEDLE = "https://${";
    const where = [];
    for (const [f, code] of codeByFile) {
      if (!f.startsWith("app/")) continue;
      const n = withoutTailComments(code).split(NEEDLE).length - 1;
      if (n > 0) where.push(`${f}×${n}`);
    }
    if (where.length === 0) {
      ok("правило: канонический адрес — в app/ ни одного адреса, собранного руками");
    } else {
      fail(`правило: канонический адрес — в app/ адрес собран руками: ${where.join(", ")}`);
    }
  }

  // 3. Владельцы определены по одному разу.
  for (const [name, owner] of [
    ["siteCanonical", CANON_OWNER],
    ["pageMeta", META_OWNER],
  ]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(name).test(code))
      .map(([f]) => f);
    if (defined.length === 1 && defined[0] === owner) {
      ok(`правило: канонический адрес — ${name} определён один раз (${owner})`);
    } else {
      fail(
        `правило: канонический адрес — ${name} определён в ` +
          `${defined.join(", ") || "нигде"}, ожидался только ${owner}`,
      );
    }
  }

  // 4. Поведение прежнее — проверкой вызова, а не чтением текста.
  //
  // ⚠️ Здесь гейт сравнивает НОВОЕ с ПРЕЖНИМ: прежние формы записаны ниже как есть, — и
  // он требует, чтобы результат совпал ПОБАЙТОВО. Это и есть «функциональность не убыла»
  // для этого правила, выраженная кодом, а не обещанием.
  {
    const sites = await import(pathToFileURL(path.join(ROOT, CANON_OWNER)).href);
    const meta = await import(pathToFileURL(path.join(ROOT, META_OWNER)).href);
    const { siteCanonical, siteHref, SITES, ROOT_SITE } = sites;
    const { pageMeta } = meta;

    const PATHS = ["/", "/nomera", "/kontakty", "/dannye"];
    for (const site of SITES) {
      for (const path of PATHS) {
        const canonical = siteCanonical(site, path);
        // Прежняя сборка руками — как было в страницах.
        const before = JSON.stringify({
          title: "T",
          description: "D",
          ...(canonical ? { alternates: { canonical } } : null),
        });
        // Новая сборка — у владельца.
        const after = JSON.stringify(pageMeta(site, path, { title: "T", description: "D" }));
        if (before !== after) {
          problems.push(
            `метаданные ${site.id}${path}: прежняя сборка ${before} и новая ${after} разошлись`,
          );
        }
      }
    }

    // Карта сайта: прежний набор адресов и новый должны совпасть до адреса.
    const PUBLIC_PATHS = ["/", "/nomera", "/dannye", "/pravila", "/kontakty"];
    const beforeUrls = [];
    for (const site of SITES) {
      if (!site.live) continue;
      for (const path of PUBLIC_PATHS) beforeUrls.push(`https://${site.host}${path}`);
    }
    const afterUrls = [];
    for (const site of SITES) {
      for (const path of PUBLIC_PATHS) {
        const url = siteCanonical(site, path);
        if (!url) continue;
        afterUrls.push(url);
      }
    }
    if (JSON.stringify(beforeUrls) !== JSON.stringify(afterUrls)) {
      problems.push(
        `карта сайта: прежний набор (${beforeUrls.length}) и новый (${afterUrls.length}) разошлись`,
      );
    }

    // Адрес карты сайта в robots.txt.
    const robotsBefore = `https://${ROOT_SITE.host}/sitemap.xml`;
    const robotsAfter = siteCanonical(ROOT_SITE, "/sitemap.xml");
    if (robotsBefore !== robotsAfter) {
      problems.push(`robots.txt: прежний адрес карты ${robotsBefore} и новый ${robotsAfter} разошлись`);
    }

    // Адрес организации в JSON-LD главной.
    for (const site of SITES) {
      const ldBefore = JSON.stringify({
        ...(site.live ? { url: `https://${site.host}/` } : {}),
      });
      const orgUrl = siteCanonical(site, "/");
      const ldAfter = JSON.stringify({ ...(orgUrl ? { url: orgUrl } : {}) });
      if (ldBefore !== ldAfter) {
        problems.push(`JSON-LD ${site.id}: прежний ${ldBefore} и новый ${ldAfter} разошлись`);
      }
    }

    // Ссылка на другое лицо матрёшки — ДРУГОЕ правило, и её владелец прежний.
    if (siteHref(SITES[0], SITES[0], "/nomera", "/nomera?scope=all") !== "/nomera") {
      problems.push("siteHref: ссылка на своё лицо перестала быть относительной");
    }

    if (problems.length === 0) {
      ok(
        `правило: канонический адрес — поведение прежнее ` +
          `(лиц: ${SITES.length}, путей: ${PATHS.length}, адресов карты сайта: ${beforeUrls.length})`,
      );
    } else {
      fail("правило: канонический адрес — поведение изменилось: " + problems.join("; "));
    }
  }
}

// ── 5.69 Ответ тени над эндпоинтом Payload — у одного владельца ─────────────────────────
//
// ⚠️ Что это. Payload вешает `/api/users/first-register` и `/api/users/unlock` на любую
// коллекцию с `auth` безусловно, и оба эндпоинта опасны: первый создаёт учётку
// `superadmin`, если таблица `users` пуста, второй обнуляет счётчик неудачных входов.
// Закрывают их ТЕНИ — статические сегменты, которые побеждают catch-all `[...slug]`.
//
// ⚠️ Что было. Тело ответа тени было написано в двух файлах одинаково. И это были две
// копии ОДНОГО: «такого адреса нет», голым текстом и без тела-причины. Разъезд здесь стоил
// бы не «разных слов», а ДЫРЫ: тень, переставшая отвечать 404, просто перестаёт закрывать
// эндпоинт Payload'а.
//
// ⚠️ Форма ответа — ровно прежняя: 404, тело `Not Found`, `content-type: text/plain;
// charset=utf-8`. Ответ `new NextResponse("Not Found", { status: 404 })`, который отдают
// четыре других места (выключенный этап записи и ненастроенный ЕСА), — ДРУГОЙ ответ:
// он несёт `text/plain;charset=UTF-8`, и свести их — значит поменять байты заголовка.
// Правило «404 без тела-причины» у них общее, а ФОРМА разная, — и потому владельца два.
//
// Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.38, §5.39, §5.67 и §5.68):
// список адресов закрытый — значит копия в третьем месте прошла бы молча.
{
  const OWNER = "lib/shadow-404.ts";
  const SHADOWS = [
    "app/(app)/api/users/first-register/route.ts",
    "app/(app)/api/users/unlock/route.ts",
  ];
  const problems = [];

  // 1. Владелец определён один раз.
  {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf("notFoundShadow").test(code))
      .map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: ответ тени — владелец определён один раз (${OWNER})`);
    } else {
      fail(
        `правило: ответ тени — владелец определён в ${defined.join(", ") || "нигде"}, ` +
          `ожидался только ${OWNER}`,
      );
    }
  }

  // 2. Тело тени написано один раз — по ВСЕМ файлам.
  {
    const NEEDLE = 'new Response("Not Found"';
    let total = 0;
    const where = [];
    for (const [f, code] of codeByFile) {
      const n = withoutTailComments(code).split(NEEDLE).length - 1;
      if (n > 0) {
        total += n;
        where.push(`${f}×${n}`);
      }
    }
    if (total === 1 && where[0].startsWith(`${OWNER}×`)) {
      ok("правило: ответ тени — тело написано один раз, у владельца");
    } else {
      fail(
        `правило: ответ тени — тело написано ${total} раз (${where.join(", ") || "ни одного"}), ` +
          `ожидалось одно в ${OWNER}`,
      );
    }
  }

  // 3. Обе тени берут владельца и не пишут тело сами.
  for (const file of SHADOWS) {
    const code = codeByFile.get(file) ?? "";
    if (/notFoundShadow/.test(code) && !/new Response\(/.test(code)) {
      ok(`правило: ответ тени — ${file} берёт владельца`);
    } else {
      fail(`правило: ответ тени — ${file} не берёт владельца (или пишет тело сам)`);
    }
  }

  // 4. Поведение прежнее — вызовом, а не чтением текста.
  //
  // ⚠️ Тени читает гейт `check:authz` обычным node, — значит и здесь ответ должен быть
  // ровно тот же: 404, `Not Found`, `text/plain; charset=utf-8`.
  {
    let mod;
    try {
      mod = await import(pathToFileURL(path.join(ROOT, OWNER)).href);
    } catch (e) {
      fail(`правило: ответ тени — владелец ${OWNER} не читается: ${e.message}`);
      mod = null;
    }
    if (mod) {
      const res = mod.notFoundShadow();
      const body = await res.text();
      if (res.status !== 404) problems.push(`статус ${res.status}, а не 404`);
      if (body !== "Not Found") problems.push(`тело ${JSON.stringify(body)}, а не "Not Found"`);
      const ct = res.headers.get("content-type");
      if (ct !== "text/plain; charset=utf-8") {
        problems.push(`content-type ${JSON.stringify(ct)}, а не "text/plain; charset=utf-8"`);
      }
      if (problems.length === 0) {
        ok("правило: ответ тени — поведение прежнее (404, «Not Found», text/plain; charset=utf-8)");
      } else {
        fail("правило: ответ тени — поведение изменилось: " + problems.join("; "));
      }
    }
  }
}

// ── 5.70 Граница по сроку — у одного владельца ──────────────────────────────
//
// ⚠️ Что это. «Где проходит срок» — одно и то же правило в ВОСЕМНАДЦАТИ местах продукта:
// граница «N суток назад», сдвиг «на N суток вперёд», «сколько суток прошло» и «сколько часов
// назад». Писали его руками: `new Date(now.getTime() - N * 86_400_000)`, а число миллисекунд в
// сутках было написано в проекте ДВУМЯ способами (`86_400_000` и `86400000`). Гейта о нём не было вовсе: ни в
// линзе, ни в списке примитивов.
//
// ⚠️ Чем это грозит. Правило стоит на границе между СКОЛЬЗЯЩИМИ сутками (24 часа × N) и
// КАЛЕНДАРНЫМИ сутками (`utcDay`, `lib/day.ts` — §5.36). Смешались — и человек получит
// обещание, которое сервер считает иначе: прецедент — `docs/GOTCHAS.md` («За сутки — это
// календарь, а не 24 часа»: лимит комментариев однажды считался скользящим окном, и «за сутки»
// обнулялось не в полночь, а через сутки после первого комментария). Теперь оба ответа
// названы РАЗНЫМИ функциями — `daysBefore` (скользящие) и `dayBefore` (календарные) — и взять
// их наугад нельзя.
//
// ⚠️ Форма удаления за границей — тоже одно правило: `DELETE … WHERE … < $1` была написана
// руками в ВОСЬМИ местах, а счётчик удалённых строк — в каждом из них отдельно.
//
// ⚠️ Проверка идёт по ВСЕМ файлам (тот же урок, что в §5.36, §5.67, §5.68 и §5.69): список
// адресов закрытый — значит копия в шестнадцатом месте прошла бы молча.
//
// Проверяет пять вещей:
//   1. число миллисекунд в сутках и в часе написано один раз — у владельца;
//   2. граница не пишется руками: шага «минус N суток/часов» вне владельца нет;
//   3. владелец определён один раз, и каждая его функция — по одному разу;
//   4. удаление за границей не написано руками: форма `DELETE … < $1` — только у владельца;
//   5. поведение прежнее — ПРОВЕРКОЙ ВЫЗОВА: и формулы границы совпадают с прежними, и
//      потребители дают ровно тот же ТЕКСТ удаления и ту же границу, что и прежде.
{
  const OWNER = "lib/retention-cut.ts";
  const MS = ["86_400_000", "86400000", "3_600_000", "3600000"];

  // 1. Миллисекунда суток (и часа) — в одном месте.
  //
  // ⚠️ По ВСЕМ файлам, а не по списку модулей: список закрытый — копия правила в другом месте
  // прошла бы молча (тот же урок, что в §5.36 и §5.67).
  {
    const where = [];
    for (const [f, code] of codeByFile) {
      const hits = MS.filter((n) => withoutTailComments(code).includes(n));
      if (hits.length > 0) where.push(`${f} (${hits.join(", ")})`);
    }
    if (where.length === 1 && where[0].startsWith(`${OWNER} (`)) {
      ok("правило: граница по сроку — число миллисекунд написано один раз, у владельца");
    } else {
      fail(
        `правило: граница по сроку — число миллисекунд в сутках/часах написано в: ` +
          `${where.join("; ") || "нигде"}, ожидалось одно в ${OWNER}`,
      );
    }
  }

  // 2. Граница не пишется руками.
  //
  // ⚠️ Ловится не число миллисекунд, а САМА операция «минус N суток/часов»: копия могла
  // сослаться на константу (`now.getTime() - days * DAY_MS`) и потому первая проверка её бы не
  // увидела. Знак «+» не ловится намеренно: сдвиг вперёд — это не граница срока, и в стенде
  // таких мест много (например, «через 3 секунды на точку»).
  {
    const HAND = /getTime\(\)\s*-\s*[A-Za-z_$][\w$]*\s*\*/;
    const where = [];
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      if (HAND.test(code)) where.push(f);
    }
    if (where.length === 0) {
      ok("правило: граница по сроку — руками не считается нигде (кроме владельца)");
    } else {
      fail(`правило: граница по сроку — своя копия правила в: ${where.join("; ")}`);
    }
  }

  // 3. Владелец определён один раз — и каждая его функция по одному разу.
  for (const name of [
    "daysBefore",
    "hoursBefore",
    "dayBefore",
    "daysAfter",
    "hoursAfter",
    "daysSince",
    "deleteOlderThan",
  ]) {
    const defined = [...codeByFile.entries()]
      .filter(([, code]) => defOf(name).test(code))
      .map(([f]) => f);
    if (defined.length === 1 && defined[0] === OWNER) {
      ok(`правило: граница по сроку — ${name} определён один раз (${OWNER})`);
    } else {
      fail(
        `правило: граница по сроку — ${name} определён в ${defined.join(", ") || "нигде"}, ` +
          `ожидался только ${OWNER}`,
      );
    }
  }

  // 4. Удаление за границей не написано руками.
  {
    const AGE_DELETE = /DELETE FROM [^`]*<\s*\$1/;
    const where = [];
    for (const [f, code] of codeByFile) {
      if (f === OWNER) continue;
      if (AGE_DELETE.test(code)) where.push(f);
    }
    if (where.length === 0) {
      ok("правило: граница по сроку — удаление за границей не написано руками (только у владельца)");
    } else {
      fail(
        `правило: граница по сроку — своя форма удаления за срок в: ${where.join("; ")} — ` +
          `форма одна, у владельца (${OWNER})`,
      );
    }
  }

  // 5. Поведение прежнее — проверкой вызова, а не чтением текста.
  //
  // ⚠️ Здесь гейт сравнивает НОВОЕ с ПРЕЖНИМ: прежние формы записаны ниже как есть, — и он
  // требует, чтобы результат совпал. Это и есть «функциональность не убыла» для этого
  // правила, выраженная кодом, а не обещанием.
  {
    let mod;
    try {
      mod = await import(pathToFileURL(path.join(ROOT, OWNER)).href);
    } catch (e) {
      fail(`правило: граница по сроку — владелец ${OWNER} не читается: ${e.message}`);
      mod = null;
    }
    if (mod) {
      const { daysBefore, hoursBefore, dayBefore, daysAfter, hoursAfter, daysSince } = mod;
      const NOW = new Date("2026-12-09T12:00:00.000Z");
      const DAY = 86_400_000;
      const HOUR = 3_600_000;
      const bad = [];
      for (const n of [0, 1, 6, 30, 48, 90, 365, 400]) {
        if (daysBefore(NOW, n).getTime() !== NOW.getTime() - n * DAY) bad.push(`daysBefore(${n})`);
        if (hoursBefore(NOW, n).getTime() !== NOW.getTime() - n * HOUR) bad.push(`hoursBefore(${n})`);
        if (daysAfter(NOW, n).getTime() !== NOW.getTime() + n * DAY) bad.push(`daysAfter(${n})`);
        if (hoursAfter(NOW, n).getTime() !== NOW.getTime() + n * HOUR) bad.push(`hoursAfter(${n})`);
        if (dayBefore(NOW, n) !== new Date(NOW.getTime() - n * DAY).toISOString().slice(0, 10)) {
          bad.push(`dayBefore(${n})`);
        }
      }
      for (const [from, to] of [
        [NOW, new Date(NOW.getTime() + 40 * DAY)],
        [new Date(NOW.getTime() + 400 * DAY), NOW],
        [NOW, NOW],
      ]) {
        if (daysSince(from, to) !== Math.floor((to.getTime() - from.getTime()) / DAY)) {
          bad.push("daysSince");
        }
      }
      if (bad.length === 0) {
        ok("правило: граница по сроку — формулы прежние (границы, сдвиги и «сколько суток прошло»)");
      } else {
        fail("правило: граница по сроку — формула изменилась: " + bad.join(", "));
      }

      // 5.2. Потребители: тот же ТЕКСТ удаления и та же граница.
      //
      // ⚠️ Потребители проверяются ЖИВЫМ вызовом с заглушкой базы: заглушка запоминает текст
      // запроса и его параметры, — то есть гейт видит ровно то, что увидит база. Тексты и
      // границы записаны ниже как БЫЛИ — до этой правки.
      const limits = await import(
        pathToFileURL(path.join(ROOT, "lib/retention-limits.ts")).href
      );
      const dayOf = (n) => new Date(NOW.getTime() - n * DAY);
      const dayLabel = (n) => new Date(NOW.getTime() - n * DAY).toISOString().slice(0, 10);
      const captured = [];
      const stub = {
        async query(text, values) {
          captured.push({ text: text.replace(/\s+/g, " ").trim(), values });
          return { rows: [{ yes: true }], rowCount: 0 };
        },
      };
      const client = { ...stub, release() {} };
      const pool = { ...stub, async connect() { return client; } };

      const CASES = [
        {
          who: "комментарии",
          file: "lib/comments.ts",
          run: async (m) => m.pruneComments(stub, NOW),
          sqls: [
            "DELETE FROM market.comment WHERE state IN (0, 3) AND at < $1",
            "DELETE FROM market.comment WHERE state IN (1, 2) AND COALESCE(hidden_at, at) < $1",
          ],
          values: [dayOf(limits.COMMENT_RETENTION_DAYS), dayOf(limits.HIDDEN_RETENTION_DAYS)],
        },
        {
          who: "краудсигналы",
          file: "lib/crowd-signals.ts",
          run: async (m) => m.pruneCrowdSignals(stub, NOW),
          sqls: ["DELETE FROM crowd.signal WHERE day < $1"],
          values: [dayLabel(limits.SIGNAL_RETENTION_DAYS)],
        },
        {
          who: "правки карточки",
          file: "lib/entry-edits.ts",
          run: async (m) => m.pruneEntryEdits(stub, NOW, 90),
          sqls: ["DELETE FROM market.entry_edit WHERE status <> 0 AND decided_at < $1"],
          values: [dayOf(90)],
        },
        {
          who: "карма",
          file: "lib/karma.ts",
          run: async (m) => m.pruneKarma(stub, NOW),
          sqls: ["DELETE FROM crowd.karma WHERE at < $1"],
          values: [dayOf(limits.KARMA_RETENTION_DAYS)],
        },
        {
          who: "вызовы",
          file: "lib/market.ts",
          run: async (m) => m.pruneRequests(stub, NOW),
          sqls: ["DELETE FROM market.request WHERE at < $1"],
          values: [dayOf(limits.REQUEST_RETENTION_DAYS)],
        },
        {
          who: "звёзды",
          file: "lib/ratings.ts",
          run: async (m) => m.pruneRatings(stub, NOW),
          sqls: ["DELETE FROM market.rating WHERE day < $1"],
          values: [dayLabel(limits.RATING_WINDOW_DAYS)],
        },
        {
          who: "поездка без точек",
          file: "lib/track-maintenance.ts",
          run: async (m) => m.closeAbandoned(pool, NOW),
          sqls: [
            "DELETE FROM track.trip WHERE state = 0 AND last_point_at IS NULL AND started_at < $1 RETURNING id",
          ],
          values: [new Date(NOW.getTime() - limits.ABANDON_HOURS * HOUR)],
        },
      ];

      for (const c of CASES) {
        captured.length = 0;
        let m;
        try {
          m = await import(pathToFileURL(path.join(ROOT, c.file)).href);
        } catch (e) {
          fail(`правило: граница по сроку — ${c.who}: модуль ${c.file} не читается: ${e.message}`);
          continue;
        }
        await c.run(m);
        // Только удаления по сроку: прочие запросы (проверка схемы, журнал уничтожения) — не про
        // границу, и в сравнении им не место.
        const got = captured.filter((q) => q.text.startsWith("DELETE FROM") && /<\s*\$1/.test(q.text));
        const gotSqls = got.map((q) => q.text);
        const sameSqls =
          gotSqls.length === c.sqls.length && gotSqls.every((s, i) => s === c.sqls[i]);
        const sameValues =
          got.length === c.values.length &&
          got.every((q, i) => {
            const a = q.values[0];
            const b = c.values[i];
            if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
            return a === b;
          });
        if (sameSqls && sameValues) {
          ok(`правило: граница по сроку — ${c.who}: текст удаления и граница прежние`);
        } else {
          const why = [];
          if (!sameSqls) why.push(`текст удаления: ${gotSqls.join(" | ") || "ни одного"}`);
          if (!sameValues) why.push("граница изменилась");
          fail(`правило: граница по сроку — ${c.who}: ${why.join("; ")}`);
        }
      }
    }
  }
}

// ── 6. Ссылки в линзе и реестре ведут в живые файлы ────────────────────────────────────
for (const file of ["docs/PROJECT_MAP.md", "docs/EXPERTS.md", "docs/EXPERT_RUN_TEMPLATE.md"]) {
  const text = texts.get(file) ?? read(file);
  const dir = path.dirname(path.join(ROOT, file));
  const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  const broken = links.filter((href) => {
    if (/^(https?:|mailto:|#)/.test(href)) return false;
    const clean = href.split("#")[0];
    if (!clean) return false;
    return !existsSync(path.resolve(dir, clean));
  });
  if (broken.length === 0) ok(`${file}: все ${links.length} ссылок ведут в живые файлы`);
  else fail(`${file}: битые ссылки: ${broken.join(", ")}`);
}

// ── 7. Разборы: форма заполнена, обе ветки работы проверены ─────────────────────────────

const runsDir = path.join(ROOT, "docs", "expert-runs");
const runFiles = existsSync(runsDir)
  ? readdirSync(runsDir).filter((n) => n.endsWith(".md")).sort()
  : [];

if (runFiles.length === 0) {
  fail("разборы: в docs/expert-runs/ нет ни одного разбора — опыт не копится");
} else {
  ok(`разборы: ${runFiles.length} записей в docs/expert-runs/`);

  const SECTIONS = [
    "Задание",
    "Кого позвали",
    "Что решил совет",
    "Что сделал программист",
    "Что сказал критик",
    "Что показал стенд",
    "Что записали в опыт",
  ];

  let councilRuns = 0;
  let simpleRuns = 0;

  for (const name of runFiles) {
    const text = read(path.join("docs", "expert-runs", name));
    const heads = [...text.matchAll(/^#{2}\s+(?:\d+\.\s*)?(.+)$/gm)].map((m) => m[1].trim());
    const missing = SECTIONS.filter((s) => !heads.some((h) => h.startsWith(s)));
    if (missing.length > 0) {
      fail(`разбор ${name}: нет разделов: ${missing.join(", ")}`);
      continue;
    }

    // Обязательные разделы не должны быть пустыми: «посмотрел и сказал» — не разбор.
    const empty = [];
    for (const s of SECTIONS) {
      const body = (sectionBody(text, new RegExp(`^#{2}\\s+(?:\\d+\\.\\s*)?${s}`, "m")) ?? "").trim();
      if (body.length < 30) empty.push(s);
    }
    if (empty.length > 0) {
      fail(`разбор ${name}: пустые или слишком короткие разделы: ${empty.join(", ")}`);
      continue;
    }

    // Стенд: у разбора должно быть чем-то подтверждено, что модули запускали.
    const standBody = sectionBody(text, /^#{2}\s+(?:\d+\.\s*)?Что показал стенд/m) ?? "";
    const evidence = /npm run|node |curl|git |http|PG|pnpm|npx/i.test(standBody);
    if (!evidence) {
      fail(`разбор ${name}: в разделе «Что показал стенд» нет ни команды, ни признака проверки`);
      continue;
    }

    // Обе ветки приёма должны быть опробованы: совет и простая задача.
    const councilBody = sectionBody(text, /^#{2}\s+(?:\d+\.\s*)?Что решил совет/m) ?? "";
    if (/не созывался/i.test(councilBody)) simpleRuns += 1;
    else councilRuns += 1;

    ok(`разбор ${name}: форма заполнена, стенд подтверждён`);
  }

  if (councilRuns === 0) fail("разборы: ни одного разбора через совет");
  else ok(`разборы: совет отработал в ${councilRuns} записях`);
  if (simpleRuns === 0) fail("разборы: простая задача (путь «координатор → программист») не опробована");
  else ok(`разборы: простой путь опробован в ${simpleRuns} записях`);
}

// ── 8. Скиллы проекта: у каждого есть имя и описание ───────────────────────────────────

const skillsDir = path.join(ROOT, ".claude", "skills");
const skills = existsSync(skillsDir)
  ? readdirSync(skillsDir).filter((n) => existsSync(path.join(skillsDir, n, "SKILL.md")))
  : [];
if (skills.length === 0) {
  fail("скиллы: в .claude/skills/ нет ни одного SKILL.md — программисту нечего взять кроме общего");
} else {
  for (const name of skills) {
    const text = read(path.join(".claude", "skills", name, "SKILL.md"));
    const fm = /^---\n([\s\S]*?)\n---/.exec(text);
    if (!fm) {
      fail(`скилл ${name}: нет YAML-шапки`);
      continue;
    }
    const hasName = /^name:\s*\S/m.test(fm[1]);
    const hasDesc = /^description:\s*\S/m.test(fm[1]);
    if (hasName && hasDesc) ok(`скилл ${name}: шапка с именем и описанием`);
    else fail(`скилл ${name}: в шапке нет ${!hasName ? "name" : "description"}`);
  }
}

// ── 9. Память проекта: стикер и его дома (мандат brain D-265 от 30.11) ─────────────────
//
// ⚠️ Зачем. 04.12 handoff весил 656 КБ — это не «не хватает места», а файл стал журналом.
// Решение владельца от 30.11 (D-265): потолки служебных файлов памяти ×2, handoff — стикер
// ≤16 КБ, хроника — в своём доме (ADR-0013: индекс + куски). Проверка живёт здесь, а не в
// обещании: без гейта «стикер» — слово, которое через месяц снова будет означать 656 КБ.
//
// ⚠️ Размер меряется в канонической форме (без CR): в git файл лежит с LF, а рабочая копия
// на Windows может приехать с CRLF — иначе одна и та же правка давала бы разные числа.

const MEMORY_FILES = [
  // [путь, потолок в байтах, что это, обязательный заголовок внутри]
  ["docs/SESSION_HANDOFF.md", 16_000, "стикер нити", null],
  ["docs/COMPLETED.md", 600_000, "журнал выполненного", "## Хроника сессий"],
  ["docs/PENDING_FOLLOWUPS.md", 200_000, "что заделано и что отложено", "## PENDING — будильник"],
  ["docs/GOTCHAS.md", 200_000, "индекс граблей", "## Уроки сессий"],
];
for (const [file, limit, what, marker] of MEMORY_FILES) {
  if (!existsSync(path.join(ROOT, file))) {
    fail(`память: ${file} (${what}) нет — потолок держать нечем`);
    continue;
  }
  const text = read(file);
  const size = Buffer.byteLength(text.replace(/\r/g, ""), "utf8");
  if (size > limit) {
    fail(`память: ${file} (${what}) — ${size} Б при потолке ${limit} Б: хроника снова попала в стикер`);
    continue;
  }
  if (marker && !text.includes(marker)) {
    fail(`память: ${file} (${what}) — нет раздела «${marker}»: дом пуст, а хроника ждёт своего места`);
    continue;
  }
  ok(`память: ${file} (${what}) — ${size} / ${limit} Б`);
}

// Стикер без обязательных блоков — не стикер, а пустой файл: гейт не должен пропустить
// handoff, который «под потолком», но не отвечает на вопрос «что делать дальше».
const handoffText = read("docs/SESSION_HANDOFF.md");
const REQUIRED_BLOCKS = [
  "## Что ждёт владельца",
  "## Следующие шаги разработки",
  "## Текущая нитка",
  "## Контекст",
  "## Не забыть (low-priority)",
  "## Решения владельца",
  "## Открытые вопросы владельцу",
  "## Правило продолжения",
];
const missingBlocks = REQUIRED_BLOCKS.filter((h) => !handoffText.includes(h));
if (missingBlocks.length > 0) {
  fail(`стикер: нет обязательных блоков: ${missingBlocks.join(", ")}`);
} else {
  ok(`стикер: все ${REQUIRED_BLOCKS.length} обязательных блоков на месте`);
}

// Шапка: Status, Updated, Branch и строка «что делаем сейчас» — то, что читает хук при старте
// и что правило #152 требует видеть без чтения хроники.
const missingFields = ["**Status:**", "**Updated:**", "**Branch:**", "Одной строкой"].filter(
  (f) => !handoffText.includes(f),
);
if (missingFields.length > 0) {
  fail(`стикер: в шапке нет: ${missingFields.join(", ")}`);
} else {
  ok("стикер: шапка и строка «что делаем сейчас» на месте");
}

// Дома должны быть названы в стикере: пункт живёт в своём доме, а в стикере — ссылка
// (правило совета 29.11: «каждый пункт живёт в своём доме, а в handoff лежит ссылка»).
const missingHomes = ["COMPLETED.md", "PENDING_FOLLOWUPS.md", "GOTCHAS.md"].filter(
  (h) => !handoffText.includes(h),
);
if (missingHomes.length > 0) {
  fail(`стикер: нет ссылки на дом: ${missingHomes.join(", ")}`);
} else {
  ok("стикер: дома хроники названы ссылками");
}

// Карта памяти — индекс кусков (ADR-0013): одна строка на файл, описание — в самом файле.
// Проверка на полноту: индекс, который отстаёт от папки, хуже отсутствия — новая сессия ищет
// разбор, которого в карте нет, и решает, что разбора не было.
const sessionsDir = path.join(ROOT, "docs", "sessions");
const sessionFiles = existsSync(sessionsDir)
  ? readdirSync(sessionsDir).filter((n) => n.endsWith(".md")).map((n) => n.replace(/\.md$/, ""))
  : [];
if (sessionFiles.length === 0) {
  fail("карта памяти: в docs/sessions/ нет ни одного разбора");
} else {
  const mapText = read("docs/PENDING_FOLLOWUPS.md");
  const notIndexed = sessionFiles.filter((n) => !mapText.includes(`\`${n}.md\``));
  if (notIndexed.length > 0) {
    fail(`карта памяти: не проиндексированы разборы: ${notIndexed.join(", ")}`);
  } else {
    ok(`карта памяти: все ${sessionFiles.length} разборов проиндексированы`);
  }
}

// ── итог ────────────────────────────────────────────────────────────────────────────────

if (failed > 0) {
  console.error(`\nМозг проекта: ${failed} расхождений. Линза, реестр и код разошлись.`);
  process.exit(1);
}
console.log("\nМозг проекта: связен. Линза ↔ код ↔ реестр ↔ разборы.");
