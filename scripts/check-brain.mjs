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
import { fileURLToPath } from "node:url";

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

// Стенд и гейты: карта обязана называть гейты, которые реально есть.
const GATES = ["check:assets", "check:track", "check:sampling", "check:authz", "check:brain"];
for (const gate of GATES) {
  if (!existsSync(path.join(ROOT, "scripts", `${gate.replace(":", "-")}.mjs`))) {
    fail(`линза: гейт ${gate} назван, но скрипта нет`);
  } else if (!lens.includes(gate)) {
    fail(`линза: гейт ${gate} есть в проекте, но не назван в карте`);
  } else {
    ok(`линза: гейт ${gate} назван и есть на месте`);
  }
}

// ── 5. Общие примитивы: по одному экземпляру на правило ─────────────────────────────────
//
// Линза (§3) называет общие примитивы и прямо говорит: копия примитива — дефект, и
// «проверяется гейтом, а не дисциплиной». Значит, гейт обязан ловить копию, а не только
// напоминать о ней в тексте.
//
// Проверяются два свойства каждого примитива:
//   • правило определено РОВНО ОДИН РАЗ — «export function <имя>» встречается в одном файле;
//   • потребители берут канонический экземпляр (импорт), а свою копию не держат.
//
// Искомое правило ищется по КОДУ: строки-комментарии выкидываются, иначе упоминание
// правила в объяснении («раньше здесь стояла копия…») считалось бы за копию.

/** Код без строк-комментариев: `//`, `*` (продолжение JSDoc) и `/*`. */
function codeOnly(text) {
  return text
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*");
    })
    .join("\n");
}

const SCAN_DIRS = ["lib", "collections", "components", "app", "scripts"];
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
const codeByFile = new Map(scanFiles.map((f) => [f, codeOnly(read(f))]));

const PRIMITIVES = [
  {
    what: "календарная дата суток",
    owner: "lib/day.ts",
    def: "export function utcDay",
    users: [
      ["lib/comments.ts", /from "\.\/day\.ts"/],
      ["lib/crowd-signals.ts", /from "\.\/day\.ts"/],
      ["lib/hot-numbers.ts", /from "\.\/day\.ts"/],
      ["lib/ratings.ts", /from "\.\/day\.ts"/],
      ["lib/track-maintenance.ts", /from "\.\/day\.ts"/],
      ["lib/track-trips.ts", /from "\.\/day\.ts"/],
      // Гейт тянет примитив динамическим импортом — форма другая, правило то же.
      ["scripts/check-track.mjs", /import\("\.\.\/lib\/day\.ts"\)/],
    ],
    // Своя копия правила — дефект: правка календаря в одном месте ничего не скажет
    // остальным, а расхождение суток выдаст себя разными числами за одну дату.
    copies: [["scripts/check-track.mjs", /toISOString\(\)\.slice\(0, 10\)/]],
  },
  {
    what: "нормализация текста комментария",
    owner: "lib/comment-text.ts",
    def: "export function cleanText",
    users: [
      ["lib/comments.ts", /from "\.\/comment-text\.ts"/],
      ["components/EntryComments.tsx", /from "@\/lib\/comment-text"/],
    ],
    // Копия правила у клиента расходилась с серверной: автор видел в ленте текст,
    // которого в базе нет.
    copies: [["components/EntryComments.tsx", /\.replace\(\/\\s\+\/g/]],
  },
  {
    // «Целое» и «целое, которое примет база» — разные вещи: колонки идентификаторов
    // у нас `integer` (int4), а `Number.isInteger(2147483648)` — истина. Правило одно на
    // продукт, и свой экземпляр стоял в `lib/ratings.ts` (уже закрыт) и в
    // `lib/rating-self-vote.ts` (закрыт этой сессией).
    what: "идентификатор, который примет база",
    owner: "lib/request-input.ts",
    def: "export function isDbInt",
    users: [
      ["lib/ratings.ts", /from "\.\/request-input\.ts"/],
      ["lib/rating-self-vote.ts", /from "\.\/request-input\.ts"/],
      ["lib/published-entry.ts", /from "\.\/request-input\.ts"/],
      ["lib/track-trips.ts", /from "\.\/request-input\.ts"/],
    ],
    // Своя проверка «целое» в модуле, который решает, чья это карточка: «свой экземпляр
    // правила» — это ровно тот класс, который линза называет «правка в одном месте
    // ничего не скажет остальным».
    copies: [["lib/rating-self-vote.ts", /Number\.isInteger/]],
  },
  {
    // Ловушка для ботов: «поле-ловушка заполнено → отвечаем как будто всё хорошо».
    // Правило было написано в трёх роутах и в трёх видах, а поведение у копий было одно:
    // правка формы ловушки разошлась бы по трём местам тихо — и ни одна правка ничего
    // не сказала бы остальным.
    what: "ловушка для ботов (honeypot)",
    owner: "lib/request-input.ts",
    def: "export function honeypotFilled",
    users: [
      ["app/(app)/api/order/route.ts", /honeypotFilled\(body\.website\)/],
      ["app/(app)/api/comment/route.ts", /honeypotFilled\(body\.website\)/],
      ["app/(app)/api/suggest/route.ts", /honeypotFilled\(body\.website\)/],
    ],
    // Своя проверка ловушки в роуте — копия правила. Обе формы, в которых она стояла:
    // и обрезка через `textOf`, и собственная проверка `.trim()`.
    copies: [
      ["app/(app)/api/order/route.ts", /textOf\(body\.website|body\.website\.trim\(/],
      ["app/(app)/api/comment/route.ts", /textOf\(body\.website|body\.website\.trim\(/],
      ["app/(app)/api/suggest/route.ts", /textOf\(body\.website|body\.website\.trim\(/],
    ],
  },
];

for (const p of PRIMITIVES) {
  const defined = [...codeByFile.entries()].filter(([, code]) => code.includes(p.def)).map(([f]) => f);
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

// ── итог ────────────────────────────────────────────────────────────────────────────────

if (failed > 0) {
  console.error(`\nМозг проекта: ${failed} расхождений. Линза, реестр и код разошлись.`);
  process.exit(1);
}
console.log("\nМозг проекта: связен. Линза ↔ код ↔ реестр ↔ разборы.");
