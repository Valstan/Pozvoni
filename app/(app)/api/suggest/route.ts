import { NextResponse } from "next/server";
import { acceptablePhone, createEntryEdit, createSuggestedEntry, entryEditsReady, type SuggestAnswer } from "@/lib/entry-edits";
import { nameKey } from "@/lib/org-search";
import { phoneKey } from "@/lib/phone-key";
import { publishedEntry } from "@/lib/published-entry";
import { readAll } from "@/lib/payload-read";
import { limitedSite } from "@/lib/rate-limit";
import { CATEGORIES, type EntryCategory } from "@/lib/sites";
import { HONEYPOT_FIELD, honeypotFilled, idOf, readJsonBody, textOf } from "@/lib/request-input";
import {
  MAX_ADDRESS,
  MAX_NOTE,
  MAX_ORG_NAME,
  MAX_PHONE,
  MAX_SUGGEST_PHONES,
} from "@/lib/form-limits";
import { refusal, refusalOf } from "@/lib/refusal";
// ⚠️ Причины отказа, которые повторяются в роутах, — у ВЛАДЕЛЬЦА
// (`lib/refusal-reasons.ts`): слова и код ответа названы там, а здесь роут берёт причину
// целиком (`refusalOf`) — и забыть код уже нельзя.
import { BAD_REQUEST } from "@/lib/refusal-reasons";
import { payloadInstance } from "@/lib/payload-instance";

// Приём предложений в справочник от посетителей.
//
// Правило владельца 2026-08-29: предложение НИКОГДА не публикуется само. Публикация —
// только руками супер-админа после проверки.
//
// ⚠️ Чем это правило защищено теперь. Раньше оно стояло ЗДЕСЬ, одной строкой
// `status: "draft"`, и больше ничем: access-правило коллекции (`create: superadmin`) на
// этом пути не исполняется (локальный API Payload по умолчанию `overrideAccess = true`), а
// `defaultValue: "draft"` не срабатывает, потому что статус передан явно. Access-правило
// ЧТЕНИЯ держит черновик невидимым для анонима, но публикацию не запрещает. То есть
// «гейт продублирован дважды» был на самом деле один раз — и стоял в строке, которую можно
// переписать.
//
// Теперь статус черновика ставит ВЛАДЕЛЕЦ правила (`createSuggestedEntry`,
// `lib/entry-edits.ts`), и подсунуть его нельзя: у данных предложения поля `status` нет.
// Гейт на это — `npm run check:authz` (правило исполнимо) и `npm run check:brain` §5.61
// (единственный путь создания записи анонимным предложением).
//
// С 2026-09-10 (решение владельца: «при предложении нового номера — возможность выбрать
// организацию уже существующую») предложение бывает двух видов:
//   • НОВАЯ организация — создаётся черновик записи, как и раньше;
//   • номер к организации, которая УЖЕ ЕСТЬ, — запись справочника НЕ трогается вовсе: номер
//     ложится в очередь правок `market.entry_edit` и ждёт персонал (lib/entry-edits.ts).
//     Ни одна запись справочника не мутирует от анонимного запроса — ни опубликованная, ни
//     черновик.
//
// Человек не выбрал организацию из подсказки, а она есть? Сервер сверяет название по
// УЗКОМУ ключу (`nameKey`: регистр, «ё», кавычки, пробелы) в той же категории — и при
// совпадении тоже кладёт номер в очередь к найденной записи, а не заводит вторую. Ответ
// человеку при этом всегда один и тот же: иначе форма стала бы оракулом очереди модерации,
// и посторонний, перебирая названия, узнавал бы, что лежит в черновиках.
//
// Ограничение частоты — общим счётчиком, не по IP: адрес посетителя мы намеренно не читаем
// и никуда не пишем (M0.A §3.6), а nginx со своей стороны не ставит X-Forwarded-For.
// ⚠️ Он его и не вычищает: заголовок, присланный самим клиентом, доедет сюда. Поэтому
// обещание держится на том, что этот код IP не читает, а не на конфигурации чужого прокси.
// Скромный общий потолок защищает от заливки мусором; таргетированную атаку остановит
// модерация.
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 30;

/**
 * Один ответ на все исходы — см. комментарий в шапке про оракул очереди.
 *
 * ⚠️ Ответ — ФОРМОЙ владельца (`SuggestAnswer`, `lib/entry-edits.ts`): формы ответа не было
 * нигде, а `NextResponse.json()` принимает `any` — то есть TypeScript тело НЕ проверял.
 */
const done = (): NextResponse => {
  const answer: SuggestAnswer = { ok: true };
  return NextResponse.json(answer);
};

export async function POST(request: Request) {
  // Потолок — общим счётчиком (`lib/rate-limit.ts`), как у остальных эндпоинтов.
  // ⚠️ Прежде здесь стояла СВОЯ копия того же счётчика (окно + счётчик в двух переменных
  // модуля): правка потолка в одном месте не доходила до другого, а инвариант проекта
  // требует один экземпляр общего примитива. Поведение прежнее — 30 предложений в час
  // на весь сайт, счёт общий, ключ — ресурс, а не клиент.
  if (limitedSite("suggest:all", MAX_PER_WINDOW, WINDOW_MS)) {
    return refusal("Слишком много предложений подряд — попробуйте позже.", 429);
  }

  // Тело — по общему правилу (`readJsonBody`, `lib/request-input.ts`): тела нет — отказ
  // («Неверный запрос.»), а не падение. Приведение `as` было ложью: тело `null` —
  // валидный JSON, и `body.name` бросал `TypeError` наружу пятисоткой.
  const body = await readJsonBody(request);
  if (!body) return refusalOf(BAD_REQUEST);

  // Honeypot: поле, которое человек не видит и не заполняет. Боты заполняют. Правило одно
  // на продукт — `honeypotFilled` (`lib/request-input.ts`); здесь оно было второй копией.
  // Имя поля — тоже у владельца (`HONEYPOT_FIELD`), как и разметка поля в форме
  // (`components/Honeypot.tsx`).
  if (honeypotFilled(body[HONEYPOT_FIELD])) return done();

  // ⚠️ Границы полей — общими правилами (`lib/form-limits.ts`): те же числа стоят в форме
  // предложения, и правило обязано быть одно. Правка одной половины разъезжалась с другой
  // молча: сервер обрезал тихо, а форма показывала другое.
  const name = textOf(body.name, MAX_ORG_NAME);
  const note = textOf(body.note, MAX_NOTE);
  const address = textOf(body.address, MAX_ADDRESS);
  const category: EntryCategory = CATEGORIES.find((c) => c === body.category) ?? "other";

  // Номеров до трёх за раз. Старое поле `phone` понимаем, чтобы вкладка с прежней формой,
  // открытая до выкатки, не получила отказ.
  const rawPhones: unknown[] = Array.isArray(body.phones) ? body.phones : [body.phone];
  const seen = new Set<string>();
  const phones: string[] = [];
  for (const p of rawPhones) {
    const clean = textOf(p, MAX_PHONE);
    if (!acceptablePhone(clean) || seen.has(phoneKey(clean))) continue;
    seen.add(phoneKey(clean));
    phones.push(clean);
    if (phones.length === MAX_SUGGEST_PHONES) break;
  }
  if (phones.length === 0) {
    return refusal("Нужен хотя бы один телефон с номером.");
  }

  // ⚠️ Экземпляр Payload — у владельца (`payloadInstance`, `lib/payload-instance.ts`): правило
  // было написано в семнадцати местах, и здесь оно было своим — причём СТАТИЧЕСКИМ импортом,
  // то есть в ещё и другом виде: конфиг Payload грузился при загрузке модуля, а не при
  // запросе.
  const payload = await payloadInstance();

  // 1. Человек выбрал организацию из подсказки. id пришёл от клиента, поэтому перечитываем
  //    запись теми же правилами, что и весь мир (`overrideAccess: false`, без сессии —
  //    только опубликованное). Подделанный id черновика или несуществующей записи сюда не
  //    пройдёт, и в очереди персонала не появится строка «к записи #999999».
  let target: number | null = null;
  const pickedId = idOf(body.entryId);
  if (pickedId !== null) {
    // Опубликованность — теми же access-правилами, что и для всего мира, и тем же
    // модулем `lib/published-entry.ts`, что и остальные роуты: своя копия этого чтения
    // была третьей копией одного и того же.
    const picked = await publishedEntry(pickedId);
    target = picked ? picked.id : null;
  }

  // 2. Не выбрал (или выбранную тем временем сняли с публикации) — сверяем название по
  //    узкому ключу. Служебный запрос, `overrideAccess: true`: черновики тоже в счёт, иначе
  //    второй человек, знающий второй номер ещё не проверенной «Стрелы», завёл бы третью.
  //    Из этого запроса наружу не уходит ничего.
  let rejectedTwin: number | null = null;
  if (target === null) {
    if (name.length < 2) {
      return refusal("Нужны название и телефон.");
    }
    const key = nameKey(name);
    // ⚠️ Чтение — ЦЕЛИКОМ (`readAll`, `lib/payload-read.ts`).
    //
    // Раньше здесь стояло `limit: 1000, pagination: false`. `pagination: false` в Payload
    // означает «все записи», но явный `limit` рядом с ним перебивает это: адаптер строит
    // `LIMIT` по числу, а не по флажку. То есть «все» на самом деле было «первые 1000».
    //
    // Чем это обернулось бы. Поиск близнека по названию нужен, чтобы не завести вторую
    // «Стрелу» — ровно то, о чём говорит модуль подсказок: «именно так рождаются
    // дубли». И если живая «Стрела» стояла за пределом потолка, близнека не находило —
    // и человек завёл бы вторую карточку. Для справочника маленького города это пока
    // латентно, но правило «читать целиком» одно на продукт.
    const docs = await readAll<{ id: number; name: string; status?: string | null }>(
      payload,
      "entries",
      { category: { equals: category } },
      { depth: 0, overrideAccess: true },
    );
    const twins = docs.filter((d) => nameKey(d.name) === key);
    // Отклонённую запись не воскрешаем и в неё не пишем: номер, дописанный в невидимую
    // отклонённую карточку, исчез бы бесследно. Такое предложение становится новым
    // черновиком, но с пометкой для персонала, что это название уже отклонялось.
    const live = twins.find((d) => d.status !== "rejected");
    if (live) target = live.id;
    else if (twins[0]) rejectedTwin = twins[0].id;
  }

  if (target !== null) {
    if (!(await entryEditsReady())) {
      return refusal("Приём номеров к существующим организациям пока недоступен.", 503);
    }
    for (const phone of phones) await createEntryEdit(target, phone, note || null);
    return done();
  }

  await createSuggestedEntry(payload, {
    name,
    category,
    phones: phones.map((number) => ({ number })),
    ...(address ? { address } : {}),
    note: note || undefined,
    source: rejectedTwin
      ? `предложено посетителем; такое название уже отклонялось (#${rejectedTwin})`
      : "предложено посетителем",
  });

  return done();
}
