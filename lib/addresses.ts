import { readFile } from "node:fs/promises";
import path from "node:path";

export type Street = { name: string; lat: number | null; lon: number | null; n: number };
export type Address = [street: string, house: string, lat: number, lon: number];

export type AddressIndex = {
  source: string;
  licence: string;
  attribution: string;
  boundary: string;
  streets: Street[];
  addresses: Address[];
};

/**
 * Подсказка адресного поиска — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Зачем владелец здесь, а не в компоненте. Это ФОРМА того, что сервер кладёт в ответ
 * `GET /api/search`, и браузер берёт её отсюда: `components/AddressSearch.tsx` (забирает
 * подсказки) и `components/MapView.tsx` (рисует метку) — оба импортируют этот тип.
 *
 * Что было. Форма ответа была написана ДВАЖДЫ: здесь — у модуля, который подсказки
 * производит, и в `components/MapView.tsx` — у компонента, который их рисует. То есть
 * контракт между сервером и браузером имел два независимых текста, и TypeScript молчал:
 * `MapView` принимал СВОЮ форму, поэтому ответ сервера к нему не проверялся ничем.
 *
 * Чем это грозит. Сервер добавляет в подсказку поле (или меняет `kind`) — форма у
 * владельца меняется, а форма в компоненте остаётся прежней, и разъезд виден только
 * глазами: в подсказке новое поле уже есть, а карта ведёт себя по старым правилам.
 * То же самое в обратную сторону: компонент разрешает поле, которого сервер не шлёт, —
 * и оно приходит `undefined`, а TypeScript этого не замечает.
 *
 * ⚠️ Импорт — ТОЛЬКО ТИПОВЫЙ (`import type`). Модуль читает справочник с диска
 * (`node:fs`), и в браузер его тащить нельзя; типовая импортация стирается сборщиком
 * целиком, то есть контракт в браузер приезжает, а модуль — нет. Тот же приём, что у
 * `components/ShareTripPanel.tsx` с `ShareInfo` (`lib/track-share.ts`, там `node:crypto`).
 */
export type Hit = {
  kind: "street" | "address";
  label: string;
  lat: number;
  lon: number;
};

/**
 * Ответ подсказки адреса — ОДИН экземпляр контракта «сервер ↔ браузер».
 *
 * ⚠️ Зачем владелец здесь, а не в компоненте. Это ФОРМА того, что сервер кладёт в ответ
 * `GET /api/search`, и браузер берёт её отсюда: `components/AddressSearch.tsx` (забирает
 * подсказки) — а `Hit` (сама подсказка) берут ещё и `components/MapView.tsx` с
 * `components/HomeMap.tsx`.
 *
 * Что было. ФОРМА ОТВЕТА была написана дважды: у модуля, который подсказки производит, и в
 * компоненте, который их рисует (`const data = (await r.json()) as { hits?: Hit[]; … }`).
 * То есть контракт между сервером и браузером имел два независимых текста, и TypeScript
 * молчал: компонент принимал СВОЮ форму, поэтому ответ сервера к нему не проверялся ничем.
 *
 * ⚠️ `throttled` — ОТКАЗ ПО ПОТОЛКУ, а не пустота: сервер отвечает 429 с этой пометкой,
 * и пустой список в этом поле читался бы как «в Малмыже такого адреса нет». Пометка
 * обязана быть в форме ответа, а не в заголовке: её читает браузер, и она одна на весь
 * продукт.
 *
 * ⚠️ Импорт — ТОЛЬКО ТИПОВЫЙ (`import type`). Модуль читает справочник с диска
 * (`node:fs`), и в браузер его тащить нельзя; типовая импортация стирается сборщиком
 * целиком, то есть контракт в браузер приезжает, а модуль — нет.
 */
export type SearchAnswer = {
  hits: Hit[];
  /** Потолок запросов: подсказки недоступны сейчас, повторите позже. */
  throttled?: boolean;
};

// Справочник живёт на диске и читается один раз за процесс. Здесь он намеренно
// не в базе: справочникам база не нужна, потому что персональных данных
// в нём нет вообще (docs/SPRINT_PLAN.md). Перенос в PostgreSQL меняет только этот
// файл — интерфейс поиска для остального приложения останется прежним.
//
// ⚠️ Неудачное чтение НЕ кэшируется. Промис, который уже отвергнут, кэшировался вместе с
// успешным: `cached` оставался тем же самым отвергнутым промисом, и КАЖДЫЙ следующий вызов
// возвращал его же — то есть одна неудача (файл ещё не на месте, каталог не примонтирован,
// справочник пересобирается скриптом `data:addresses`) ломала поиск адреса до конца жизни
// процесса, и починить это можно было только перезапуском. Проверено: две попытки подряд
// возвращают ОДИН И ТОТ ЖЕ отвергнутый промис.
//
// Теперь ошибка кэшируется ровно на одну попытку: следующий вызов читает файл заново.
let cached: Promise<AddressIndex> | null = null;

function loadIndex(): Promise<AddressIndex> {
  if (!cached) {
    const file = path.join(process.cwd(), "data", "addresses.json");
    cached = readFile(file, "utf8")
      .then((raw) => JSON.parse(raw) as AddressIndex)
      .catch((e) => {
        // Отвергнутый промис не остаётся в кэше: иначе ошибка застревает навсегда.
        cached = null;
        throw e;
      });
  }
  return cached;
}

/**
 * Регистр и «ё» не должны мешать найти улицу.
 *
 * ⚠️ Экспорт снят по правилу «экспорт без читателя» (гейт `check:brain`, §5.6): импортов
 * у `normalize` не было ни одного — функция живёт только внутри модуля (`splitQuery`,
 * `findHouse`, `search`), а экспорт читался как часть контракта модуля. Поведение не
 * изменилось: функция осталась той же, просто перестала быть публичной.
 */
function normalize(s: string): string {
  return s.toLowerCase().replace(/ё/g, "е").trim();
}

/**
 * Разбирает запрос на «улица» и «дом». Люди пишут и «Ленина 12», и «12 Ленина»,
 * и «ул. Ленина, д. 12» — поэтому номер дома ищется как отдельное слово в любом
 * месте строки, а остальное считается названием.
 */
function splitQuery(q: string): { street: string; house: string | null } {
  const tokens = normalize(q)
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter((t) => t && !/^(ул|улица|пер|переулок|пр|проезд|д|дом)$/.test(t));

  const houseAt = tokens.findIndex((t) => /^\d+[а-я]?(\/\d+)?$/.test(t));
  if (houseAt === -1) return { street: tokens.join(" "), house: null };

  const house = tokens[houseAt];
  const rest = tokens.slice(0, houseAt).concat(tokens.slice(houseAt + 1));
  return { street: rest.join(" "), house };
}

/**
 * Поиск по подстроке. Внешнего геокодера нет по решению M0.B §6: весь корпус —
 * сто с небольшим улиц и две тысячи адресов, поэтому линейный проход отвечает
 * за доли миллисекунды и не требует ни индекса, ни сетевого вызова.
 */
export async function search(query: string, limit = 12): Promise<Hit[]> {
  const q = normalize(query);
  if (q.length < 2) return [];

  const index = await loadIndex();
  const { street, house } = splitQuery(query);
  const hits: Hit[] = [];

  if (house !== null && street) {
    for (const [st, hs, lat, lon] of index.addresses) {
      if (normalize(hs) === house && normalize(st).includes(street)) {
        hits.push({ kind: "address", label: `${st}, ${hs}`, lat, lon });
        if (hits.length >= limit) return hits;
      }
    }
  }

  const streetQuery = street || q;
  const matched = index.streets
    .filter((s) => s.lat !== null && normalize(s.name).includes(streetQuery))
    // Улицы, у которых есть адреса, человеку нужнее, чем безымянные проезды.
    .sort((a, b) => b.n - a.n || normalize(a.name).indexOf(streetQuery) - normalize(b.name).indexOf(streetQuery));

  for (const s of matched) {
    hits.push({ kind: "street", label: s.name, lat: s.lat as number, lon: s.lon as number });
    if (hits.length >= limit) break;
  }

  return hits;
}
