// Корпус организаций для подсказок — ТОЛЬКО анонимная проекция.
//
// ⚠️ Кэш вынесен в отдельный модуль не для порядка. В нём лежит список, который увидит
// любой посторонний, и единственное, что гарантирует, что туда не попадёт черновик, — то,
// что у этого модуля нет доступа к пользователю вообще: `payload.find` здесь зовётся без
// `req`, значит access-правило коллекции идёт по анонимной ветке и отдаёт только
// опубликованное. Держи кэш рядом с кодом, у которого сессия есть, — и однажды туда
// положат не ту проекцию; граница модуля делает эту ошибку невозможной, а не маловероятной.
//
// По той же причине подсказки ВСЕГДА анонимны, даже для вошедшего персонала: персоналу
// справочник показывает админка, а форма предложения — посетительская.
//
// Свежесть — TTL 30 секунд, без хуков в коллекции: персонал опубликовал карточку — через
// полминуты её подскажут. Для справочника маленького города этого достаточно, а хук в
// `collections/Entries.ts` связал бы конфиг Payload с кэшем подсказок ради тридцати секунд.

import type { OrgSuggestion } from "./org-search.ts";
import { readAll } from "./payload-read.ts";

const TTL_MS = 30_000;
let cache: { at: number; rows: OrgSuggestion[] } | null = null;

export async function publishedOrgs(now: number = Date.now()): Promise<OrgSuggestion[]> {
  if (cache && now - cache.at < TTL_MS) return cache.rows;

  const { getPayload } = await import("payload");
  const { default: config } = await import("@payload-config");
  const payload = await getPayload({ config });
  // ⚠️ Чтение — ЦЕЛИКОМ (`readAll`, `lib/payload-read.ts`).
  //
  // Раньше здесь стояло `limit: 1000, pagination: false`. `pagination: false` в Payload
  // означает «все записи», но явный `limit` рядом с ним перебивает это: адаптер строит
  // `LIMIT` по числу, а не по флажку. То есть «все» на самом деле было «первые 1000», и
  // корпус подсказок молча терял организации, которые стояли дальше. Для справочника
  // маленького города это пока латентно, но правило «читать целиком» одно на продукт.
  //
  // `overrideAccess: false` — без `req`, анонимная ветка access-правила: только
  // опубликованное. Это свойство САМОГО чтения, и правило его не меняет.
  const docs = await readAll<{
    id: number;
    name: string;
    category: OrgSuggestion["category"];
    phones?: { number: string }[] | null;
    address?: string | null;
  }>(payload, "entries", undefined, { depth: 0, sort: "name", overrideAccess: false });

  const rows: OrgSuggestion[] = docs.map((d) => ({
    id: d.id,
    name: d.name,
    category: d.category,
    phones: (d.phones ?? []).map((p) => p.number),
    address: d.address ?? null,
  }));
  cache = { at: now, rows };
  return rows;
}
