// Инварианты прав доступа, которые не доказываются схемой: их проверяет вызовом
// настоящей функции-предиката, а не чтением её текста.
//
// Почему отдельным файлом, а не ещё одной секцией `check-track.mjs`: там нужен живой
// PostgreSQL, а эти проверки — чистые функции на подставном `req`. Плюс по #125 гейт должен
// быть в CI, и `ci.yml` зовёт `check:authz` отдельно: предикат доступа может сломаться
// без единой миграции.
//
// Запуск: npm run check:authz   (базы не нужно)

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { esaLinkAllowed } from "../lib/esa-link-rule.ts";
import { Users } from "../collections/Users.ts";
import { Entries } from "../collections/Entries.ts";
import { limited, limitedSite, rateLimitSize, siteLimitSize, MAX_SITE_KEYS } from "../lib/rate-limit.ts";
import { chargeCardBudget } from "../lib/card-limit.ts";
import { isOwnCard, ownerIdOf } from "../lib/entry-owner.ts";
import { judgeOrigin } from "../lib/request-origin.ts";
import { ROOT_SITE, SITES, resolveScope } from "../lib/sites.ts";
import { safeNext, nextUrl } from "../lib/safe-next.ts";
import { decodeFlowCookie, flowCookieOptions, parseFlow } from "../lib/oidc-flow.ts";
import { acceptablePhone, createSuggestedEntry, suggestedEntryData, SUGGESTION_STATUS } from "../lib/entry-edits.ts";
import { parseLookup, parseVerifier, shareLimitKey } from "../lib/track-share.ts";
import { addWorker, rate, removeWorker } from "../lib/ratings.ts";
import {
  clearSessionCookies,
  SESSION_COOKIE,
  SESSION_COOKIE_PREFIX,
  LEGACY_SESSION_COOKIE,
  SESSION_COOKIE_OPTIONS,
} from "../lib/session-cookie.ts";
import { updateOwnCard } from "../lib/market.ts";
import { idFromText, idOf, installIdOf, isDbInt, textOf, DB_INT_MAX, DB_INT_MIN } from "../lib/request-input.ts";
import { publishedEntry } from "../lib/published-entry.ts";
import { updateMonth } from "../lib/entry-trust.ts";
import { utcDay, utcDayStart, utcDayStartOf } from "../lib/day.ts";
import { cleanText } from "../lib/comment-text.ts";
import {
  MAX_ADDRESS,
  MAX_DESCRIPTION,
  MAX_HOURS,
  MAX_PRICE_LABEL,
  MAX_PRICE_VALUE,
  MAX_PRICES,
} from "../lib/form-limits.ts";

let failed = 0;
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => { console.error(`✗ ${m}`); failed++; };
const eq = (a, b, m) => (a === b ? ok(`${m}: ${a}`) : fail(`${m}: получено ${a}, ожидалось ${b}`));

// ── 1. Привязка единого входа — только персоналу ────────────────────────────────────────
// Гейт стоит в двух местах (start выбирает режим, callback доигрывает ветку link), и
// обе реализации обязаны спрашивать одно и то же правило. Проверяем правило и обе роли.

eq(esaLinkAllowed("superadmin"), true, "link: персоналу можно");
eq(esaLinkAllowed("user"), false, "link: посетителю нельзя");
eq(esaLinkAllowed(undefined), false, "link: без роли нельзя");
eq(esaLinkAllowed(null), false, "link: null не роль");

// ── 2. Последнего супер-админа удалить нельзя ───────────────────────────────────────────
// Причина не «так аккуратнее»: пустая `users` — единственное условие, при котором
// анонимный `POST /api/users/first-register` создаёт учётку с ролью superadmin, а сид при
// пустой базе заводит admin/admin из публичного репозитория.

const del = Users.access?.delete;
if (typeof del !== "function") {
  fail("users.access.delete — не функция");
} else {
  const staffTotal = (n) => ({ totalDocs: n });
  const asRole = (role) => ({ role });

  eq(await del({ req: { user: asRole("user"), payload: { count: async () => staffTotal(5) } } }),
    false, "удаление: посетителю нельзя при любом числе сотрудников");
  eq(await del({ req: { user: null, payload: { count: async () => staffTotal(5) } } }),
    false, "удаление: гостю нельзя");
  eq(await del({ req: { user: asRole("superadmin"), payload: { count: async () => staffTotal(1) } } }),
    false, "удаление: последнего супер-админа нельзя");
  eq(await del({ req: { user: asRole("superadmin"), payload: { count: async () => staffTotal(2) } } }),
    true, "удаление: при двух супер-админах можно");

  // `count` бросил — отказ, а не пропуск: обратное значение здесь стоило бы учётки.
  eq(await del({ req: { user: asRole("superadmin"), payload: { count: async () => { throw new Error("db"); } } } }),
    false, "удаление: падение count даёт отказ, а не разрешение");
}

// ── 3. `first-register` недостижим ──────────────────────────────────────────────────────
// Payload вешает эндпоинт на любую коллекцию с `auth` безусловно; закрыт он тенью —
// статическим сегментом, который побеждает `[...slug]`. Проверяем, что тень на месте и
// действительно отвечает 404 (импорт роута — такой же вызов, какой делает Next).

for (const [slug, what] of [["first-register", "регистрация первого пользователя"],
  ["unlock", "снятие блокировки входа"]]) {
  try {
    const mod = await import(`../app/(app)/api/users/${slug}/route.ts`);
    const res = await mod.POST();
    eq(res.status, 404, `${slug}: тень отвечает 404 (${what})`);
  } catch (e) {
    fail(`${slug}: роут не импортируется или падает: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ── 4. `unlock` — только персоналу ─────────────────────────────────────────────────────
// Без этого правила Payload подставляет `defaultUnlockAccess`: он смотрит только
// `user.collection === admin.user`, то есть пропускает ЛЮБУЮ сессию `users`. Посетительская
// сессия бесплатна, а снятие блокировки обнуляет счётчик неудачных входов супер-админа —
// то есть снимает единственную защиту от подбора пароля.

const unlock = Users.access?.unlock;
if (typeof unlock !== "function") {
  fail("users.access.unlock — не задан (Payload подставит defaultUnlockAccess: любая сессия users)");
} else {
  eq(await unlock({ req: { user: { role: "superadmin", collection: "users" } } }),
    true, "unlock: персоналу можно");
  eq(await unlock({ req: { user: { role: "user", collection: "users" } } }),
    false, "unlock: посетителю нельзя даже при своей коллекции");
  eq(await unlock({ req: { user: { collection: "users" } } }),
    false, "unlock: без роли нельзя");
  eq(await unlock({ req: { user: null } }),
    false, "unlock: гостю нельзя");
}

// ── 5. Сборка действительно отдаёт эти пути нашим роутам ────────────────────────────────
// Проверка выше зовёт обработчик, но не отвечает на вопрос «кому принадлежит маршрут».
// Ответ — в манифесте сборки: пока статический сегмент побеждает `[...slug]` Payload, рядом
// с ним лежит и наш путь. Потерять его можно не только правкой кода: регенерация Payload
// перезаписывает `app/(payload)/api/[...slug]/route.ts`, и ошибка была бы молчаливой.
//
// ⚠️ На прод этот путь НЕ проверяется пробой: проверка означала бы POST на эндпоинт, который
// при пустой таблице `users` создал бы супер-админа. Проверка живёт в сборке — там тот же
// риск отсутствует, потому что никто не отвечает за POST.
const manifest = readFileSync(".next/server/app-paths-manifest.json", "utf8");
// Ключи манифеста — с путями групп: `/(app)/api/…/route`, регекспомендования `payload`
// лежат в `/route`. URL получается вырезанием группы и суффикса.
const own = new Set(
  Object.keys(JSON.parse(manifest)).map((k) => k.replace(/^\/[^/]*(?=\/)/, "").replace(/\/route$/, "")),
);
for (const p of ["/api/users/first-register", "/api/users/unlock"]) {
  eq(own.has(p), true, `сборка: ${p} принадлежит нашему роуту, а не catch-all Payload`);
}
eq(own.has("/api/[...slug]"), true, "сборка: catch-all Payload на месте (остальное API не сломано)");

// ── 6. Потолок нельзя обнулить массой чужих ключей ──────────────────────────────────────
// Раньше при переполнении памяти карта счётчиков очищалась ЦЕЛИКОМ, и атакующий, чередуя
// ~5000 ключей, которые задаёт сам (`cmt-act:<commentId>` — целое число), обнулял лимиты
// всех ресурсов разом: поездок, ссылок, комментариев.
//
// ⚠️ Что именно здесь проверяется, а что НЕ проверяется — сказано прямо, потому что
// разница неочевидна. Проверяются два достижимых свойства:
//
//   1. счётчик, к которому обращаются ПОСЛЕ начала флуда, переживает флуд (при `clear()`
//      он обнулялся — это и была дыра);
//   2. память ограничена: после шести тысяч чужих ключей их не шесть тысяч в карте.
//
// НЕ проверяется (и не обещается): что ПОРЕСУРСНЫЙ счётчик, заведённый ДО флуда, выживет.
// В карте конечного размера он вытесняется первым — по порядку последнего обращения он самый
// старый. Это ЕГО правило: ключ такого счётчика задаёт клиент, и память ограничена.
//
// ⚠️ А вот про общие (сайтовые) полки здесь было написано обратное — и это было ЛОЖЬЮ:
// «при настоящем флуде защиту держат общие потолки на фиксированных ключах (`cmt:all`,
// `karma:all`, `sig:all`, `rate:all`) — их handful, они не вытесняются и переживают всё».
// Код делал противоположное: вытеснение шло по порядку последнего обращения, а общую полку бьют
// реже всех — значит под флудом по чужим ключам она оказывалась самой старой и вытеснялась
// ПЕРВОЙ. Флуд по ~5000 ключей, которые задаёт клиент (идентификатор комментария из тела
// запроса), обнулял счётчики ВСЕХ общих полок разом — и защита сайта от нагрузки исчезала
// ровно тогда, когда была нужна. Проверка ниже этого увидеть не могла: она била полку
// КАЖДЫМ запросом флуда, а такая полка — самая свежая, и потому выживала.
//
// Теперь общая полка лежит в своей карте (`limitedSite`, `lib/rate-limit.ts`) и вытеснением не
// трогается. Проверяется это поведением — в разделе 6.2.

{
  const t0 = 1_000_000;
  const sizeBefore = rateLimitSize();

  // Потолок, который должны выбить.
  for (let i = 0; i < 3; i++) eq(limited("жертва-старая", 3, 60_000, t0), false, `потолок: наполнение ${i + 1}/3`);
  eq(limited("жертва-старая", 3, 60_000, t0), true, "потолок: счётчик сработал");

  // Флуд по тысячам чужих ключей — то, чем лимиты обнуляли раньше.
  for (let i = 0; i < 6000; i++) limited(`мусор:${i}`, 1, 60_000, t0 + i);
  eq(rateLimitSize() - sizeBefore <= 5000 + 1, true,
    `потолок: память ограничена (${rateLimitSize() - sizeBefore} ключей на 6000 запросов)`);

  // Счётчик, которого коснулись ПОСЛЕ флуда, обязан выстоять.
  eq(limited("жертва-свежая", 1, 60_000, t0 + 9000), false, "потолок: свежий ключ считается");
  eq(limited("жертва-свежая", 1, 60_000, t0 + 9000), true,
    "потолок: чужой флуд не обнулил счётчик, взятый после него");
}

// ⚠️ Срок счётчика — СВОЙ у каждого ключа, и вытеснение не имеет права применять к
// почасовой полке минутный срок чужого ключа.
//
// Прежде вытеснение считало истёкшим любой ключ, которому «исполнилась минута», — по
// времени начала его окна. Почасовые полки (`cmt:all`, `karma:all`, `sig:all`,
// `rate:all`, `cmt:report`) живут час, и такая полка истекала через минуту работы:
// вытеснение обнуляло её счётчик, пока окно ещё шло. Лимит с часовым сроком, обнулённый
// на второй минуте, — это не лимит.
//
// Здесь полку бьют тем же потоком, что и чужие ключи, — то есть ровно то, что делает
// настоящий флуд по своему эндпоинту.
{
  const t1 = 5_000_000;
  const HOUR = 60 * 60_000;
  // Потолок выше числа обращений во флуде — чтобы по счётчику было видно, СБРОСИЛСЯ он
  // или нет: сбросившийся счётчик начал бы заново и потолок не выбил бы.
  const MAXH = 6000;

  // Флуд: тысячи чужих ключей (все живые — их окна не истекли) и почасовая полка,
  // которую бьют каждый запрос.
  for (let i = 0; i < 6000; i++) {
    limited(`час-мусор:${i}`, 1, 60_000, t1 + i);
    limited("час:полка", MAXH, HOUR, t1 + i);
  }

  // Полка получила 6000 обращений при потолке 6000: следующее обращение обязано его
  // превысить. Вытеснение не имеет права съесть живой счётчик, к которому обращаются.
  eq(limited("час:полка", MAXH, HOUR, t1 + 6000), true,
    "почасовая полка: флуд не обнулил счётчик, к которому обращались");

  // Память при этом ограничена — вытеснение продолжало работать.
  eq(rateLimitSize() <= 5000 + 1, true,
    `почасовая полка: память ограничена (${rateLimitSize()} ключей)`);
}

// ⚠️ Срок счётчика — СВОЙ у каждого ключа, и «продление окна» не имеет права считать по
// сроку ТЕКУЩЕГО вызова.
//
// Модуль обещает одно условие истёкшего ключа (см. `evict`, который вытесняет по
// `h.winMs` — по сроку самого ключа). Продление окна считало по `windowMs` текущего
// вызова, то есть по ДРУГОМУ числу. Разойтись они могут, когда один и тот же ключ
// позовут с разной длиной окна: вытеснение считает его истёкшим по своему сроку, а
// `limited` продлевает по сроку вызова — и счётчик обнуляется вытеснением ровно тогда,
// когда лимит по правилу ещё жив.
//
// Сегодня у каждого ключа в проекте ровно один срок, поэтому правка поведения не меняет —
// она убирает расхождение между обещанием и кодом. Проверка ниже бьёт по ключу с минутным
// окном ЧЕРЕЗ вызов с часовым окном: если бы срок брался у вызова, счётчик жил бы час.
{
  const t2 = 9_000_000;
  const MIN = 60_000;
  const HOUR = 60 * 60_000;
  eq(limited("срок-свой", 1, MIN, t2), false, "срок ключа: первый вызов");
  eq(limited("срок-свой", 1, MIN, t2), true, "срок ключа: потолок выбит");
  eq(limited("срок-свой", 1, HOUR, t2 + MIN + 1), false,
    "срок ключа: истёкло по СВОЕМУ окну (минута), а не по окну вызова (час)");
}

// ── 6.1 Потолок карточки списывается только тем запросом, который доказал, что карточка есть ─
//
// ⚠️ Что здесь. Потолок карточки живёт ключом «<правило>:<entryId>», а идентификатор
// карточки приходит ИЗ ТЕЛА запроса. Пока потолок списывался ДО подтверждения карточки,
// любой анонимный посетитель мог выжечь лимит чужой карточки (120 запросов в минуту к
// произвольному целому числу), а её посетитель получал 429 — то есть интерфейс врал человеку
// о состоянии.
//
// Правило одно — `lib/card-limit.ts`: подтверждение и списание в одной функции. Проверяется
// вызовом настоящей функции, а не чтением её текста: счётчик — тот же, что у настоящего
// потолка (`lib/rate-limit.ts`), и общий потолок сайта помощник не трогает.
{
  const CARD = 987_654;
  const MAX = 5;
  const PREFIX = "гейт-карточка";
  const present = async () => ({ id: CARD });
  const absent = async () => null;

  // Чужие запросы к несуществующей карточке — many, и ни один не должен тронуть её потолок.
  for (let i = 0; i < MAX * 3; i++) {
    const r = await chargeCardBudget(PREFIX, CARD, MAX, absent);
    if (r.over) fail("потолок карточки: запрос к несуществующей карточке вернул «слишком часто»");
  }
  const first = await chargeCardBudget(PREFIX, CARD, MAX, present);
  eq(first.over, false, "потолок карточки: запросы к несуществующей карточке не выжгли лимит карточки");
  eq(first.card?.id, CARD, "потолок карточки: карточка вернулась");

  // Существующая карточка — потолок тратит: на MAX+1-м обращении он выбран.
  let last = null;
  for (let i = 0; i < MAX; i++) last = await chargeCardBudget(PREFIX, CARD, MAX, present);
  eq(last?.over, true, "потолок карточки: потолок карточки выбран на лишнем обращении");
  eq(last?.card, null, "потолок карточки: при выбранном потолке карточка не возвращается");

  // Ключ потолка карточки — канонический: «<правило>:<entryId>». Проверяется тем же
  // счётчиком, что и настоящий потолок: значит правило (форма ключа) — одно, а не
  // копия в потребителе.
  const CARD2 = 555_777;
  await chargeCardBudget(PREFIX, CARD2, MAX, present);
  eq(limited(`${PREFIX}:${CARD2}`, 1), true, "потолок карточки: ключ — «<правило>:<entryId>», счётчик общий");
  // Общая полка сайта — ДРУГОЕ правило и другое место: помощник (потолок карточки) её не
  // трогает, и живёт она в своей карте (`limitedSite`, `lib/rate-limit.ts`).
  const siteBefore = siteLimitSize();
  await chargeCardBudget(PREFIX, CARD2, MAX, present);
  eq(siteLimitSize(), siteBefore, "потолок карточки: общие полки сайта не тронуты");
  eq(limitedSite(`${PREFIX}:all`, 1), false, "потолок карточки: общая полка сайта не тронута");
}

// ── 6.2 Общая (сайтовая) полка переживает флуд по чужим ключам ───────────────────────────
//
// ⚠️ Что здесь. Общая полка защищает сайт от нагрузки и живёт на фиксированном ключе.
// Пока она лежала в одной карте с поресурсными счётчиками, вытеснение по порядку
// последнего обращения сносило её ПЕРВОЙ: флуд по чужим ключам делал её самой старой.
// Клиентский флуд обнулял счётчик общей полки — и потолок «шестьдесят комментариев в час на
// весь сайт» переставал считать, то есть защита исчезала ровно тогда, когда была нужна.
//
// ⚠️ Проверка — НА ЖИВОМ СЧЁТЧИКЕ, а не на тексте модуля. Полка набирает счётчик ДО флуда,
// флуд идёт по тысячам ЧУЖИХ ключей (общую полку он не трогает — она в своей карте), и полка
// обязана пережить флуд. На старом коде (общая полка в общей карте) здесь краснеет.
//
// ⚠️ Ключи флуда задаёт клиент: идентификатор комментария приходит из тела запроса
// (`cmt-act:<commentId>`, `app/(app)/api/comment/route.ts`), и такой ключ стоит копейки —
// ни базы, ни записи.
{
  const t = 20_000_000;
  const HOUR = 60 * 60_000;
  const MAXH = 3;
  const SHELF = "гейт:общая-полка";

  for (let i = 0; i < MAXH; i++) {
    eq(limitedSite(SHELF, MAXH, HOUR, t), false, `общая полка: наполнение ${i + 1}/${MAXH}`);
  }
  eq(limitedSite(SHELF, MAXH, HOUR, t), true, "общая полка: потолок сработал");

  // Флуд по тысячам чужих ключей — то, чем лимиты обнуляли раньше. Общую полку он не трогает.
  const siteBefore = siteLimitSize();
  for (let i = 0; i < 6000; i++) limited(`гейт-мусор:${i}`, 1, 60_000, t + i);

  eq(limitedSite(SHELF, MAXH, HOUR, t + 7000), true,
    "общая полка: флуд по чужим ключам не обнулил счётчик сайта");
  eq(rateLimitSize() <= 5000 + 1, true, `общая полка: память ограничена (${rateLimitSize()} ключей)`);
  eq(siteLimitSize(), siteBefore, "общая полка: флуд по чужим ключам не завёл новых полок");
  eq(siteLimitSize() <= MAX_SITE_KEYS, true, `общая полка: карта полок ограничена (${siteLimitSize()})`);
}

// ── 7. Владелец не оценивает свою карточку ──────────────────────────────────────────────
// Правило одно на две формы значения `owner` (число при depth: 0 и объект отношения при
// большей глубине) и на четыре формы id сессии. Что НЕ закрыто — см. lib/entry-owner.ts:
// вышедший из аккаунта владелец остаётся анонимным, и это решение владельца про анонимные
// голоса, а не изъян гейта.

{
  const S = "Позвони";
  eq(isOwnCard(7, 7), true, "звёзды: владелец не оценивает себя");
  eq(isOwnCard(7, "7"), true, "звёзды: id сессии строкой — тот же человек");
  eq(isOwnCard(7, { id: 7 }), true, "звёзды: отношение объектом — тот же человек");
  eq(isOwnCard({ id: 7 }, 7), true, "звёзды: владелец объектом — тот же человек");
  eq(isOwnCard(7, 8), false, "звёзды: постороннему можно");
  eq(isOwnCard(7, null), false, "звёзды: анонимному можно (решение владельца)");
  eq(isOwnCard(7, undefined), false, "звёзды: без сессии — не самооценка");
  eq(isOwnCard(null, 7), false, "звёзды: без владельца решает гейт кабинета, а не это правило");
  eq(isOwnCard(7, {}), false, "звёзды: пустой id сессии — не самооценка");

  // ⚠️ «Целое» и «целое, которое примет база» — разные вещи. Колонки идентификаторов у нас
  // `integer` (int4), а `Number.isInteger(2147483648)` — истина. Правило одно на продукт
  // (`isDbInt` в `lib/request-input.ts`), и здесь стоял свой экземпляр: `Number.isInteger`
  // плюс своя ветка для цифровой строки.
  //
  // Значение вне int4 не может прийти из базы — но может прийти из чужого ответа, и раньше
  // оно молча проходило как «идентификатор». Теперь решение принимает канонический
  // примитив, а местным остаётся только ФОРМА значения (строка, объект отношения).
  eq(isOwnCard(7, 7.5), false, "звёзды: дробный id — не идентификатор");
  eq(isOwnCard(7, "abc"), false, "звёзды: нечисловая строка — не идентификатор");
  eq(isOwnCard(7, ""), false, "звёзды: пустая строка — не идентификатор");
  eq(isOwnCard(DB_INT_MAX, DB_INT_MAX), true, "звёзды: верхняя граница int4 — тот же человек");
  eq(isOwnCard(DB_INT_MAX + 1, DB_INT_MAX + 1), false,
    "звёзды: id за пределом int4 — не идентификатор (Number.isInteger тут истина)");
  eq(isOwnCard(String(DB_INT_MAX + 1), String(DB_INT_MAX + 1)), false,
    "звёзды: id за пределом int4 строкой — тоже не идентификатор");

  // Тот же разбор значения — отдельной функцией: «кто владелец» нужен и сам по себе
  // (витрина решает, рисувать ли виджет звёзд), и без сверки с сессией.
  //
  // ⚠️ Правило «владелец — это число или объект» было написано в трёх местах и в трёх
  // видах: в `lib/market.ts` (`Number(cur.owner) !== userId`), здесь и в
  // `components/DirectoryList.tsx`. Теперь оно одно — в `lib/entry-owner.ts`, а гейт
  // `check:brain` следит, чтобы копия не появилась снова.
  eq(ownerIdOf(7), 7, "владелец карточки: число — само себе идентификатор");
  eq(ownerIdOf({ id: 7 }), 7, "владелец карточки: объект отношения — берём его id");
  eq(ownerIdOf("7"), 7, "владелец карточки: числовая строка — тот же идентификатор");
  eq(ownerIdOf(null), null, "владелец карточки: владельца нет — это не идентификатор");
  eq(ownerIdOf(undefined), null, "владелец карточки: поля нет — это не идентификатор");
  eq(ownerIdOf("abc"), null, "владелец карточки: нечисловая строка — не идентификатор");
  eq(ownerIdOf(7.5), null, "владелец карточки: дробный id — не идентификатор");
  eq(ownerIdOf(DB_INT_MAX + 1), null, "владелец карточки: id за пределом int4 — не идентификатор");
}

// ── 8. Чужая страница не пишет от имени вошедшего ───────────────────────────────────────
// Та же беда, что с предикатами выше: правило, размазанное по прокси, не проверить
// таблицей. Поэтому `judgeOrigin` — чистая функция, а здесь её гоняют случаями. Главный из
// них — сосед по `вмалмыже.рф`: его `Origin` не наш, и запрос обязан получить отказ, хотя
// кука браузером будет приложена (он same-site).
//
// Что НЕ проверяется: реальное поведение браузера (приложит ли он куку и `Origin`) — это
// измеряется живой попыткой, а не таблицей. Здесь проверяется наше решение.

{
  const live = SITES.filter((s) => s.live);
  const root = live[0];
  const sibling = live[1];
  const planned = SITES.find((s) => !s.live);
  const zone = root.host.split(".").slice(-2).join(".");
  const base = { method: "POST", fetchSite: null, host: root.host, production: true };

  eq(judgeOrigin({ ...base, method: "GET", origin: `https://evil.${zone}` }).allowed, true,
    "origin: чтение не проверяем (иначе встанут переходы)");
  eq(judgeOrigin({ ...base, method: "HEAD", origin: `https://evil.${zone}` }).allowed, true,
    "origin: HEAD не проверяем");
  eq(judgeOrigin({ ...base, origin: null }).allowed, true,
    "origin: без Origin и без Sec-Fetch-Site пускаем (curl, проба, смоук)");
  eq(judgeOrigin({ ...base, origin: null, fetchSite: "same-origin" }).allowed, true,
    "origin: старый браузер без Origin, но сам сказал same-origin — пускаем");
  eq(judgeOrigin({ ...base, origin: null, fetchSite: "cross-site" }).allowed, false,
    "origin: без Origin, но браузер сказал cross-site — отказ");
  eq(judgeOrigin({ ...base, origin: null, fetchSite: "same-site" }).allowed, false,
    "origin: без Origin, но браузер сказал same-site — отказ");

  eq(judgeOrigin({ ...base, origin: `https://${root.host}` }).allowed, true,
    "origin: свой же адрес — same-origin");
  eq(judgeOrigin({ ...base, origin: `https://${root.host.toUpperCase()}` }).allowed, true,
    "origin: регистр в Origin не обманывает сравнение");
  eq(judgeOrigin({ ...base, origin: `http://localhost:3000`, host: `localhost:3000` }).allowed, true,
    "origin: dev на localhost — same-origin по Host");

  if (sibling) {
    eq(judgeOrigin({ ...base, origin: `https://${sibling.host}` }).allowed, true,
      "origin: соседнее живое лицо матрёшки — свои");
  }
  if (planned) {
    eq(judgeOrigin({ ...base, origin: `https://${planned.host}` }).allowed, false,
      "origin: домен из реестра, но не живой — отказ (нет ни DNS, ни сертификата)");
  }

  eq(judgeOrigin({ ...base, origin: `https://sabantuy.${zone}` }).allowed, false,
    "origin: сосед по зоне (same-site, кука уйдёт) — отказ");
  eq(judgeOrigin({ ...base, origin: `https://${root.host.replace(/^[^.]+\./, "злой.")}` }).allowed, false,
    "origin: чужое лицо зоны — отказ");
  eq(judgeOrigin({ ...base, origin: "null" }).allowed, false,
    "origin: `null` из sandbox-iframe — отказ");
  eq(judgeOrigin({ ...base, origin: "не-url" }).allowed, false,
    "origin: неразбираемый Origin — отказ");
  eq(judgeOrigin({ ...base, origin: "file:///etc/passwd" }).allowed, false,
    "origin: не-http схема — отказ");

  eq(judgeOrigin({ ...base, production: false, origin: "http://localhost:3001", host: "127.0.0.1:3000" }).allowed,
    true, "origin: dev — loopback любого порта");
  eq(judgeOrigin({ ...base, production: true, origin: "http://localhost:3001", host: "127.0.0.1:3000" }).allowed,
    false, "origin: на проде loopback не своё");
}

// ── 9. После входа нас отправляют только на свой путь ─────────────────────────────────
//
// `next` приходит из адресной строки, то есть целиком подконтролен человеку. Если бы
// вернули его как есть, вход через ЕСА стал бы открытым редиректом: ссылка вида
// `/api/auth/oidc/start?next=//чужой.домен` увела бы посетителя с нашего домена на чужой
// с нашим префиксом доверия. Правило живёт в `safeNext`, и до 19.11 его никто не звал:
// в таблице путей его не было вовсе, а гейт молчал.
//
// ⚠️ Проверка — ПО РЕЗУЛЬТАТУ, а не по форме. Разбор адреса (WHATWG URL) ВЫБРАСЫВАЕТ из
// строки табуляцию и перевод строки, и «/» + TAB + «/» превращается в «//» — то есть в
// адрес с чужим хостом. Старая проверка смотрела на строку и такой путь выпускала:
// `?next=%09%2Fevil.example` клался в куку прохода, и после УСПЕШНОГО входа через ЕСА
// человек уходил с нашего домена на чужой.
//
// Что НЕ проверяется: живой браузер. Проверяется решение — какой путь вообще можно
// вернуть. Правило разрешает любой путь этого хоста, включая `/api/...`: редирект внутри
// своего сайта дырой не является.

eq(safeNext("/kabinet"), "/kabinet", "путь возврата: свой путь принимается");
eq(safeNext("/"), "/", "путь возврата: корень принимается");
eq(safeNext("/nomera?cat=gos"), "/nomera?cat=gos", "путь возврата: с запросом принимается");
eq(safeNext("//чужой.домен"), undefined, "путь возврата: протокол-относительный URL — не путь (открытый редирект)");
eq(safeNext("https://чужой.домен/x"), undefined, "путь возврата: абсолютный URL отвергнут");
eq(safeNext("http://чужой.домен"), undefined, "путь возврата: абсолютный URL без пути отвергнут");
eq(safeNext("/\\чужой.домен"), undefined, "путь возврата: обратный слэш отвергнут");
eq(safeNext("кабинет"), undefined, "путь возврата: без ведущего слэша — не путь");
eq(safeNext(""), undefined, "путь возврата: пусто — не путь");
eq(safeNext(null), undefined, "путь возврата: нет параметра — не путь");
eq(safeNext("/" + "a".repeat(512)), undefined, "путь возврата: длиннее 512 символов отвергнут");
eq(safeNext("/" + "a".repeat(511)), "/" + "a".repeat(511), "путь возврата: ровно 512 символов принимается");

// ⚠️ Управляющий символ внутри пути. Табуляция, перевод строки и возврат каретки
// выбрасываются разбором адрера, и «/\t/чужой.домен» становится адресом с чужим хостом.
// На СТАРОЙ реализации здесь возвращался сам путь — гейт это и ловил.
for (const [name, raw] of [
  ["табуляция", "/\t/чужой.домен"],
  ["перевод строки", "/\n/чужой.домен"],
  ["возврат каретки", "/\r/чужой.домен"],
  ["табуляция в конце", "/кабинет\t"],
  ["вертикальная табуляция", "/\v/чужой.домен"],
  ["форма подачи", "/\f/чужой.домен"],
]) {
  eq(safeNext(raw), undefined, `путь возврата: ${name} — не путь`);
}

// ⚠️ ГЛАВНОЕ: проверяется не «как выглядит строка», а куда ведёт адрес из неё. Ссылка
// вида `/api/auth/oidc/start?next=%09%2Fevil.example` — это ровно тот случай: человек
// проходит вход через ЕСА на нашем домене, а уходит на чужой.
{
  const live = SITES.filter((s) => s.live);
  const origin = `https://${live[0].host}`;
  for (const raw of [
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "/\t\t/evil.example",
    "//evil.example",
    "/\\evil.example",
    "https://evil.example",
  ]) {
    const resolved = new URL(safeNext(raw) ?? "/", origin);
    eq(resolved.origin, origin, `путь возврата: адрес из «${JSON.stringify(raw)}» остаётся на нашем домене`);
    const built = nextUrl(origin, raw, "/");
    eq(built.origin, origin, `путь возврата: nextUrl из «${JSON.stringify(raw)}» остаётся на нашем домене`);
    eq(built.href, `${origin}/`, `путь возврата: nextUrl из «${JSON.stringify(raw)}» ведёт на корень`);
  }
  // Обычные пути ведут туда же, куда вели раньше: поведение не изменилось.
  eq(nextUrl(origin, "/kabinet", "/").href, `${origin}/kabinet`, "путь возврата: свой путь — как было");
  eq(nextUrl(origin, "/nomera?cat=gos", "/").href, `${origin}/nomera?cat=gos`, "путь возврата: путь с запросом — как было");
  eq(nextUrl(origin, undefined, "/admin").href, `${origin}/admin`, "путь возврата: нет пути — запасной");
  eq(nextUrl(origin, null, "/").href, `${origin}/`, "путь возврата: нет пути — корень");
  eq(nextUrl(origin, "", "/").href, `${origin}/`, "путь возврата: пустой путь — корень");
}

// Кука прохода входа несёт `state`, `nonce`, PKCE-верификатор и путь возврата — она секрет
// по содержанию. Атрибуты задаются в `lib/oidc-flow.ts` (`flowCookieOptions`); раньше они
// были объявлены здесь как непроверенные гейтом («модуль тянет `publicOrigin`, а тот —
// `./sites` без расширения, то есть поднимается только сборщиком»). Теперь цепочка
// импортов с расширениями, и атрибуты проверяются в §14.

// ── 10. Номер в очередь правок — это номер ─────────────────────────────────────────────
//
// `acceptablePhone` отсекает то, что не является номером, ДО записи в очередь правок
// (роут `/api/suggest`). Это не фильтр красоты: ключ номера (`phoneKey`) связывает карму,
// комментарии и рейтинг, и мусорный «номер» в очереди размножил бы связки.

eq(acceptablePhone("+7 (912) 000-00-00"), true, "номер в очередь правок: нормальный номер принимается");
eq(acceptablePhone("9120000000"), true, "номер в очередь правок: без плюса принимается");
eq(acceptablePhone("8 912 000-00-00"), true, "номер в очередь правок: с восьмёркой принимается");
eq(acceptablePhone("1234"), false, "номер в очередь правок: меньше пяти цифр — не номер");
eq(acceptablePhone("по договору"), false, "номер в очередь правок: не номер");
eq(acceptablePhone(""), false, "номер в очередь правок: пусто — не номер");

// ── 11. Снятие сессионной куки ──────────────────────────────────────────────────────────
//
// Выход и удаление аккаунта снимают куку вручную (в `logout` и `account/delete`).
// Если снятие перестанет работать, браузер продолжит слать мёртвый токен — и, что хуже,
// префикс `__Host-` перестанет быть защитой: кука без `Secure` и без `Path=/` браузером
// не принимается, и сессия «намертво» остаётся в браузере человека.
//
// ⚠️ Класс #285: префикс `__Host-` держится на ТРЁХ местах сразу — `cookiePrefix` в
// `payload.config.ts`, атрибуты в `collections/Users.ts` и эти константы. Сходимость
// проверяется здесь; правка одного места без другого ломает вход в админку («вошёл —
// снова форма») без единой ошибки в журнале.

{
  const setCalls = [];
  const fakeRes = { cookies: { set: (name, value, opts) => setCalls.push({ name, value, opts }) } };
  clearSessionCookies(fakeRes);
  eq(setCalls.length, 2, "снятие куки: обе — новая и старого имени");
  eq(setCalls[0].name, SESSION_COOKIE, "снятие куки: первой гасится новая");
  eq(setCalls[1].name, LEGACY_SESSION_COOKIE, "снятие куки: второй гасится старая (до 11.09)");
  eq(setCalls.every((c) => c.opts.maxAge === 0), true, "снятие куки: maxAge=0 — кука гаснется, а не меняется");
  eq(setCalls.every((c) => c.value === ""), true, "снятие куки: значение пустое");
  eq(setCalls.every((c) => c.opts.path === "/"), true, "снятие куки: Path=/ — гасится ровно та, что ставилась");
  eq(setCalls.every((c) => c.opts.domain === undefined), true, "снятие куки: без Domain");
  eq(SESSION_COOKIE_PREFIX, "__Host-payload", "префикс сессионной куки: __Host-");
  eq(SESSION_COOKIE.startsWith("__Host-"), true, "имя сессионной куки несёт префикс __Host-");
  eq(SESSION_COOKIE_OPTIONS.secure, true, "сессионная кука: Secure всегда");
  eq(SESSION_COOKIE_OPTIONS.httpOnly, true, "сессионная кука: httpOnly");
  eq(SESSION_COOKIE_OPTIONS.path, "/", "сессионная кука: Path=/");
  eq(SESSION_COOKIE_OPTIONS.domain, undefined, "сессионная кука: без Domain — иначе __Host- её не примет");
}

// ── 12. Правка карточки — только своей, и только разрешённых полей ────────────────────
//
// `updateOwnCard` — единственный путь, где владелец меняет карточку сам (роут
// `/api/cabinet`). Два риска, и оба здесь проверяются: правка ЧУЖОЙ карточки (сверка
// владельца ДО записи — иначе `overrideAccess: true` в `payload.update` записал бы что
// угодно) и правка ПОЛЯ, которое владельцу не принадлежит (статус публикации, название).

{
  const updates = [];
  // ⚠️ Контракт чтения записи — `find`, а не `findByID`: у владельца правила
  // (`readEntryForStaff`, `lib/entry-read.ts`) «записи нет» и «не прочиталось» различаются
  // САМИ, потому что `find` на отсутствующей записи не возвращает документов, а на ошибке
  // базы бросает. Заглушка повторяет это: пустой список — «записи нет».
  const payload = {
    find: async ({ where }) => ({
      docs:
        where?.id?.equals === 7
          ? [{ id: 7, owner: 42 }]
          : where?.id?.equals === 8
            ? [{ id: 8, owner: 99 }]
            : [],
    }),
    update: async (args) => {
      updates.push(args);
      return { docs: [] };
    },
  };

  eq((await updateOwnCard(payload, 42, 7, { description: "  своё описание  " })).ok, true,
    "правка карточки: владелец своей карточки — можно");
  eq(updates.length, 1, "правка карточки: запись одна");
  eq(updates[0].collection, "entries", "правка карточки: пишем в entries");
  eq(updates[0].id, 7, "правка карточки: та самая карточка");
  eq(updates[0].data.description, "своё описание", "правка карточки: текст обрезан по краям");
  eq("status" in updates[0].data, false, "правка карточки: статус публикации не трогаем");
  eq("name" in updates[0].data, false, "правка карточки: название не трогаем");
  eq("owner" in updates[0].data, false, "правка карточки: владельца не трогаем");

  eq((await updateOwnCard(payload, 42, 8, { description: "подмена" })).ok, false,
    "правка карточки: чужая карточка — отказ");
  eq(updates.length, 1, "правка карточки: чужую карточку не пишем (записи не добавилось)");

  eq((await updateOwnCard(payload, 42, 99, { description: "нет такой" })).ok, false,
    "правка карточки: несуществующей карточки — отказ");
  eq(updates.length, 1, "правка карточки: несуществующую тоже не пишем");

  // ⚠️ СБОЙ ЧТЕНИЯ — не «не ваша карточка».
  //
  // Чем это обернулось. Чтение было обёрнуто в `.catch(() => null)`, и ошибка чтения
  // (оборвалось соединение с базой) отдавалась как «карточки нет» — то есть владелец получал
  // 403 «Это не ваша карточка» на запрос, который на самом деле ничего не прочитал. Ему врали
  // о причине, а его правка молча терялась.
  //
  // Теперь ошибка чтения уходит наверх: человек видит честное «Не сохранилось — попробуйте
  // ещё раз», а карточка остаётся в том виде, в каком он её оставил.
  {
    const broken = {
      find: async () => { throw new Error("соединение с базой оборвано"); },
      update: async (args) => { updates.push(args); return { docs: [] }; },
    };
    let failed = null;
    try {
      await updateOwnCard(broken, 42, 7, { description: "при сбое чтения" });
    } catch (e) {
      failed = String(e?.message ?? e);
    }
    eq(failed !== null, true, "сбой чтения не выдаётся за «не ваша карточка» — правка падает");
    eq(updates.length, 1, "и в карточку при сбое чтения ничего не записано");
  }
}

// ── 12a. Границы формы карточки — обрезка ровно по тем числам, что и раньше ─────────────
//
// ⚠️ Правка перевела числа границ в `lib/form-limits.ts` (одно место вместо двух-трёх),
// и внешнее поведение обязано остаться прежним ДО СИМВОЛЯ. Проверка зовёт настоящую
// функцию с подставным payload и меряет, что именно попало в запись: обрезка по краям,
// потолок цен, длины полей.
//
// Это не «проверка константы на равенство» (такая проверка заморозила бы числа и мешала
// владельцу их менять) — это проверка ПОВЕДЕНИЯ: столько-то символов обрезано, столько-то
// цен записано.
{
  const updates = [];
  const payload = {
    find: async () => ({ docs: [{ id: 7, owner: 42, phones: [] }] }),
    update: async (args) => {
      updates.push(args);
      return { docs: [] };
    },
  };

  const longPrices = Array.from({ length: MAX_PRICES + 5 }, (_, i) => ({
    label: `Цена ${i}`,
    value: "от 100 ₽",
  }));
  await updateOwnCard(payload, 42, 7, {
    description: "я".repeat(MAX_DESCRIPTION + 40),
    address: "у".repeat(MAX_ADDRESS + 40),
    hours: "ч".repeat(MAX_HOURS + 40),
    prices: longPrices,
  });
  const data = updates[updates.length - 1].data;

  eq(data.description.length, MAX_DESCRIPTION, "граница формы: описание обрезано по потолку");
  eq(data.address.length, MAX_ADDRESS, "граница формы: адрес обрезан по потолку");
  eq(data.hours.length, MAX_HOURS, "граница формы: часы обрезаны по потолку");
  eq(data.prices.length, MAX_PRICES, "граница формы: цен записано ровно до потолка");
  eq(data.prices[0].label, "Цена 0", "граница формы: первые цены не тронуты");

  await updateOwnCard(payload, 42, 7, {
    prices: [{ label: "я".repeat(MAX_PRICE_LABEL + 20), value: "я".repeat(MAX_PRICE_VALUE + 20) }],
  });
  const one = updates[updates.length - 1].data.prices[0];
  eq(one.label.length, MAX_PRICE_LABEL, "граница формы: название цены обрезано по потолку");
  eq(one.value.length, MAX_PRICE_VALUE, "граница формы: значение цены обрезано по потолку");

  // Пустой список цен — это решение владельца «убрать все», а не «не трогать».
  await updateOwnCard(payload, 42, 7, { prices: [] });
  eq(updates[updates.length - 1].data.prices.length, 0,
    "граница формы: пустой список цен затирает цены, а не молчит");
}

// ── 12b. Правда о сохранении цен: неполная цена не сохраняется — и об этом сказано ──────
//
// ⚠️ Что было. Правило «какая строка считается ценой» отбрасывало строку без заполненной
// части (у карточки оба поля обязательны — такую цену сохранить нельзя), а ответ модуля и
// роута был «да/нет»: владелец видел «Сохранено» при пропавших ценах, и после перезагрузки
// страницы цен не было.
//
// Это проверка ПОВЕДЕНИЯ, а не константы: неполная цена не пишется в базу, а сервер
// возвращает, сколько строк отбросил и почему (не заполнено / не поместилось в потолок).

{
  const updates = [];
  const payload = {
    find: async () => ({ docs: [{ id: 7, owner: 42, phones: [] }] }),
    update: async (args) => {
      updates.push(args);
      return { docs: [] };
    },
  };

  const r = await updateOwnCard(payload, 42, 7, {
    prices: [
      { label: "по городу", value: "от 100 ₽" },
      { label: "подъезд", value: "" },
      { label: "", value: "от 50 ₽" },
      { label: "   ", value: "от 50 ₽" },
    ],
  });
  eq(r.ok, true, "цены: сохранение своей карточки — можно");
  eq(updates[updates.length - 1].data.prices.length, 1, "цены: неполные строки в базу не попали");
  eq(updates[updates.length - 1].data.prices[0].label, "по городу", "цены: полная цена на месте");
  eq(r.incomplete, 3, "цены: сервер сказал, сколько строк отброшено за неполноту");
  eq(r.dropped, 3, "цены: отброшенные посчитаны все");
  eq(r.prices.length, 1, "цены: в ответе — что сохранилось");

  // Потолок цен — по-прежнему потолок, и строки сверх него тоже считаются отброшенными.
  const many = Array.from({ length: MAX_PRICES + 3 }, (_, i) => ({
    label: `Цена ${i}`,
    value: "от 100 ₽",
  }));
  const over = await updateOwnCard(payload, 42, 7, { prices: many });
  eq(updates[updates.length - 1].data.prices.length, MAX_PRICES, "цены: потолок соблюдён");
  eq(over.incomplete, 0, "цены: потолок — это не неполнота");
  eq(over.dropped, 3, "цены: строки сверх потолка посчитаны отброшенными");
}

// ── 13. Правила доступа коллекции `entries` — самой большой поверхности записи ─────────
//
// Справочник — то, ради чего проект существует, и правила записи в нём объявлены
// ДЕКЛАРАТИВНО, в `collections/Entries.ts`. Такое правило не вызывается из кода: его
// «зовёт» сам Payload, поэтому правка одной строки (`req.user?.role === "superadmin"` →
// `req.user`) тихо открыла бы запись в справочник любому посетителю, и ни сборка, ни схема
// этого не видят. До 19.11 правило проверялось только чтением.
//
// ⚠️ Раньше здесь стояло «любой вошедший» — с появлением посетителей (2026-09-02) это была
// бы дыра. Теперь правило зафиксировано гейтом: визитёр, у которого роль не `superadmin`,
// пишет в справочник отказано.

{
  const entries = Entries.access ?? {};
  const asRole = (role) => ({ req: { user: role === null ? null : { role, id: 5 } } });
  const roles = [
    ["superadmin", true],
    ["user", false],
    ["editor", false],
  ];

  for (const key of ["create", "update", "delete"]) {
    const fn = entries[key];
    if (typeof fn !== "function") {
      fail(`entries.access.${key} — не функция`);
      continue;
    }
    for (const [role, want] of roles) {
      eq(await fn(asRole(role)), want, `entries.${key}: роли ${role} — ${want ? "можно" : "нельзя"}`);
    }
    eq(await fn(asRole(null)), false, `entries.${key}: без сессии — нельзя`);
    eq(await fn({ req: { user: { id: 5 } } }), false, `entries.${key}: сессия без роли — нельзя`);
    eq(await fn({ req: {} }), false, `entries.${key}: без пользователя — нельзя`);
  }

  // Чтение — query-constraint, а не фильтр в коде страницы: правило действует и для REST,
  // и для любого будущего кода. Проверяем РЕЗУЛЬТАТ правила, а не текст: посетителю должен
  // прийти ровно опубликованное, персоналу — всё.
  const read = entries.read;
  if (typeof read !== "function") {
    fail("entries.access.read — не функция");
  } else {
    eq(await read(asRole("superadmin")), true, "entries.read: персоналу — всё");
    const guest = await read(asRole(null));
    eq(JSON.stringify(guest), JSON.stringify({ status: { equals: "published" } }),
      "entries.read: посетителю — только опубликованное");
    const visitor = await read(asRole("user"));
    const text = JSON.stringify(visitor);
    eq(text.includes("published"), true, "entries.read: посетителю — опубликованное видно");
    eq(text.includes("owner"), true, "entries.read: посетителю — свои карточки видны");
    eq(text.includes("draft"), false, "entries.read: черновики посетителю не видны");
  }
}

// ── 14. Кука прохода входа: битое значение — «сеанса нет», а не пятисота ──────────────────
//
// `decodeURIComponent` бросает `URIError` на битой последовательности. Значение кладёт
// браузер, но заголовок может прийти обрезанным или с чужой кукой того же имени — и
// прежде весь возврат из ЕСА падал необработанным исключением: человек видел «ошибка
// сервера» вместо внятного «сеанс входа не найден, начните заново». Теперь битое значение
// равно «сеанса нет» — тот же отказ словами.
//
// Побочный плюс: цепочку импортов (`oidc-flow` → `oidc` → `sites`) удалось сделать
// поднимаемой обычным node — и атрибуты куки прохода (§9) теперь проверяются гейтом,
// а не остаются «непроверенными».

{
  const flow = { state: "s", nonce: "n", verifier: "v", mode: "login", next: "/kabinet" };
  const encoded = encodeURIComponent(JSON.stringify(flow));
  eq(decodeFlowCookie(encoded) !== undefined, true, "кука прохода: целая читается");
  eq(parseFlow(decodeFlowCookie(encoded))?.state, "s", "кука прохода: состояние разбирается");
  eq(decodeFlowCookie("%E0%A4%A"), undefined, "кука прохода: битая последовательность — не исключение");
  eq(decodeFlowCookie("%"), undefined, "кука прохода: одинокий знак процента — не исключение");
  eq(decodeFlowCookie(""), undefined, "кука прохода: пустое значение — не исключение");
  eq(decodeFlowCookie(undefined), undefined, "кука прохода: куки нет — не исключение");
  eq(parseFlow(decodeFlowCookie("%E0%A4%A")), null, "кука прохода: битая кука — сеанса нет");

  const opts = flowCookieOptions(new Request("https://x/api/auth/oidc/callback"));
  eq(opts.httpOnly, true, "кука прохода: httpOnly");
  eq(opts.sameSite, "lax", "кука прохода: SameSite=Lax");
  eq(opts.secure, true, "кука прохода: Secure всегда");
  eq(opts.path, "/api/auth/oidc", "кука прохода: путь ограничен роутами входа");
  eq(opts.maxAge > 0, true, "кука прохода: срок есть");
}

// ── 14.1 У каждого прохода входа своя кука ────────────────────────────────────────────
//
// ⚠️ Что именно ловится. Кука прохода была ОДНА на весь браузер (`oidc-flow`), то есть
// одно место на ВСЕ попытки входа. Второй `/start` затирал `state` первого, а `callback`
// первого прохода сносил куку ЦЕЛИКОМ — и вторая попытка входа тоже оставалась без куки.
//
// Чем это обернулось. Человек открывает сайт в двух вкладках (или дважды жмёт «Войти»)
// и входит в обе: первый проход теряется и его `callback` отвечает «Сеанс входа не
// найден или устарел. Начните вход заново.» — а это ЛОЖЬ, сеанс был, его затёрли. И
// хуже: гашение куки целиком убивало и второй проход — оба входа падали, оба с ложным
// словом.
//
// Теперь имя куки — сам `state` (`oidc-flow-<state>`): второй проход пишет ДРУГУЮ куку, и
// первый от этого не страдает. Гасится тоже только своя.
//
// ⚠️ `state` приходит из адресной строки, и имя куки строится из него — поэтому формат
// `state` проверяется: иначе в имя куки можно было бы подсунуть что угодно.

{
  // ⚠️ Правило «у каждого прохода своя кука» проверяется ЧЕРЕЗ владельца (`lib/oidc-flow.ts`),
  // и владелец поднимается динамическим импортом: гейт должен уметь упасть на старом коде
  // (где правила ещё нет) ПОНЯТНОЙ строкой, а не падением на импорте — иначе красный гейт
  // ничего не говорит о том, какое именно правило нарушено.
  const flowRule = await import("../lib/oidc-flow.ts").catch(() => null);
  const flowHas = (name) => typeof flowRule?.[name] === "function";
  if (!flowHas("readFlowCookie") || !flowHas("newFlow") || !flowHas("flowCookieName")) {
    fail("кука прохода: правило «у каждого прохода своя кука» ещё не заведено");
  } else {
    const { flowCookieName, newFlow, readFlowCookie } = flowRule;

    const a = newFlow({ mode: "login", next: "/kabinet" });
    const b = newFlow({ mode: "login", next: "/" });
    eq(a.cookieName !== b.cookieName, true, "кука прохода: у двух проходов — разные куки");
    eq(a.cookieName.endsWith(a.flow.state), true, "кука прохода: имя куки названо по state прохода");
    eq(a.flow.state !== b.flow.state, true, "кука прохода: у двух проходов — разные state");

    // Заголовок браузера после двух вкладок: обе куки рядом.
    const jar = [
      `${a.cookieName}=${encodeURIComponent(JSON.stringify(a.flow))}`,
      `${b.cookieName}=${encodeURIComponent(JSON.stringify(b.flow))}`,
    ].join("; ");
    eq(readFlowCookie(jar, a.flow.state)?.state, a.flow.state,
      "кука прохода: первая вкладка читается, когда вкладок две");
    eq(readFlowCookie(jar, b.flow.state)?.state, b.flow.state,
      "кука прохода: вторая вкладка читается, когда вкладок две");
    eq(readFlowCookie(jar, a.flow.state)?.nonce, a.flow.nonce,
      "кука прохода: у первого прохода свой nonce");
    eq(readFlowCookie(jar, b.flow.state)?.nonce, b.flow.nonce,
      "кука прохода: у второго прохода свой nonce");
    eq(readFlowCookie(jar, b.flow.state)?.next, "/",
      "кука прохода: у каждого прохода свой адрес возврата");

    // Чужой state — не наш формат: имя куки строить не из чего.
    eq(flowCookieName("s;evil=1"), null, "кука прохода: чужой state не строит имя куки");
    eq(flowCookieName("../../etc/passwd"), null, "кука прохода: путь в имени куки не годится");
    eq(readFlowCookie(jar, "s;evil=1"), null, "кука прохода: чужой state — сеанса нет");
    eq(readFlowCookie(jar, null), null, "кука прохода: без state — сеанса нет");
    eq(readFlowCookie(jar, "A".repeat(43)), null, "кука прохода: чужого прохода нет — сеанса нет");
    eq(readFlowCookie("", a.flow.state), null, "кука прохода: кук нет — сеанса нет");

    // Адрес возврата — только свой путь (правило `safeNext`).
    eq(newFlow({ mode: "login", next: "//evil.example" }).flow.next, undefined,
      "кука прохода: чужой адрес возврата отброшен");
  }
}

// ── 15. Идентификатор из тела запроса — тот, который база примет ─────────────────────────
//
// ⚠️ Что именно здесь ловится. `Number.isInteger(1e21)` — истина, а колонка `integer` в
// PostgreSQL — 32 бита со знаком. Такое значение доходило до запроса и роняло его
// («целое вне диапазона»), а исключение уходило наружу пятисоткой — в том числе на
// публичных эндпоинтах, где вход не нужен: `GET /api/comment?entryId=2147483648`.
//
// Проверяется правило, а не текст: «целое» и «целое, которое примет база» — разные вещи.

eq(isDbInt(DB_INT_MAX), true, "id: верхняя граница int4 принимается");
eq(isDbInt(DB_INT_MIN), true, "id: нижняя граница int4 принимается");
eq(isDbInt(DB_INT_MAX + 1), false, "id: на единицу выше int4 — не принимается");
eq(isDbInt(DB_INT_MIN - 1), false, "id: на единицу ниже int4 — не принимается");
eq(isDbInt(1e21), false, "id: целое, но вне int4 — не принимается (Number.isInteger тут истина)");
eq(isDbInt(1.5), false, "id: дробное — не принимается");
eq(isDbInt(NaN), false, "id: NaN — не принимается");
eq(isDbInt("7"), false, "id: строка вместо числа — не принимается");
eq(isDbInt(null), false, "id: вместо числа ничего — не принимается");

eq(idOf(7), 7, "id: обычное число возвращается как есть");
eq(idOf(DB_INT_MAX + 1), null, "id: вне int4 — null");
eq(idOf("7"), null, "id: строка вместо числа — null");

eq(idFromText("7"), 7, "id из строки запроса: обычное число");
eq(idFromText(String(DB_INT_MAX)), DB_INT_MAX, "id из строки запроса: верхняя граница int4");
eq(idFromText("2147483648"), null, "id из строки запроса: на единицу выше int4 — null");
eq(idFromText("1e21"), null, "id из строки запроса: 1e21 — null");
eq(idFromText("abc"), null, "id из строки запроса: не число — null");
eq(idFromText(""), null, "id из строки запроса: пусто — null");
eq(idFromText(null), null, "id из строки запроса: параметра нет — null");

// ⚠️ Разбор строки — ТОТ ЖЕ правило, что и разбор числа из тела. Прежде здесь стояло
// `Number(raw)`, а `Number` понимает больше, чем целое: « 12 » — это 12, «0x10» — это 16,
// «1e3» — это 1000, а « » (один пробел) — это НОЛЬ. То есть пустой параметр становился
// идентификатором 0, а правило «целое, которое примет база» обходилось мимо: модуль
// обещал разобрать строку тем же правилом, что и число из тела, а разбирал её совсем
// другим.
eq(idFromText(" "), null, "id из строки запроса: пробел — null (Number() читал его как 0)");
eq(idFromText("  7  "), null, "id из строки запроса: число с пробелами — null");
eq(idFromText("0x10"), null, "id из строки запроса: шестнадцатеричная запись — null");
eq(idFromText("1e3"), null, "id из строки запроса: экспоненциальная запись — null");
eq(idFromText("+7"), null, "id из строки запроса: со знаком — null");
eq(idFromText("-7"), null, "id из строки запроса: отрицательное — null");
eq(idFromText("7.0"), null, "id из строки запроса: дробное — null");
eq(idFromText("007"), 7, "id из строки запроса: ведущие нули — обычное число");
eq(idFromText("2147483647"), DB_INT_MAX, "id из строки запроса: десять цифр — верхняя граница int4");
eq(idFromText("21474836470"), null, "id из строки запроса: одиннадцать цифр — null");

// Псевдоним устройства: правило одно, и раньше оно было написано в пяти роутах.
eq(installIdOf("x".repeat(16)), "x".repeat(16), "installId: ровно 16 символов принимается");
eq(installIdOf("x".repeat(128)), "x".repeat(128), "installId: ровно 128 символов принимается");
eq(installIdOf("  " + "x".repeat(16) + "  "), "x".repeat(16), "installId: края обрезаются");
eq(installIdOf("x".repeat(15)), null, "installId: короче 16 символов — null");
eq(installIdOf("x".repeat(129)), null, "installId: длиннее 128 символов — null");
eq(installIdOf(""), null, "installId: пусто — null");
eq(installIdOf(1234567890123456), null, "installId: не строка — null");

// ⚠️ Публичная точка входа. `publishedEntry` — общий путь ко всем эндпоинтам, которые
// смотрят карточку, и раньше он строил запрос с id, который база не примет. Проверка
// вызывает НАСТОЯЩУЮ функцию: она обязана вернуть null ДО похода в базу, иначе исключение
// ушло бы наружу пятисоткой.
eq(await publishedEntry(DB_INT_MAX + 1), null,
  "опубликованная карточка: id вне int4 — «нет такой карточки», а не падение");

// ── 16. Бейдж месяца считается по UTC, а не по местному времени ────────────────────────
//
// Дата в бейдже — календарная, и весь продукт считает календарь по UTC (`lib/day.ts`).
// Прежде стояли локальные геттеры, и результат зависел от машины: на боксе (Москва) правка
// 31 декабря в 21:30 UTC попадала в «январь 2027», на машине в UTC — в «декабрь 2026».
//
// ⚠️ Проверка принудительно ставит часовую пояс: без этого на машине в UTC она прошла бы
// и на старом коде, то есть ничего бы не доказывала.
{
  const tzBefore = process.env.TZ;
  const iso = "2026-12-31T21:30:00.000Z";
  try {
    process.env.TZ = "UTC";
    const underUtc = updateMonth(iso);
    process.env.TZ = "Europe/Moscow";
    const underMoscow = updateMonth(iso);
    // На старом коде здесь было «января 2027» против «декабря 2026» — гейт и ловил бы
    // именно расхождение между машинами, а не «правильный ответ на конкретной машине».
    eq(underMoscow, underUtc, "месяц: результат не зависит от часового пояса машины");
    eq(underMoscow, "декабря 2026", "месяц: 31 декабря 21:30 UTC — декабрь, а не январь");
    eq(updateMonth("2026-12-31T20:30:00.000Z"), "декабря 2026", "месяц: 31 декабря 20:30 UTC — декабрь");
    eq(updateMonth("2027-01-01T00:30:00.000Z"), "января 2027", "месяц: 1 января 00:30 UTC — январь");
  } finally {
    if (tzBefore === undefined) delete process.env.TZ;
    else process.env.TZ = tzBefore;
  }
  eq(updateMonth(null), null, "месяц: нет даты — нет бейджа");
  eq(updateMonth("не дата"), null, "месяц: мусор на входе — нет бейджа");
}

// ── 17. Ключ ссылки — один экземпляр правила ───────────────────────────────────────────
//
// Ключ ссылки (`verifier`) разбирается в двух местах: при просмотре поездки и при
// переписке в ней. Правило было написано дважды — регуляркой в каждом роуте, — и это
// была буквально одна и та же величина, выраженная двумя способами: правка одной копии
// ничего не сказала бы другой, а разойтись им нельзя (поездка откроется, а чат в ней —
// нет). Теперь правило одно — `parseVerifier` в `lib/track-share.ts`.
//
// Проверяется не только результат, но и РАВЕНСТВО старому правилу: дубль, который ведёт
// себя иначе, — это не дубль, а новое правило.

{
  const oldRule = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(v) ? v : null);
  for (const raw of [
    "a".repeat(20),
    "a".repeat(43),
    "a".repeat(64),
    "a".repeat(19),
    "a".repeat(65),
    "a".repeat(20) + "!",
    "a".repeat(19) + " ",
    "",
    "не-base64url!",
    null,
    undefined,
    12345,
    { verifier: "a".repeat(20) },
  ]) {
    eq(parseVerifier(raw), oldRule(raw), `ключ ссылки: «${String(raw).slice(0, 24)}» — как было`);
  }
  eq(parseVerifier("a".repeat(20)), "a".repeat(20), "ключ ссылки: ровно 20 символов принимается");
  eq(parseVerifier("a".repeat(64)), "a".repeat(64), "ключ ссылки: ровно 64 символа принимается");
  eq(parseVerifier("a".repeat(19)), null, "ключ ссылки: короче 20 символов — null");
  eq(parseVerifier("a".repeat(65)), null, "ключ ссылки: длиннее 64 символов — null");
  eq(parseVerifier(null), null, "ключ ссылки: нет значения — null");

  // Соседнее правило — разбор lookup из пути — живёт рядом и потому проверяется тут же.
  eq(parseLookup("A".repeat(22))?.length, 16, "lookup: 16 байт base64url принимаются");
  eq(parseLookup("A".repeat(21)), null, "lookup: не 22 символа — null");
  eq(parseLookup("A".repeat(23)), null, "lookup: 23 символа — null");
  eq(parseLookup("!".repeat(22)), null, "lookup: не base64url — null");

  // ⚠️ У ссылки — ОДНА запись, и потолок на неё — ОДНО окно.
  //
  // base64url неоднозначен: 22 символа кодируют 16 байт, то есть последние 4 бита
  // последнего символа не используются, и разбор их молча игнорирует. Поэтому у одной
  // ссылки ШЕСТНАДЦАТЬ записей, и все они разбирались в один и тот же буфер.
  //
  // Чем это обернулось: потолок на ссылку («30 просмотров в минуту на ссылку», «20 сообщений
  // в минуту») считался по СТРОКЕ из адреса, а поездка опознавалась по РАЗБИТЫМ байтам.
  // Шестнадцать записей одной ссылки давали шестнадцать отдельных счётчиков, и потолок,
  // обещанный на ссылку, держался в шестнадцать раз слабее обещанного.
  {
    const bytes = Buffer.from("0123456789abcdef", "utf8");
    const canonical = bytes.toString("base64url");
    eq(canonical.length, 22, "lookup: каноничная запись — 22 символа");
    const aliases = [];
    for (const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_") {
      const candidate = canonical.slice(0, 21) + ch;
      const b = Buffer.from(candidate, "base64url");
      if (b.length === 16 && b.equals(bytes)) aliases.push(candidate);
    }
    eq(aliases.length, 16, "lookup: у одной ссылки шестнадцать записей (base64url неоднозначен)");
    eq(aliases.includes(canonical), true, "lookup: каноничная запись — среди шестнадцати");
    eq(parseLookup(canonical)?.equals(bytes), true, "lookup: каноничная запись разбирается");
    for (const alias of aliases.filter((a) => a !== canonical)) {
      eq(parseLookup(alias), null, `lookup: неканоничная запись «${alias}» — null`);
    }
    // И главное: потолок — ОДИН на все записи, потому что ключ строится по байтам.
    const keys = new Set(aliases.map((a) => shareLimitKey("view", Buffer.from(a, "base64url"))));
    eq(keys.size, 1, "потолок на ссылку: шестнадцать записей — одно окно");
    eq(shareLimitKey("view", bytes), `view:${canonical}`, "потолок на ссылку: ключ — по каноничной записи");
    eq(shareLimitKey("chat", bytes) === shareLimitKey("view", bytes), false, "потолок на ссылку: правила разные — ключи разные");
  }
}

// ── 18. Текст от человека — одна обрезка ───────────────────────────────────────────────
//
// Правило «края обрезаны, длина ограничена» было написано в четырёх местах: роут вызова,
// роут предложения, правка карточки владельцем, очередь правок справочника. Это была одна
// и та же величина, выраженная четырьмя способами, и правка одной копии ничего не сказала
// бы остальным. Теперь правило одно — `textOf` в `lib/request-input.ts`.
//
// Проверяется и результат, и РАВЕНСТВО старому правилу: дубль, который ведёт себя иначе, —
// не дубль, а новое правило, а менять поведение здесь нельзя.

{
  const oldRule = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  for (const [raw, max] of [
    ["  привет  ", 10],
    ["абвгдёж", 3],
    ["", 10],
    ["   ", 10],
    ["нормальный текст", 100],
    [null, 10],
    [undefined, 10],
    [42, 10],
    [{}, 10],
  ]) {
    eq(textOf(raw, max), oldRule(raw, max), `текст: «${String(raw).slice(0, 16)}» — как было`);
  }
  eq(textOf("  привет  ", 10), "привет", "текст: края обрезаны");
  eq(textOf("абвгдёж", 3), "абв", "текст: длина ограничена");
  eq(textOf("абвгдёж", 0), "", "текст: нулевой потолок — пусто");
  eq(textOf(123, 10), "", "текст: не строка — пусто");
  eq(textOf(null, 10), "", "текст: null — пусто");
}

// ── 19. Модуль, который пишет в базу, не строит запрос из значения, которое база не примет ──
//
// `lib/ratings.ts` проверял идентификатор по-своему — `Number.isInteger`, — а колонки
// `entry_id`/`worker_id` в PostgreSQL — `integer`, то есть 32 бита со знаком.
// `Number.isInteger(2147483648)` — истина, а база такое значение не примет: запрос упал бы
// с «целое вне диапазона», и исключение ушло бы наружу пятисоткой. Роуты это значение уже
// не пускали, но модуль — правило от роута не зависит: то же самое уже сделано для
// `publishedEntry` и приёма точек.
//
// Проверка зовёт настоящие функции модуля. Значения вне int4 обязаны отсекаться ДО похода
// в базу — иначе гейту понадобилась бы база, а проверка без базы ничего не доказывала бы.

eq(await removeWorker(1, DB_INT_MAX + 1), false,
  "работник: id вне int4 — «работника нет», а не падение запроса");
eq(await removeWorker(DB_INT_MAX + 1, 1), false,
  "работник: id карточки вне int4 — «работника нет», а не падение запроса");
eq(await removeWorker(1, 1.5), false, "работник: дробный id — «работника нет»");
eq(await removeWorker(1, NaN), false, "работник: NaN — «работника нет»");
eq(await addWorker(DB_INT_MAX + 1, "Иван"), null,
  "работник: id карточки вне int4 — работник не заведён");
eq(await rate(DB_INT_MAX + 1, 0, "x".repeat(16), 5), "no_worker",
  "звёзды: id карточки вне int4 — голос не принят");
eq(await rate(1, DB_INT_MAX + 1, "x".repeat(16), 5), "no_worker",
  "звёзды: id работника вне int4 — голос не принят");

// ── 20. Параметр из адреса, повторённый дважды, — массив, а не строка ────────────────────
//
// Next собирает одинаковые ключи адреса в список: `?q=a&q=b` приходит на страницу
// МАССИВОМ — `searchParamsToUrlQuery` в `next/dist/shared/lib/router/utils/querystring.js`
// (тот же Next, что в `node_modules`: версия 16.4.6). Страница, читавшая такой параметр
// строкой, падала: `params.q.trim()` на массиве бросает, и публичный адрес отдавал 500.
//
// Проверяется и правило разбора текста (`textOf`), и разбор полки (`resolveScope`):
// мусор в адресе ведёт себя как отсутствие параметра — контракт самого `resolveScope`, —
// а не роняет страницу.

{
  const taxi = SITES.find((s) => s.id === "taxi");
  // Массив сравниваем по содержимому: `===` у массивов сравнивает ссылку, а не значения.
  const cats = (v) => (v === null ? "все" : v.join(","));
  if (!taxi) {
    fail("полка: в реестре нет такси-домена — проверять нечего");
  } else {
    eq(cats(resolveScope(ROOT_SITE, "taxi")), "taxi", "полка: своя категория — как было");
    eq(cats(resolveScope(ROOT_SITE, " TAXI ")), "taxi", "полка: края и регистр — как было");
    eq(cats(resolveScope(ROOT_SITE, "all")), "все", "полка: «всё» — всё, как было");
    eq(cats(resolveScope(ROOT_SITE, undefined)), "все", "полка: нет параметра — всё, как было");
    eq(cats(resolveScope(ROOT_SITE, "мусор")), "все", "полка: мусор — как отсутствие, как было");
    // ⚠️ А вот это — тот самый край: повторённый параметр приходит массивом.
    eq(cats(resolveScope(ROOT_SITE, ["taxi"])), "все",
      "полка: параметр-массив — как отсутствие, а не падение");
    eq(cats(resolveScope(ROOT_SITE, ["taxi", "shop"])), "все",
      "полка: параметр-массив — как отсутствие, а не падение");
    eq(cats(resolveScope(taxi, "master")), "master", "полка: чужая категория — как было");
    eq(cats(resolveScope(taxi, ["master"])), "taxi",
      "полка: параметр-массив — как отсутствие (своя полка), а не падение");
  }
  // Правило разбора — общее (`textOf`), и массив оно трактует как «не строка».
  eq(textOf(["a", "b"], 80), "", "текст: массив — не строка, а пусто");
}

// ── 21. Общие примитивы: календарные сутки и нормализация текста комментария ────────────
//
// Оба правила — общие примитивы продукта (`lib/day.ts`, `lib/comment-text.ts`), и оба
// стоят на чистых функциях: их можно проверить без базы и без времени.
//
// `utcDayStart` — начало календарных суток UTC. По нему считается лимит комментариев
// «за сутки»: раньше там стояло скользящее окно в 24 часа, то есть второе окно «суток»
// в продукте (комментарий вчерашнего вечера продолжал расходовать сегодняшний лимит).
// Даты фиксированные, иначе результат зависел бы от того, когда гейт запустили.
//
// `cleanText` — правило нормализации текста комментария, общее у сервера и клиента.
// Клиентская копия расходилась с серверной: она не нормализовала NFKC и не вырезала
// символы нулевой ширины, и автор видел в ленте текст, которого в базе нет.

eq(utcDayStart(new Date("2026-12-01T00:00:00.000Z")).toISOString(), "2026-12-01T00:00:00.000Z",
  "сутки: полночь UTC — начало суток");
eq(utcDayStart(new Date("2026-12-01T23:59:59.999Z")).toISOString(), "2026-12-01T00:00:00.000Z",
  "сутки: конец суток — то же начало");
eq(utcDayStart(new Date("2026-12-02T00:00:00.000Z")).toISOString(), "2026-12-02T00:00:00.000Z",
  "сутки: следующие сутки — новое начало");
// ⚠️ Сравнение идёт через ВЛАДЕЛЬЦА правила (`utcDay`), а не через свою копию разбора
// (`toISOString().slice(0, 10)`): гейт, который проверяет «один экземпляр правила», не
// должен держать второй.
eq(utcDay(utcDayStart(new Date("2026-12-01T12:00:00.000Z"))),
  utcDay(new Date("2026-12-01T12:00:00.000Z")), "сутки: начало и дата — один календарь");

// ⚠️ Начало суток по ЗАПИСИ ДНЯ — вторая форма того же правила (`utcDayStartOf`,
// `lib/day.ts`). Проверяется без базы, потому что это чистая функция.
//
// Смысл проверки — не «функция работает», а «не ISO — не прочитано». Граница партиции
// приходит из PostgreSQL в написании сессии (`DateStyle`), и при `DateStyle =
// 'Postgres, MDY'` это `12-14-2026`: разбор такой строки молча давал Invalid Date, то
// есть `NaN`, а `NaN` в сравнении всегда ложь — тревога «запас партиций на исходе»
// гасла ровно тогда, когда система не смогла посчитать запас.
eq(utcDayStartOf("2026-12-14")?.toISOString(), "2026-12-14T00:00:00.000Z",
  "сутки: начало по записи дня");
eq(utcDayStartOf("2026-12-14")?.toISOString(), utcDayStart(new Date("2026-12-14T00:00:00Z")).toISOString(),
  "сутки: начало по записи дня и по моменту — один календарь");
eq(utcDayStartOf("12-14-2026"), null,
  "сутки: запись дня не в ISO — не прочитано (а не NaN)");
eq(utcDayStartOf("2026-2-14"), null,
  "сутки: запись дня не каноническая — не прочитано");
eq(utcDayStartOf("2026-02-31"), null,
  "сутки: несуществующая дата — не прочитано");
eq(utcDayStartOf(""), null,
  "сутки: пустая запись — не прочитано");

eq(cleanText("  много   пробелов \n и строк  "), "много пробелов и строк",
  "текст: пробелы схлопнуты, края убраны");
eq(cleanText("① контакт по номеру"), "1 контакт по номеру",
  "текст: NFKC — полноширинная цифра стала обычной");
eq(cleanText("Звоните 8０９２０９２"), "Звоните 8092092",
  "текст: полноширинный номер стал обычным (иначе обошёл бы фильтр телефонов)");
eq(cleanText("номер\u200Bразрезан\u200Bневидимыми"), "номерразрезанневидимыми",
  "текст: символы нулевой ширины вырезаны");
eq(cleanText("обычный текст комментария"), "обычный текст комментария",
  "текст: обычный текст не тронут");

// ── 22. Предложение посетителя не публикует запись ─────────────────────────────────────
//
// ⚠️ Что было. Правило владельца 2026-08-29 («предложение НИКОГДА не публикуется само»)
// держалось на ОДНОМ литерале `status: "draft"` в роуте `/api/suggest`, и больше ничем:
//
//   • access-правило коллекции (`access.create: superadmin`) на этом пути НЕ ИСПОЛНЯЕТСЯ:
//     локальный API Payload обходит права по умолчанию (`overrideAccess = true` в
//     `node_modules/payload/dist/collections/operations/local/create.js`), а правило
//     вызывается только при `overrideAccess: false`
//     (`node_modules/payload/dist/collections/operations/create.js`: `if (!overrideAccess) …`);
//   • `defaultValue: "draft"` у поля статуса не срабатывает — статус передан явно;
//   • access-правило ЧТЕНИЯ держит черновик невидимым для анонима, но публикацию не
//     запрещает: опубликованную запись аноним прочитает.
//
// То есть «гейт продублирован дважды» был на самом деле один раз — и стоял в строке, которую
// можно переписать, а ни сборка, ни CI этого не видели.
//
// Теперь статус черновика ставит владелец правила (`createSuggestedEntry`,
// `lib/entry-edits.ts`), и подсунуть его нельзя: у данных предложения поля `status` нет.
//
// Проверяем НАСТОЯЩИМ вызовом, а не чтением текста: владельцу подставляется поддельный
// Payload, и гейт смотрит, что уйдёт в базу. Это «правило исполняется», а не «правило
// написано» — ровно тот смысл, ради которого гейт и написан.
{
  const suggestion = {
    name: "Аптека «Проверка»",
    category: "shop",
    phones: [{ number: "+7 8332 00-00-00" }],
    source: "предложено посетителем",
  };

  eq(SUGGESTION_STATUS, "draft", "предложение: владелец называет статус черновиком");
  eq(suggestedEntryData(suggestion).status, "draft",
    "предложение: данные предложения — черновик");
  // ⚠️ Подсунутый статус не проходит. Тип (`SuggestedEntry` без поля `status`) проверяет
  // компилятор, а гейт проверяет ПОВЕДЕНИЕ: даже если статус всё-таки пришёл, владелец
  // перезаписывает его своим.
  eq(suggestedEntryData({ ...suggestion, status: "published" }).status, "draft",
    "предложение: подсунутый статус не проходит — остаётся черновик");

  let sent = null;
  await createSuggestedEntry(
    { create: async (args) => { sent = args; return { id: 1 }; } },
    suggestion,
  );
  eq(sent?.collection, "entries", "предложение: запись создаётся в справочнике");
  eq(sent?.data?.status, "draft", "предложение: в базу уходит черновик");

  // Роут не создаёт запись сам — он зовёт владельца. Иначе правило снова стало бы строкой
  // в роуте, и всё, что здесь проверено, обошлось бы одним касанием.
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const suggestRoute = readFileSync(
    path.join(ROOT, "app", "(app)", "api", "suggest", "route.ts"),
    "utf8",
  );
  eq(/payload\.create\(/.test(suggestRoute), false,
    "предложение: роут не создаёт запись сам — создаёт владелец");
  eq(/createSuggestedEntry\(/.test(suggestRoute), true,
    "предложение: роут зовёт владельца правила");

  // `defaultValue` у поля статуса — вторая линия защиты для любого другого пути создания.
  const statusField = (Entries.fields ?? []).find((f) => f.name === "status");
  eq(statusField?.defaultValue, "draft", "предложение: статус по умолчанию — черновик");
}

// ── 23. Учётка посетителя: две одновременные попытки входа ───────────────────────────
//
// ⚠️ Что именно ловится. Учётка ЕСА — одна (у посетителя `oidc_sub` уникален, а логин
// считается от `sub`, то есть тоже один). А попыток войти может быть несколько
// ОДНОВРЕМЕННО: тот же человек на телефоне и ноутбуке, или две вкладки на одном
// устройстве.
//
// Чем это обернулось. «Проверить, что учётки нет, и создать» — это check-then-act, и
// он обходится параллельными попытками: оба ищут, оба не находят, оба создают, — а
// второй падает на UNIQUE. Ошибка из `payload.create` шла наружу непойманной: человек
// видел страницу «Internal Server Error» вместо входа, хотя учётка к этому моменту уже
// была (её создал первый запрос) и повторный вход работал.
//
// И это не «редкий случай»: ровно этот сценарий делала правка куки прохода (у каждого
// прохода своя кука) — две вкладки доходят до `callback` одновременно.
//
// Теперь падение на создании — это «создал параллельный запрос»: учётка с тем же `sub`
// уже есть, и вход продолжается с ней. А если учётки нет — падение настоящее, и оно
// уходит наверх: ошибку не глотаем.

{
  // ⚠️ Правило «учётка посетителя по sub» — у владельца (`lib/esa-user.ts`), и владелец
  // поднимается динамическим импортом: на старом коде модуля ещё нет, и гейт должен
  // сказать это ПОНЯТНОЙ строкой, а не упасть на импорте.
  const esaUser = await import("../lib/esa-user.ts").catch((e) => {
    fail(`учётка посетителя: владелец правила не поднялся: ${e instanceof Error ? e.message : e}`);
    return null;
  });

  if (esaUser) {
    const { findBySub, findOrCreateVisitor, visitorUsername } = esaUser;

    // Заглушка Payload: `find` отдаёт сценарий по очереди, `create` — падает или создаёт.
    const makePayload = (script) => {
      const calls = { find: 0, create: 0, update: 0, where: null };
      return {
        calls,
        payload: {
          find: async (args) => {
            calls.find += 1;
            calls.where = args?.where ?? null;
            return { docs: script.find[calls.find - 1] ?? [] };
          },
          create: async (args) => {
            calls.create += 1;
            if (script.createThrows) {
              throw new Error('duplicate key value violates unique constraint "users_oidc_sub_idx"');
            }
            return { id: 7, ...args.data };
          },
          update: async (args) => {
            calls.update += 1;
            return { id: 7, ...args.data };
          },
        },
      };
    };

    const visitor = { id: 7, username: "esa_0123456789abcdef", role: "user", oidcSub: "sub-1", name: "Иван" };

    // Учётка есть — создавать нечего.
    {
      const { payload, calls } = makePayload({ find: [[visitor]] });
      const u = await findOrCreateVisitor(payload, { sub: "sub-1", name: "Иван" });
      eq(u.id, 7, "учётка посетителя: нашлась — вернулась");
      eq(calls.create, 0, "учётка посетителя: нашлась — создавать нечего");
      eq(calls.where?.oidcSub?.equals, "sub-1", "учётка посетителя: ищем по sub");
    }

    // Учётки нет — создаём.
    {
      const { payload, calls } = makePayload({ find: [[]] });
      const u = await findOrCreateVisitor(payload, { sub: "sub-1", name: "Иван" });
      eq(u.role, "user", "учётка посетителя: создана — роль посетителя");
      eq(u.oidcSub, "sub-1", "учётка посетителя: создана — с тем же sub");
      eq(calls.create, 1, "учётка посетителя: создана — ровно один раз");
    }

    // Гонка: параллельный запрос создал учётку, наше создание упало на UNIQUE.
    {
      const { payload, calls } = makePayload({ find: [[], [visitor]], createThrows: true });
      const u = await findOrCreateVisitor(payload, { sub: "sub-1", name: "Иван" });
      eq(u.id, 7, "учётка посетителя: гонка — вошли с учёткой параллельного запроса");
      eq(calls.create, 1, "учётка посетителя: гонка — создание было одно");
      eq(calls.find, 2, "учётка посетителя: гонка — после падения переспросили");
    }

    // Падение настоящее — ошибка уходит наверх, а не глотается.
    {
      const { payload } = makePayload({ find: [[]], createThrows: true });
      let thrown = null;
      try {
        await findOrCreateVisitor(payload, { sub: "sub-1" });
      } catch (e) {
        thrown = e;
      }
      eq(thrown !== null, true, "учётка посетителя: настоящая ошибка не глотается");
    }

    // Имя в ЕСА сменилось — шапка должна показывать актуальное.
    {
      const { payload, calls } = makePayload({ find: [[{ ...visitor, name: "Старый" }]] });
      const u = await findOrCreateVisitor(payload, { sub: "sub-1", name: "Новый" });
      eq(u.name, "Новый", "учётка посетителя: имя из ЕСА обновилось");
      eq(calls.update, 1, "учётка посетителя: имя обновилось — одна запись");
    }

    // Логин — хэш `sub`, а не сам `sub`.
    {
      const login = await visitorUsername("sub-1");
      eq(login.includes("sub-1"), false, "учётка посетителя: логин не выдаёт sub");
      eq(login, await visitorUsername("sub-1"), "учётка посетителя: логин постоянен");
      eq(login === (await visitorUsername("sub-2")), false,
        "учётка посетителя: у другого человека — другой логин");
    }

    // Поиск учётки — тем же правилом, что и вход.
    {
      const { payload, calls } = makePayload({ find: [[visitor]] });
      const u = await findBySub(payload, "sub-1");
      eq(u?.id, 7, "учётка посетителя: поиск по sub нашёл");
      eq(calls.create, 0, "учётка посетителя: поиск по sub ничего не создаёт");
    }
  }

  // И владелец правила — один: роут возврата не создаёт учётку сам.
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const callbackRoute = readFileSync(
    path.join(ROOT, "app", "(app)", "api", "auth", "oidc", "callback", "route.ts"),
    "utf8",
  );
  eq(/payload\.create\(/.test(callbackRoute), false,
    "учётка посетителя: роут возврата не создаёт учётку сам — она у владельца");
  eq(/findOrCreateVisitor\(/.test(callbackRoute), true,
    "учётка посетителя: роут возврата зовёт владельца правила");
  eq(/FLOW_COOKIE\b/.test(callbackRoute), false,
    "кука прохода: роут возврата не ищет куку по общему имени");
}

if (failed > 0) {
  console.error(`\nпроверка прав доступа: ${failed} провалов`);
  process.exit(1);
}
console.log("\nинварианты прав доступа держатся");