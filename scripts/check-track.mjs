// Сквозная проверка схемы трасс на живом PostgreSQL.
//
// Схему, которую нельзя прогнать до прода, проверяют на проде — самой дорогой площадке из
// возможных. Здесь в схеме `track` исполняется ТОТ ЖЕ DDL, что уходит миграцией
// (lib/track-ddl.ts — один экземпляр текста), и проверяется всё, что должно работать: приём
// пачками, идемпотентность досылки, шифрование и его привязка к месту, автозакрытие,
// свёртка на T+48 ч, удаление по возрасту вместе с его инвариантом.
//
// Проверка не декоративная: на первом же прогоне она поймала настоящий изъян — поездка без
// единой точки не сворачивалась и не гасилась по сроку, то есть оставалась строкой без
// конца жизни (запрещено M0.A §3.6). Теперь такие поездки удаляются с записью в журнал.
//
// Запуск: npm run check:track   (нужен PostgreSQL: локальный из .env.local или DATABASE_URI)
//
// Схема `track` в конце сносится. Если в ней уже есть поездки, проверка НЕ запускается.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";

// DATABASE_URI из окружения имеет приоритет: в CI никакого .env.local нет.
let uri = process.env.DATABASE_URI;
if (!uri) {
  try {
    uri = readFileSync(".env.local", "utf8").match(/DATABASE_URI=(.*)/)?.[1]?.trim();
  } catch {
    /* .env.local может не существовать — сообщим ниже */
  }
}
if (!uri) {
  console.error("нет DATABASE_URI ни в окружении, ни в .env.local — сначала npm run db:setup");
  process.exit(1);
}

// Ключ шифрования для проверки — одноразовый, в репозиторий не попадает.
process.env.TRACK_ENCRYPTION_KEY = `1:${randomBytes(32).toString("base64")}`;

// Модули приёма читают DATABASE_URI из окружения — подставляем до их импорта.
process.env.DATABASE_URI = uri;

const { TRACK_DDL_ALL } = await import("../lib/track-ddl.ts");
const crypto = await import("../lib/track-crypto.ts");
const maint = await import("../lib/track-maintenance.ts");
const trips = await import("../lib/track-trips.ts");
const gate = await import("../lib/track-gate.ts");
const sched = await import("../lib/track-scheduler.ts");
// Замок — у ВЛАДЕЛЬЦА (`lib/advisory-lock.ts`), и гейт берёт его ОТТУДА.
//
// ⚠️ Почему не «как его держал бы другой процесс» — SQL руками. Гейт — единственный, кто
// доказывает, что замок защищает операцию: он держит замок на ОТДЕЛЬНОМ соединении и проверяет,
// что операция модуля ЖДЁТ. Но «какой именно замок» гейт знал не из владельца, а из своей
// копии SQL — то есть доказывал не «тот же замок, что у модуля», а «какой-то замок».
//
// Чем это обернулось (промт КАРМАНА #1452). Свёртка поездки держалась гейтом на СЕССИОННОМ
// замке (`pg_advisory_lock`) с ручным `pg_advisory_unlock` — то есть ровно той формой, которую
// владелец объявляет смертельной (`lib/track-maintenance.ts`: «замок уровня сессии… утечь в
// пул может»). И ручного отпускания в ветке отказа не было вовсе: если проверка падала
// (ровно тогда, когда она ловит поломку), соединение возвращалось в пул с живым замком и
// открытой транзакцией.
//
// Теперь гейт берёт замок у владельца: `takeAdvisoryLock` — по строковому ключу,
// `takeAdvisoryLockById` — по паре целых (класс замка свёртки и номер поездки). Форма —
// уровня ТРАНЗАКЦИИ, то есть умирает вместе с транзакцией и утечь в пул не может. Поведение
// прежнее: блокирует та же пара целых в том же пространстве ключей.
const { takeAdvisoryLock, takeAdvisoryLockById } = await import("../lib/advisory-lock.ts");
// Календарная дата суток — общий примитив (`lib/day.ts`), а не своя копия в гейте:
// гейт, который проверяет «один экземпляр правила», не должен держать второй.
// Там же — начало суток: и по моменту, и по записи дня (одна форма правила, две формы входа).
const { utcDay, utcDayStartOf } = await import("../lib/day.ts");
// Предел пачки — у владельца (`lib/track-limits.ts`), а не через переэкспорт из модуля
// поездки: у границы один владелец и один путь импорта (гейт `check:brain`, §5.23).
const { MAX_BATCH } = await import("../lib/track-limits.ts");
// Шаг чтения из сырого SQL — у владельца (`lib/sql-read.ts`): сколько строк берётся за один
// запрос. Проверка берёт его у владельца, чтобы всегда пересекать границу страницы: строк
// должно быть БОЛЬШЕ шага, иначе постраничное чтение не проверено вовсе.
const { SQL_STEP } = await import("../lib/sql-read.ts");
// Сроки, которые мы называем человеку, — у владельца (`lib/retention-limits.ts`). Гейт берёт
// их ОТТУДА, а не у модулей, где срок выводился раньше: иначе проверка «срок владельца
// совпал с тем, что гасит регламент» проверяла бы саму себя.
const limits = await import("../lib/retention-limits.ts");
// Граница по сроку — у ВЛАДЕЛЬЦА (`lib/retention-cut.ts`): и «N суток назад», и «N суток
// спустя», и «сколько суток прошло». Гейт, который проверяет «один экземпляр правила», не
// должен держать второй: проверочные даты строятся тем же правилом, что и продукт.
const { daysAfter, daysBefore, daysSince, hoursAfter } = await import("../lib/retention-cut.ts");
// Слово рядом с числом — у владельца (`lib/plural.ts`): гейт ждёт ту же строку, которую
// видит человек на карточке.
const { daysText } = await import("../lib/plural.ts");

let failed = 0;
const ok = (m) => console.log(`✓ ${m}`);
const fail = (m) => { console.error(`✗ ${m}`); failed++; };
const eq = (a, b, m) => (a === b ? ok(`${m}: ${a}`) : fail(`${m}: получено ${a}, ожидалось ${b}`));

/**
 * Барьер для гонок: оба читателя должны дойти до чтения прежде, чем кто-то продолжит.
 *
 * ⚠️ Зачем он, а не просто задержка. Задержка в заглушке НЕ гарантирует нужного
 * переплетения: два запроса, проснувшись одновременно, могут в порядке микрозадач
 * разойтись так, что первый успеет записать своё ДО того, как второй прочитает, — и гонка
 * не проявится даже на сломанном коде. Барьер ждёт ОБОих: читатель не продолжает, пока
 * не пришёл второй.
 *
 * Таймаут — страховка, а не украшение: под advisory-замком (новое поведение) второй
 * читатель не дойдёт до чтения вовсе, потому что первый ещё держит замок. Ждать его
 * вечно нельзя — иначе проверка встанет вместо того, чтобы кого-то поймать.
 */
function makeBarrier(waiters) {
  let arrived = 0;
  let open = null;
  const gate = new Promise((res) => { open = res; });
  return async () => {
    arrived += 1;
    if (arrived >= waiters) open();
    await Promise.race([gate, new Promise((res) => setTimeout(res, 300))]);
  };
}

// Схема `track` поднимается в рабочей базе разработчика и сносится в конце: роль проекта
// намеренно не имеет права CREATEDB (npm run db:setup отзывает лишнее), и заводить ради
// проверки отдельную базу было бы либо расширением прав, либо ручным шагом.
//
// Предохранитель: если в схеме уже есть данные — не трогаем ничего. Проверка не должна
// однажды снести чью-то работу только потому, что её запустили не в тот момент.
const pool = new pg.Pool({ connectionString: uri });

try {
  const { rows: [exists] } = await pool.query(
    `SELECT to_regclass('track.trip') IS NOT NULL AS yes`,
  );
  if (exists.yes) {
    const { rows: [n] } = await pool.query(`SELECT count(*)::int c FROM track.trip`);
    if (n.c > 0) {
      console.error(`в схеме track уже ${n.c} поездок — проверка не запускается, чтобы ничего не снести`);
      process.exit(1);
    }
  }
  // --- ключ из systemd-credential имеет приоритет над переменной окружения
  //
  // На проде переменной TRACK_ENCRYPTION_KEY нет вовсе: ключ подаётся credential'ом, потому
  // что переменные окружения процесса читаются соседями по общему боксу через
  // /proc/<pid>/environ. Если приоритет однажды сломается, прод молча возьмёт не тот ключ —
  // а «не тот ключ» это нечитаемые трассы, обнаруживаемые в худший момент.
  {
    const dir = mkdtempSync(join(tmpdir(), "track-cred-"));
    // Эпоха в credential нарочно другая: так видно, ЧТО именно прочиталось.
    writeFileSync(join(dir, "track_key"), `7:${randomBytes(32).toString("base64")}\n`);
    process.env.CREDENTIALS_DIRECTORY = dir;
    crypto.resetKeyCacheForTests();
    eq(crypto.currentEpoch(), 7, "эпоха ключа прочитана из credential, а не из переменной");
    delete process.env.CREDENTIALS_DIRECTORY;
    rmSync(dir, { recursive: true, force: true });
    crypto.resetKeyCacheForTests();
    eq(crypto.currentEpoch(), 1, "без credential берётся переменная окружения");
  }

  await pool.query(`DROP SCHEMA IF EXISTS track CASCADE`);
  await pool.query(TRACK_DDL_ALL);
  ok("DDL применился");

  // --- гейт этапа A: запись закрыта по умолчанию
  //
  // Стенд открыт наружу, и открытый эндпоинт записи означал бы, что поездку может записать
  // посторонний — то есть переход на этап B без единого решения владельца. Гейт проверяется
  // здесь, а не только глазами в коде, потому что цена ошибки — пересечённая граница.
  //
  // Токена, который надо вводить, больше нет: право записи даёт сессия приложения. Здесь
  // проверяется мастер-выключатель — единственная часть гейта, которая не требует поднимать
  // Payload. Ветка «вошёл / не вошёл» проверяется по HTTP на релизном пакете.
  {
    const req = () => new Request("https://x/api/track");
    const saveR = process.env.TRACK_RECORDING;

    delete process.env.TRACK_RECORDING;
    eq((await gate.checkRecordingGate(req())).status, 404,
      "без TRACK_RECORDING запись невидима, код");

    // Выключатель отвечает на вопрос «открыт ли этап записи вообще» и обязан закрывать
    // дверь раньше, чем начнётся разговор о том, кто пришёл.
    process.env.TRACK_RECORDING = "off";
    eq((await gate.checkRecordingGate(req())).status, 404, "TRACK_RECORDING=off — тоже 404");

    if (saveR === undefined) delete process.env.TRACK_RECORDING; else process.env.TRACK_RECORDING = saveR;
  }

  const DAY = "2026-09-07";                       // понедельник
  const startedAt = new Date("2026-09-07T08:00:00Z");
  await maint.ensurePartitions(pool, startedAt);
  const runway = await maint.partitionRunwayDays(pool, startedAt);
  if (runway === null) {
    // «Запас НЕ ПРОЧИТАН» на живой базе с каноническими границами невозможно: значит правило
    // «не прочиталось → не молчать» разошлось с тем, как границы читаются на самом деле.
    fail("партиций вперёд: запас НЕ ПРОЧИТАН — граница партиции не разобралась");
  } else {
    runway >= 14 ? ok(`партиций вперёд: ${runway} суток`) : fail(`партиций вперёд всего ${runway} суток`);
  }

  // --- заводим поездку
  const tripKey = crypto.newTripKey();
  const epoch = crypto.currentEpoch();
  const { rows: [trip] } = await pool.query(
    `INSERT INTO track.trip (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [crypto.installRef("install-проверка"), randomBytes(16), startedAt, DAY, Buffer.alloc(0), epoch],
  );
  await pool.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`,
    [trip.id, crypto.wrapTripKey(tripKey, trip.id, epoch)]);
  ok(`поездка ${trip.id} заведена`);

  // --- приём пачки
  // Трасса с поворотами, а не прямая: на прямой Douglas–Peucker честно оставляет две точки,
  // и такой «тест» проверял бы только то, что алгоритм умеет схлопывать отрезок.
  // Здесь пять кварталов с поворотами на 90°, шум GPS ±3 м — заметно ниже eps 15 м.
  const N = 150;
  const LEG = 30;
  const mkPoint = (i) => {
    const leg = Math.floor(i / LEG);          // какой квартал
    const k = i % LEG;                        // шаг внутри квартала
    const east = leg % 2 === 0;               // чередуем восток / север
    const base = { lat: 565120000, lng: 507030000 };
    for (let l = 0; l < leg; l++) {
      if (l % 2 === 0) base.lng += LEG * 900; else base.lat += LEG * 500;
    }
    return {
      tMs: i * 3000,
      latE7: base.lat + (east ? 0 : k * 500) + ((i * 37) % 60) - 30,
      lngE7: base.lng + (east ? k * 900 : 0) + ((i * 53) % 60) - 30,
      accDm: 80 + (i % 30),
      spdCms: 900 + (i % 100),
      flags: i === 0 ? 0b10 : i === N - 1 ? 0b100 : 0,
      stopS: 0,
    };
  };

  async function ingest(from, to) {
    const vals = [];
    const params = [];
    for (let i = from; i < to; i++) {
      const boxed = crypto.sealPoint(tripKey, trip.id, i, startedAt.getTime(), mkPoint(i));
      params.push(DAY, trip.id, i, boxed);
      const b = params.length;
      vals.push(`($${b - 3}, $${b - 2}, $${b - 1}, $${b})`);
    }
    const r = await pool.query(
      `INSERT INTO track.point (day, trip_id, seq, pt) VALUES ${vals.join(",")}
       ON CONFLICT (day, trip_id, seq) DO NOTHING`,
      params,
    );
    return r.rowCount;
  }

  eq(await ingest(0, 100), 100, "принято точек первой пачкой");
  eq(await ingest(0, 100), 0, "повтор той же пачки вставил");
  eq(await ingest(50, N), 50, "досылка с перекрытием вставила");

  const { rows: [cnt] } = await pool.query(
    `SELECT count(*)::int n FROM track.point WHERE day = $1 AND trip_id = $2`, [DAY, trip.id]);
  eq(cnt.n, N, "всего точек");

  // --- размер строки: то самое число, ради которого выбиралась раскладка
  const { rows: [sz] } = await pool.query(
    `SELECT sum(pg_relation_size(c.oid))::bigint heap, sum(pg_indexes_size(c.oid))::bigint idx
       FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid
       JOIN pg_class p ON p.oid = i.inhparent
       JOIN pg_namespace n ON n.oid = p.relnamespace
      WHERE n.nspname='track' AND p.relname='point'`);
  ok(`байт на точку на этом объёме: ${((Number(sz.heap) + Number(sz.idx)) / N).toFixed(1)} (мало строк — накладные партиции видны крупно)`);

  // --- расшифровка и защита от подмены
  const { rows: [one] } = await pool.query(
    `SELECT seq, pt FROM track.point WHERE day=$1 AND trip_id=$2 AND seq=42`, [DAY, trip.id]);
  const got = crypto.openPoint(tripKey, trip.id, 42, startedAt.getTime(), one.pt);
  eq(got.latE7, mkPoint(42).latE7, "координата расшифровалась");

  try {
    crypto.openPoint(tripKey, trip.id, 43, startedAt.getTime(), one.pt);
    fail("шифротекст точки 42 принят как точка 43 — AAD не связывает seq");
  } catch { ok("шифротекст нельзя переставить в чужой seq (AAD связывает)"); }

  try {
    const other = new Date(startedAt.getTime() + 1000).getTime();
    crypto.openPoint(tripKey, trip.id, 42, other, one.pt);
    fail("подмена started_at не обнаружена");
  } catch { ok("подмена started_at обнаружена (иммутабельность криптографическая)"); }

  // --- спринт 4: ссылка доступа и лестница «мёртвой руки» (M0.A §5.3, §6.3)
  //
  // Проверяется на той же поездке, на базе, без HTTP: правильность verifier'а, что маршрут
  // скрыт по умолчанию, и что лестница поднимает тревогу, снимает её по «всё в порядке» и
  // раскрывает маршрут только после окна отмены. Раскрытие необратимо — это тоже утверждение.
  {
    const share = await import("../lib/track-share.ts");
    const { createHash } = await import("node:crypto");
    const lookup = randomBytes(16);
    const verifier = randomBytes(32).toString("base64url");
    await pool.query(
      `INSERT INTO track.share (trip_id, lookup_id, verifier_hash, label) VALUES ($1, $2, $3, 'маме')`,
      [trip.id, lookup, createHash("sha256").update(verifier).digest()],
    );
    eq(share.parseLookup(lookup.toString("base64url"))?.length, 16, "lookup из пути разбирается");

    let v = await share.resolveShare(lookup, verifier, null, startedAt);
    eq(v.ok, true, "ссылка открывается по verifier");
    eq(v.ok && v.view.status, "recording", "статус открытой поездки");
    eq(v.ok && v.view.trackVisible, false, "маршрут скрыт по умолчанию");
    eq((await share.resolveShare(lookup, "not-the-verifier-xxxxxxxx", null)).ok, false, "чужой verifier отвергнут");
    eq((await share.resolveShare(lookup, null, 7)).ok, false, "сессия без привязки не даёт доступа");

    // привязка к вошедшему: первое открытие с ключом, дальше — по сессии
    v = await share.resolveShare(lookup, verifier, 7, startedAt);
    eq(v.ok && v.view.boundToViewer, true, "вошедший привязан к ссылке");
    eq((await share.resolveShare(lookup, null, 7)).ok, true, "дальше — по сессии без ключа");
    eq((await share.resolveShare(lookup, null, 8)).ok, false, "чужая сессия — нет");

    // ⚠️ Привязка — к ТОМУ, к кому привязана, а не «к кому-то». «Поездки знакомых»
    // отбираются по `viewer_user_id = вошедший`, и обещание «эта поездка есть и в вашем
    // списке» при чужой привязке — враньё: человек ждёт поездку там, где её нет.
    // Раньше признак стоял «привязана к кому угодно», и второй зритель с тем же ключом
    // видел чужое обещание.
    v = await share.resolveShare(lookup, verifier, 8, startedAt);
    eq(v.ok, true, "чужой вошедший с ключом поездку видит");
    eq(v.ok && v.view.boundToViewer, false, "но привязка — не его: в «поездках знакомых» её нет");
    v = await share.resolveShare(lookup, verifier, null, startedAt);
    eq(v.ok && v.view.boundToViewer, false, "анонимному зрителю «есть в вашем списке» не обещают");
    v = await share.resolveShare(lookup, null, 7, startedAt);
    eq(v.ok && v.view.boundToViewer, true, "а привязанный видит: поездка в его списке есть");

    // ⚠️ Счётчик просмотров считает ОТКРЫТИЯ, а не опросы страницы. Страница опрашивает
    // сервер каждые 10 с (чат, живой трек), и пассажир в своей панели видел «открывали
    // 47 раз» у одного человека — по шести в минуту. Опрос помечен клиентом; без метки
    // поведение прежнее (считается), чтобы старый клиент не потерял открытия.
    const { rows: [vc0] } = await pool.query(
      `SELECT view_count, last_viewed_at FROM track.share WHERE lookup_id = $1`, [lookup]);
    const later = new Date(startedAt.getTime() + 60_000);
    await share.resolveShare(lookup, verifier, null, later, true);
    const { rows: [vc1] } = await pool.query(
      `SELECT view_count, last_viewed_at FROM track.share WHERE lookup_id = $1`, [lookup]);
    eq(vc1.view_count, vc0.view_count, "опрос страницы не увеличивает счётчик открытий");
    eq(vc1.last_viewed_at?.getTime(), vc0.last_viewed_at?.getTime(), "опрос не двигает время последнего просмотра");
    await share.resolveShare(lookup, verifier, null, later, false);
    const { rows: [vc2] } = await pool.query(
      `SELECT view_count, last_viewed_at FROM track.share WHERE lookup_id = $1`, [lookup]);
    eq(vc2.view_count, vc0.view_count + 1, "а обычное открытие — увеличивает счётчик");
    eq(vc2.last_viewed_at?.getTime(), later.getTime(), "и двигает время последнего просмотра");

    // ⚠️ ОПРОС НЕ ПРИВЯЗЫВАЕТ ССЫЛКУ К ВОШЕДШЕМУ (промт КАРМАНА #1183).
    //
    // Метка `poll` означает «страница перечитывает тот же открытый документ», и она
    // обязана значить одно и то же для счётчика открытий, времён просмотра И привязки к
    // вошедшему («поездки знакомых»). Раньше привязка была единственным столбцом этого
    // UPDATE, который метку игнорировал, — и ссылка могла привязаться к тому, кто зашёл
    // в «ПОЗВОНИ» ПОСЛЕ открытия (клиент шлёт verifier в каждом запросе, `components/
    // TripView.tsx`), а не к тому, кто её открыл.
    {
      const lookup2 = randomBytes(16);
      const verifier2 = randomBytes(32).toString("base64url");
      await pool.query(
        `INSERT INTO track.share (trip_id, lookup_id, verifier_hash, label) VALUES ($1, $2, $3, 'маме')`,
        [trip.id, lookup2, createHash("sha256").update(verifier2).digest()],
      );
      await share.resolveShare(lookup2, verifier2, 77, startedAt, true);
      const { rows: [b0] } = await pool.query(
        `SELECT viewer_user_id FROM track.share WHERE lookup_id = $1`, [lookup2]);
      eq(b0.viewer_user_id, null, "опрос не привязывает ссылку к вошедшему");
      await share.resolveShare(lookup2, verifier2, 77, startedAt, false);
      const { rows: [b1] } = await pool.query(
        `SELECT viewer_user_id FROM track.share WHERE lookup_id = $1`, [lookup2]);
      eq(b1.viewer_user_id, 77, "а открытие с ключом — привязывает к вошедшему");
    }

    // лестница на времени поездки: silenceMin молчания → тревога
    const min = (n) => new Date(startedAt.getTime() + n * 60_000);
    await pool.query(`UPDATE track.trip SET last_point_at = $2 WHERE id = $1`, [trip.id, startedAt]);
    let r = await share.escalateTrips(pool, min(share.ALARM.silenceMin - 1));
    eq(r.alarmed, 0, "до порога тревоги нет");
    r = await share.escalateTrips(pool, min(share.ALARM.silenceMin + 1));
    eq(r.alarmed, 1, "тревога после порога молчания");
    v = await share.resolveShare(lookup, verifier, null, min(share.ALARM.silenceMin + 1));
    eq(v.ok && v.view.status, "silent", "контакт видит «данные не поступают»");
    eq(v.ok && v.view.trackVisible, false, "маршрут ещё скрыт");

    // точки снова пошли → тревога снята
    await pool.query(`UPDATE track.trip SET last_point_at = $2 WHERE id = $1`, [trip.id, min(share.ALARM.silenceMin + 2)]);
    r = await share.escalateTrips(pool, min(share.ALARM.silenceMin + 3));
    eq(r.calmed, 1, "точки пошли — тревога снята");

    // молчание, тревога, окно отмены → раскрытие
    const t0 = share.ALARM.silenceMin + 2 + share.ALARM.silenceMin + 1;
    r = await share.escalateTrips(pool, min(t0));
    eq(r.alarmed, 1, "тревога повторно");
    r = await share.escalateTrips(pool, min(t0 + share.ALARM.cancelWindowMin - 1));
    eq(r.disclosed, 0, "внутри окна отмены раскрытия нет");
    r = await share.escalateTrips(pool, min(t0 + share.ALARM.cancelWindowMin + 1));
    eq(r.disclosed, 1, "после окна — раскрыто");
    v = await share.resolveShare(lookup, verifier, null, min(t0 + share.ALARM.cancelWindowMin + 1));
    eq(v.ok && v.view.status, "disclosed", "контакт видит раскрытие");
    eq(v.ok && v.view.track.length, N, "маршрут расшифрован целиком");
    eq(v.ok && v.view.track[42].lat, mkPoint(42).latE7 / 1e7, "координата точки 42 в маршруте");

    // необратимость: точки пошли снова — раскрытие остаётся
    await pool.query(`UPDATE track.trip SET last_point_at = $2 WHERE id = $1`, [trip.id, min(t0 + 30)]);
    r = await share.escalateTrips(pool, min(t0 + 31));
    eq(r.calmed, 0, "после раскрытия тревога не снимается");
    const { rows: [d] } = await pool.query(`SELECT disclosed_at IS NOT NULL AS yes FROM track.trip WHERE id = $1`, [trip.id]);
    eq(d.yes, true, "раскрытие необратимо");

    // --- спринт 6: переписка в контуре поездки
    {
      const chat = await import("../lib/track-chat.ts");
      await pool.query(`UPDATE track.trip SET write_token_hash = $2 WHERE id = $1`,
        [trip.id, createHash("sha256").update("write-проверка", "utf8").digest()]);
      let r = await chat.contactSend(lookup, verifier, null, "  где ты?  ");
      eq(r.ok && r.seq, 0, "контакт написал (seq 0, пробелы схлопнуты)");
      r = await chat.passengerSend(trip.id, "write-проверка", "выезжаю, 5 минут");
      eq(r.ok && r.seq, 1, "пассажир ответил (seq 1)");
      eq((await chat.contactSend(lookup, "wrong-verifier-xxxxxxxxxxxx", null, "x")).ok, false, "чужой ключ писать не может");
      eq((await chat.passengerSend(trip.id, "wrong-token", "x")).ok, false, "чужой writeToken писать не может");
      eq((await chat.contactSend(lookup, verifier, null, "x".repeat(600))).ok, false, "600 символов — отказ");
      const msgs = await chat.listMessages(trip.id);
      eq(msgs.length, 2, "сообщений в поездке");
      eq(msgs[0].text, "где ты?", "текст контакта расшифрован");
      eq(msgs[0].via, "маме", "подпись ссылки у сообщения контакта");
      eq(msgs[1].author, "passenger", "автор второго — пассажир");
      // шифротекст сообщения нельзя подсунуть под другой seq
      const { rows: [row] } = await pool.query(`SELECT body FROM track.message WHERE trip_id = $1 AND seq = 0`, [trip.id]);
      try { crypto.openMessage(tripKey, trip.id, 1, startedAt.getTime(), row.body); fail("сообщение принято под чужим seq"); }
      catch { ok("сообщение нельзя переставить под чужой seq (AAD связывает)"); }
      // номер для связи
      eq(await chat.setContactPhone(trip.id, "write-проверка", "+7 (912) 000-00-00"), true, "номер для связи сохранён");
      eq(await chat.readContactPhone(trip.id), "+79120000000", "номер читается только цифрами");
      const vv = await share.resolveShare(lookup, verifier, null, startedAt);
      eq(vv.ok && vv.view.messages.length, 2, "переписка в ответе просмотра");
      eq(vv.ok && vv.view.contactPhone, "+79120000000", "номер в ответе просмотра");
      // свёртка убивает переписку и номер
      await pool.query(`UPDATE track.trip SET rolled_at = now() WHERE id = $1`, [trip.id]);
      eq(await chat.pruneChat(pool), 3, "при свёртке удалено: 2 сообщения + номер");
      eq((await chat.listMessages(trip.id)).length, 0, "после свёртки переписки нет");
      eq((await chat.contactSend(lookup, verifier, null, "ещё")).ok, false, "в свёрнутую поездку не пишут");
      const { rows: [er] } = await pool.query(`SELECT count(*)::int n FROM track.erasure_log WHERE action = 'prune_chat'`);
      eq(er.n, 1, "удаление переписки в журнале уничтожения");
      await pool.query(`UPDATE track.trip SET rolled_at = NULL, write_token_hash = NULL WHERE id = $1`, [trip.id]);
    }

    // --- причина отказа переписки названа по ОДНОМУ правилу ─────────────────────────────
    //
    // ⚠️ Что здесь. Переписка двусторонняя, и правило «почему сообщение не отправилось» одно,
    // а выражалось двумя способами: у пассажира — словами прямо в роуте («Переписка закрыта.»,
    // «Слишком много сообщений.»), у контакта — МАШИННЫМИ кодами (`{ error: "closed" }`).
    // И оба раза человек получал одно и то же «не отправилось — попробуйте ещё раз»: сервер
    // причину называл, а браузер её терял.
    //
    // Проверка — на живой базе и на настоящих отказах модуля: причина, которую модуль
    // возвращает, переводится владельцем в слова и код ответа, — и оба пути (пассажир и
    // контакт) говорят ОДНО И ТО ЖЕ. Раньше это было не так, и проверить было нечем: слов
    // отказа не существовало в одном месте, их нельзя было предъявить.
    {
      const chat = await import("../lib/track-chat.ts");
      const { chatRefusal } = await import("../lib/chat-answer.ts");
      const { MAX_TEXT } = await import("../lib/track-limits.ts");
      await pool.query(`UPDATE track.trip SET write_token_hash = $2 WHERE id = $1`,
        [trip.id, createHash("sha256").update("write-проверка", "utf8").digest()]);

      // Контакт с чужим ключом.
      const forbidden = await chat.contactSend(lookup, "wrong-verifier-xxxxxxxxxxxx", null, "x");
      eq(forbidden.ok, false, "переписка: контакт с чужим ключом — отказ");
      eq(forbidden.ok === false ? chatRefusal(forbidden.reason).status : 0, 404,
        "переписка: чужой ключ — 404, а не «вы слишком много написали»");
      // Пассажир с чужим токеном — то же самое словами: поездки для него нет.
      const wrongToken = await chat.passengerSend(trip.id, "wrong-token", "x");
      eq(wrongToken.ok === false ? chatRefusal(wrongToken.reason).text : "",
        forbidden.ok === false ? chatRefusal(forbidden.reason).text : "",
        "переписка: пассажир и контакт говорят об отсутствии поездки ОДНО И ТО ЖЕ");

      // Текст не влезает в предел.
      const long = await chat.contactSend(lookup, verifier, null, "x".repeat(600));
      eq(long.ok === false ? chatRefusal(long.reason).status : 0, 400, "переписка: длинный текст — 400");
      eq(long.ok === false ? chatRefusal(long.reason).text : "",
        `Текст от 1 до ${MAX_TEXT} символов.`, "переписка: длинный текст назван словами");

      // Свёрнутая поездка — переписка закрыта.
      await pool.query(`UPDATE track.trip SET rolled_at = now() WHERE id = $1`, [trip.id]);
      const closed = await chat.contactSend(lookup, verifier, null, "ещё");
      eq(closed.ok === false ? chatRefusal(closed.reason).status : 0, 409, "переписка: свёрнутая поездка — 409");
      eq(closed.ok === false ? chatRefusal(closed.reason).text : "", "Переписка закрыта.",
        "переписка: закрытая переписка названа словами");
      await pool.query(`UPDATE track.trip SET rolled_at = NULL WHERE id = $1`, [trip.id]);

      // Отозванная ссылка.
      await pool.query(`UPDATE track.share SET revoked_at = now() WHERE trip_id = $1`, [trip.id]);
      const revoked = await chat.contactSend(lookup, verifier, null, "ещё");
      eq(revoked.ok === false ? chatRefusal(revoked.reason).status : 0, 410, "переписка: отозванная ссылка — 410");
      eq(revoked.ok === false ? chatRefusal(revoked.reason).text : "", "Доступ к этой поездке отозван.",
        "переписка: отозванная ссылка названа словами");
      await pool.query(`UPDATE track.share SET revoked_at = NULL WHERE trip_id = $1`, [trip.id]);

      await pool.query(`UPDATE track.trip SET write_token_hash = NULL WHERE id = $1`, [trip.id]);
    }

    // --- потолок переписки и окно её чтения — одно число
    //
    // ⚠️ Что здесь. «Сколько сообщений можно написать в поездку» и «сколько сообщений видно» —
    // это ОДНО правило, и оно обязано быть одним числом. Разошлись они молча: потолок записи
    // был 300, а `listMessages` читал `ORDER BY seq DESC LIMIT 200`.
    //
    // Чем это обернулось. В поездке с 201 и более сообщениями первые сто были не видны НИКОМУ:
    // их шифровали, считали по ним лимит записи, хранили по сроку и удаляли вместе с сырьём —
    // а показать их не мог ни пассажир, ни контакт по ссылке (клиент перезаписывает список
    // ответом целиком, `components/ShareTripPanel.tsx`). Документ обещает «до 300 сообщений
    // на поездку» (`docs/SHARING.md`) — то есть обещанное человек получал не полностью, и
    // молча.
    //
    // Проверка — на живой базе и на настоящих вызовах модуля: поездка заполняется потолком
    // сообщений, и требуется, чтобы ВСЕ они были видны — и пассажиру, и контакту по ссылке.
    // Плюс сам потолок записи: сверх него не пишут.
    {
      const chat = await import("../lib/track-chat.ts");
      // Потолок — у владельца (`lib/track-limits.ts`), а не свой: у границы один владелец и
      // один путь импорта (гейт `check:brain`, §5.23).
      const { MAX_PER_TRIP } = await import("../lib/track-limits.ts");
      // Сообщения пишем прямо в базу, минуя запись модуля: запись отвечает «сверх потолка не
      // пишут», а проверке нужно ЗАПОЛНИТЬ поездку целиком. Шифротекст — настоящий, ключом
      // поездки: AAD связывает сообщение с поездкой и с порядковым номером.
      const params = [];
      const tuples = [];
      for (let seq = 0; seq < MAX_PER_TRIP; seq++) {
        const base = params.length;
        params.push(
          trip.id, seq, null, 1, startedAt,
          crypto.sealMessage(tripKey, trip.id, seq, startedAt.getTime(), `переписка ${seq}`),
        );
        tuples.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
      }
      await pool.query(
        `INSERT INTO track.message (trip_id, seq, share_id, author, at, body) VALUES ${tuples.join(", ")}`,
        params,
      );
      // Читаем настоящим модулем: видно должно быть ВСЁ, что написано.
      const all = await chat.listMessages(trip.id);
      eq(all.length, MAX_PER_TRIP, "переписка: видно все сообщения поездки, а не только последние");
      eq(all[0]?.seq, 0, "переписка: самое первое сообщение видно — окно чтения его не съедает");
      eq(all[all.length - 1]?.seq, MAX_PER_TRIP - 1, "переписка: последнее сообщение видно");
      // Пассажир читает свою переписку по writeToken.
      await pool.query(`UPDATE track.trip SET write_token_hash = $2 WHERE id = $1`,
        [trip.id, createHash("sha256").update("write-проверка", "utf8").digest()]);
      const mine = await chat.passengerMessages(trip.id, "write-проверка");
      eq(mine?.length, MAX_PER_TRIP, "переписка: пассажир видит всю переписку поездки");
      // Контакт по ссылке видит ту же переписку.
      const seen = await share.resolveShare(lookup, verifier, null, startedAt);
      eq(seen.ok && seen.view.messages.length, MAX_PER_TRIP, "переписка: контакт по ссылке видит всю переписку");
      // Потолок записи: сверх него не пишут — и причина честная.
      const over = await chat.passengerSend(trip.id, "write-проверка", "лишнее");
      eq(over.ok, false, "переписка: сверх потолка не пишут");
      eq(over.ok === false ? over.reason : "", "too_many", "переписка: причина отказа — «слишком много»");
      const { chatRefusal } = await import("../lib/chat-answer.ts");
      eq(over.ok === false ? chatRefusal(over.reason).status : 0, 429, "переписка: потолок — 429");
      eq(over.ok === false ? chatRefusal(over.reason).text : "", "Слишком много сообщений.",
        "переписка: потолок назван словами");
      await pool.query(`UPDATE track.trip SET write_token_hash = NULL WHERE id = $1`, [trip.id]);
    }

    // --- поездка, у которой стёрт ключ: честный отказ вместо пятисотки
    //
    // Холодный слой живёт 6 месяцев, и `pruneFolded` обнуляет `trip_key_wrapped`: ключ
    // этой поездки больше не существует, и переписку её прочитать НЕВОЗМОЖНО — никогда.
    //
    // Раньше ключ разворачивался ДО того, как выяснялось, жива ли переписка, и
    // `unwrapTripKey` бросал: «шифротекст короче nonce+tag». Исключение уходило наружу
    // непойманным — то есть человек, писавший в чат поездки шестимесячной давности,
    // получал 500 вместо «переписка закрыта». А вести переписку в поездке, ключ которой
    // стёрт, нельзя и не нужно: её читать больше нечем.
    //
    // Проверка — на ЖИВОЙ базе и на настоящих вызовах модуля: и запись контакта, и
    // чтение переписки пассажиром, и сохранение номера для связи.
    {
      const chat = await import("../lib/track-chat.ts");
      await pool.query(
        `UPDATE track.trip SET rolled_at = now(), write_token_hash = $2, trip_key_wrapped = '\\x'::bytea
          WHERE id = $1`,
        [trip.id, createHash("sha256").update("write-проверка", "utf8").digest()],
      );
      // Запись контакта: ключ стёрт — писать некуда, и это «закрыто», а не падение.
      let wrote = null;
      try {
        wrote = await chat.contactSend(lookup, verifier, null, "ещё");
      } catch (e) {
        fail(`переписка без ключа: запись контакта упала исключением: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (wrote) {
        eq(wrote.ok, false, "переписка без ключа: запись контакта отвергнута");
        eq(wrote.reason, "closed", "переписка без ключа: причина — «закрыто»");
      }
      // Чтение переписки пассажиром: пусто, а не исключение.
      let msgs = null;
      try {
        msgs = await chat.passengerMessages(trip.id, "write-проверка");
      } catch (e) {
        fail(`переписка без ключа: чтение переписки упало исключением: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (msgs) eq(msgs.length, 0, "переписка без ключа: читается пусто, а не ломается");
      // Номер для связи: сохранять нечем — и сохранять некуда.
      let phone = null;
      try {
        phone = await chat.setContactPhone(trip.id, "write-проверка", "+79120000000");
      } catch (e) {
        fail(`переписка без ключа: сохранение номера упало исключением: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (phone !== null) eq(phone, false, "переписка без ключа: номер для связи не сохраняется");
      // Ключ на месте — поездка живая, и поведение прежнее.
      await pool.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`,
        [trip.id, crypto.wrapTripKey(tripKey, trip.id, epoch)]);
      await pool.query(`UPDATE track.trip SET rolled_at = NULL WHERE id = $1`, [trip.id]);
      const alive = await chat.passengerMessages(trip.id, "write-проверка");
      eq(Array.isArray(alive), true, "переписка без ключа: живая поездка читается как прежде");
      // Возврат в исходное состояние: токен записи снят, как его и снимает предыдущая секция.
      await pool.query(`UPDATE track.trip SET write_token_hash = NULL WHERE id = $1`, [trip.id]);
    }

    // отзыв
    await pool.query(`UPDATE track.share SET revoked_at = now() WHERE lookup_id = $1`, [lookup]);
    const rv = await share.resolveShare(lookup, verifier, null);
    eq(!rv.ok && rv.reason, "revoked", "отозванная ссылка → revoked");

    // --- статус поездки: одно правило на страницу ссылки и на список «поездки знакомых»
    //
    // Раньше это выражение было написано дважды, и разъезд был бы тихим: список знакомых
    // показал бы «поездка идёт», а страница ссылки — «тревога», и человек решал бы, кому
    // верить. Теперь правило одно (`tripStatus`), и порядок веток зафиксирован здесь.
    eq(share.tripStatus({ disclosed_at: new Date(), state: 0, alarm_at: null, finish_reason: null }),
      "disclosed", "статус поездки: раскрытие важнее прочего");
    eq(share.tripStatus({ disclosed_at: null, state: 0, alarm_at: new Date(), finish_reason: null }),
      "silent", "статус поездки: тревога — идёт, но данных нет");
    eq(share.tripStatus({ disclosed_at: null, state: 0, alarm_at: null, finish_reason: null }),
      "recording", "статус поездки: идёт");
    eq(share.tripStatus({ disclosed_at: null, state: 1, alarm_at: null, finish_reason: "abandoned" }),
      "abandoned", "статус поездки: заброшена сервером");
    eq(share.tripStatus({ disclosed_at: null, state: 1, alarm_at: null, finish_reason: "user" }),
      "finished", "статус поездки: завершена человеком");

    // --- один хэш на токен записи и на verifier ссылки
    //
    // Раньше хэш считался в двух модулях двумя копиями. Теперь примитив один, и гейт
    // сверяет его с эталоном: сама проверка пишет в базу `createHash("sha256")` — если
    // примитив разойдётся с эталоном, ключ перестанет подходить.
    eq(crypto.secretHash("проверка-секрета").toString("hex"),
      createHash("sha256").update("проверка-секрета", "utf8").digest("hex"),
      "хэш секрета: один и тот же SHA-256 у токена записи и verifier'а");

    // --- спринт 8: заявки и вызовы (без Payload: только SQL-часть)
    {
      const { MARKET_DDL_UP, MARKET_DDL_DOWN } = await import("../lib/market-ddl.ts");
      const market = await import("../lib/market.ts");
      await pool.query(MARKET_DDL_DOWN);
      await pool.query(MARKET_DDL_UP);
      // ⚠️ Итог подачи заявки — ДВА поля, и оба проверяются: «переоткрыл ли этот вызов
      // заявку» и «каков её статус СЕЙЧАС». Второе — то, что рисует клиент, и раньше его
      // не было вовсе: сервер отвечал «created»/«exists», а клиент рисовал «заявка
      // отправлена — мы позвоним подтвердить» по ЛЮБОМУ ответу. То есть человек, чью
      // заявку отклонили, ждал звонка, которого не будет. Замерено на живой базе.
      eq((await market.createClaim(1, 7)).state, "created", "заявка создана");
      eq((await market.createClaim(1, 7)).state, "exists", "повторная заявка — та же");
      eq((await market.createClaim(1, 7)).status, 0, "статус заявки, которую ждёт персонал");
      eq((await market.myClaims(7)).get(1), 0, "у посетителя заявка ждёт");
      eq(await market.rejectClaim(1), true, "персонал отклонил");
      eq((await market.myClaims(7)).get(1), 2, "статус — отклонена");
      const rid = await market.createRequest({ entryId: 1, customerUserId: null, address: "ул. Прибрежная, 5", lat: 56.51, lng: 50.68, phone: "+79120000000", note: "" });
      eq(typeof rid, "number", "вызов создан");
      const old = daysBefore(new Date(), 40);
      await pool.query(`UPDATE market.request SET at = $2 WHERE id = $1`, [rid, old]);
      eq(await market.pruneRequests(pool), 1, "вызов старше 30 суток удалён");
      eq(await market.marketReady(pool), true, "схема market на месте");

      // --- approveClaim: порядок операций и защита чужого владельца
      //
      // Проверяется ровно то, о чём спор: раньше заявка помечалась подтверждённой ПЕРВОЙ,
      // а владелец записывался вторым, и падение записи теряло заявку навсегда. Здесь
      // порядок виден прямо: `payload.update` обязан произойти ДО `status = 1`, иначе
      // утверждение «запись идёт до пометки» было бы написано, а не сделано.
      const order = [];
      const fakePayload = (ownerPresent) => ({
        find: async () => ({ docs: [{ id: 1, owner: ownerPresent }] }),
        update: async () => { order.push("owner"); },
      });
      const claimIdOf = async (entry, user) =>
        (await pool.query(`SELECT id FROM market.claim WHERE entry_id = $1 AND user_id = $2`, [entry, user]))
          .rows[0]?.id;
      {
        eq((await market.createClaim(1, 9)).state, "created", "заявка второго посетителя создана");
        // id заявки — ИЗ БАЗЫ, а не по счёту: `GENERATED ALWAYS AS IDENTITY` продолжается
        // через всю проверку, и выдуманный номер проверял бы несуществующую строку.
        const c9 = await claimIdOf(1, 9);
        eq(typeof c9, "number", "id заявки прочитан");

        // Сначала роняем ЗАПИСЬ владельца: заявка обязана остаться ждать, а не
        // подтвердиться вхолостую.
        const failing = {
          find: async () => ({ docs: [{ id: 1, owner: null }] }),
          update: async () => { throw new Error("падение записи"); },
        };
        let threw = false;
        try { await market.approveClaim(failing, c9); } catch { threw = true; }
        eq(threw, true, "падение записи владельца не глотается");
        eq((await market.myClaims(9)).get(1), 0, "заявка осталась в очереди — её можно подтвердить повторно");

        order.length = 0;
        eq(await market.approveClaim(fakePayload(null), c9), "ok", "подтверждение прошло");
        eq(order.length, 1, "владелец записан");
        eq((await market.myClaims(9)).get(1), 1, "заявка подтверждена");

        // Карточка уже занята: подтверждение обязано отказать и НЕ трогать заявку.
        await market.createClaim(2, 11);
        const c11 = await claimIdOf(2, 11);
        order.length = 0;
        eq(await market.approveClaim(fakePayload(7), c11), "taken", "у карточки уже есть владелец — отказ");
        eq(order.length, 0, "чужой владелец не перетирается");
        eq(await market.approveClaim(fakePayload(null), 999_999), "no_claim", "несуществующей заявки нет");
      }

      // ⚠️ Гонка за владельца карточки.
      //
      // Два персонала подтверждают две заявки на одну карточку. Прежде проверка «у
      // карточки уже есть владелец» и запись владельца были разными шагами, и оба
      // подтверждения видели одно и то же пустое место — второй перетирал первого, а
      // вместе с владельцем уезжал кабинет (работники и право их заводить). Текст в
      // `lib/market.ts` обещает ровно обратное: «конфликт решается отказом, а не тихим
      // переносом кабинета».
      //
      // Теперь проверка и запись идут под advisory-замком карточки, а владелец
      // перечитывается под ним. Окно widens барьером: оба подтверждения обязаны дойти до
      // чтения прежде, чем кто-то продолжит, — иначе гонка не проявилась бы даже на
      // сломанном коде.
      {
        const card = { owner: null };
        const wait = makeBarrier(2);
        const slowPayload = () => ({
          find: async () => {
            await wait();
            return { docs: [{ id: 5, owner: card.owner }] };
          },
          update: async ({ data }) => { card.owner = data.owner; },
        });
        await market.createClaim(5, 21);
        await market.createClaim(5, 22);
        const c21 = await claimIdOf(5, 21);
        const c22 = await claimIdOf(5, 22);
        const res = await Promise.all([
          market.approveClaim(slowPayload(), c21),
          market.approveClaim(slowPayload(), c22),
        ]);
        eq(res.filter((r) => r === "ok").length, 1, "гонка: ровно одно подтверждение прошло");
        eq(res.filter((r) => r === "taken").length, 1,
          "гонка: второе отказало — кабинет не переносится молча");
        eq(card.owner === 21 || card.owner === 22, true,
          "владелец — из той заявки, которую подтвердили");

        // Убираем за собой: дальше идут счётчики по заявкам вообще, а не по нашей карточке.
        await pool.query(`DELETE FROM market.claim WHERE entry_id = 5`);
      }

      // ⚠️ Решение по заявке принимается ОДИН раз.
      //
      // Advisory-замок карточки держит ДВЕ приёмки одной карточки, а решение по самой заявке
      // он не держит: `rejectClaim` (персонал) и `expireStaleClaims` (регламент) правят строку
      // заявки напрямую. Заявка читалась ДО транзакции, а пометка в конце шла без условия
      // `status = 0` — то есть решение заявки переписывалось ВХОДЯЩИМ.
      //
      // Чем это оборачивалось: персонал отклонил заявку, а параллельное подтверждение всё
      // равно выдавало кабинет — владелец записывался, а статус заявки снова становился
      // «подтверждена». Отказ персонала затирался, и человек узнавал о нём только из того,
      // что карточка оказалась не его.
      //
      // Теперь строка заявки блокируется (`FOR UPDATE`) в той же транзакции, что и запись
      // владельца, и пометка идёт с тем же условием `status = 0`. Проверка НЕ гонка двух
      // запросов: она проверяет, что решение, пришедшее СО СТОРОНЫ, вообще не может пройти,
      // пока идёт подтверждение, — то есть что строка заблокирована.
      {
        await market.createClaim(6, 31);
        const c31 = await claimIdOf(6, 31);
        let reached = false;
        let release;
        const hold = new Promise((r) => { release = r; });
        const stuck = {
          find: async () => ({ docs: [{ id: 6, owner: null }] }),
          // Запись владельца — последний шаг перед пометкой: блокировка строки заявки к этому
          // моменту уже взята, и именно это проверяется.
          update: async () => { reached = true; await hold; },
        };
        const approving = market.approveClaim(stuck, c31);
        // Ждём не «немного времени», а самого момента: подтверждение дошло до чтения карточки
        // и держит блокировку строки заявки.
        for (let i = 0; i < 200 && !reached; i += 1) await new Promise((r) => setTimeout(r, 20));
        eq(reached, true, "подтверждение дошло до чтения карточки");

        const other = await pool.connect();
        let blocked = false;
        try {
          await other.query(`SET lock_timeout = '400ms'`);
          await other.query(
            `UPDATE market.claim SET status = 2 WHERE id = $1 AND status = 0`, [c31]);
        } catch (e) {
          // Код ошибки — надёжнее текста: сообщение PostgreSQL переводится под локаль сервера
          // (на этой машине оно русское), а код от таймаута блокировки всегда 55P03.
          blocked = e?.code === "55P03" || /lock timeout|тайм-аута блокировки/i.test(String(e?.message ?? e));
        } finally {
          await other.query(`RESET lock_timeout`).catch(() => {});
          other.release();
        }
        eq(blocked, true,
          "заявку нельзя отклонить, пока идёт подтверждение: решение принимается один раз");

        release();
        // Ответ подтверждения ловим мягко: на сломанном коде модуль честно кричит, что
        // решение не записалось, — и это тоже результат проверки, а не падение гейта.
        let res = null;
        let crashed = null;
        try { res = await approving; } catch (e) { crashed = String(e?.message ?? e); }
        eq(crashed, null, "подтверждение прошло без исключения");
        eq(res, "ok", "подтверждение прошло");
        const { rows: [fin] } = await pool.query(
          `SELECT status FROM market.claim WHERE id = $1`, [c31]);
        eq(fin.status, 1, "заявка подтверждена — отказ, пришедший следом, отпал");
        await pool.query(`DELETE FROM market.claim WHERE entry_id = 6`);
      }

      // ⚠️ Гейт держит ТОТ ЖЕ замок, что и модуль (см. блок кармы: зачем это нужно).
      {
        await market.createClaim(9, 91);
        const c91 = await claimIdOf(9, 91);
        const holder = await pool.connect();
        let finished = false;
        try {
          await holder.query("BEGIN");
          await takeAdvisoryLock(holder, market.claimLockKey(9));
          const payload = {
            find: async () => ({ docs: [{ id: 9, owner: null }] }),
            update: async () => {},
          };
          const pending = market.approveClaim(payload, c91).then(() => { finished = true; });
          await new Promise((r) => setTimeout(r, 300));
          eq(finished, false, "подтверждение заявки ждёт замок карточки — гейт держит тот же ключ");
          await holder.query("COMMIT");
          await pending;
        } finally {
          await holder.query("ROLLBACK").catch(() => {});
          holder.release();
        }
        await pool.query(`DELETE FROM market.claim WHERE entry_id = 9`);
      }

      // ⚠️ Заявка на УДАЛЁННУЮ запись справочника. Внешнего ключа на `public.entries` у
      // `market.claim` нет намеренно (сироты подметает регламент), а персонал видит такую
      // заявку в очереди как «#<id>». Раньше `payload.find` отдавал пустой список, проверка
      // владельца проходила, и `payload.update` бросал `NotFound` необработанно: персонал
      // получал 500 и думал, что сайт сломан.
      {
        eq((await market.createClaim(4, 13)).state, "created", "заявка на карточку, которой скоро не будет");
        const c13 = await claimIdOf(4, 13);
        const vanished = {
          find: async () => ({ docs: [] }),                   // записи больше нет
          update: async () => { throw new Error("NotFound"); }, // update бросает — как и Payload
        };
        eq(await market.approveClaim(vanished, c13), "gone", "запись удалена — отказ словами, а не падение");
        eq((await market.myClaims(13)).get(4), 3, "заявка погашена автоматом (3), а не отказом персонала (2)");
      }

      // --- отметки о вызовах: «видел» и «выполнен» (спринт 8)
      //
      // ⚠️ Закрывает дыру, о которой писало письмо Мозгу от 2026-09-30: «сквозная проверка
      // `check:track` не вызывает ни `updateOwnCard`, ни `markRequest`, ни `approveClaim` —
      // то есть ключевые утверждения о правах в срезе «рынок» не имели автоматических
      // доказательств». `approveClaim` проверяется выше; здесь — отметки владельца.
      //
      // Что именно ловится. Отметка «видел» собирала `UPDATE market.request SET seen_at = …,
      // seen_at = …` — одна и та же колонка дважды. PostgreSQL на такое отвечает отказом
      // «multiple assignments to same column», то есть кнопка «видел» в кабинете владельца
      // роняла запрос, а клиент молчал: `if (r.ok)` отбрасывал не-OK, и вызов навсегда
      // оставался «новым». Проверка зовёт настоящий `markRequest` — то есть та же строка,
      // которую зовёт роут, а не «правильный» SQL рядом.
      {
        const ownerPayload = { find: async () => ({ docs: [{ id: 1, owner: 7 }] }) };
        const markId = await market.createRequest({
          entryId: 1, customerUserId: null, address: "ул. Прибрежная, 7",
          lat: null, lng: null, phone: "+79120000000", note: "",
        });
        const readMark = async () =>
          (await pool.query(`SELECT seen_at, done_at FROM market.request WHERE id = $1`, [markId]))
            .rows[0];

        eq(await market.markRequest(ownerPayload, 7, markId, "seen"), true, "вызов помечен просмотренным");
        eq((await readMark()).seen_at !== null, true, "отметка «видел» стоит в базе");
        // Повторная отметка не должна двигать время: «видел» — это факт, а не счётчик.
        const firstSeen = (await readMark()).seen_at;
        await market.markRequest(ownerPayload, 7, markId, "seen");
        eq(String((await readMark()).seen_at), String(firstSeen), "повторная отметка «видел» не двигает время");

        eq(await market.markRequest(ownerPayload, 7, markId, "done"), true, "вызов помечен выполненным");
        const afterDone = await readMark();
        eq(afterDone.done_at !== null, true, "отметка «выполнен» стоит в базе");
        eq(afterDone.seen_at !== null, true, "«выполнен» означает и «видел»");

        // Чужой вызов — не отмечается: право на карточку сверяется с владельцем.
        const otherId = await market.createRequest({
          entryId: 2, customerUserId: null, address: "ул. Ленина, 1",
          lat: null, lng: null, phone: "+79120000001", note: "",
        });
        eq(await market.markRequest(ownerPayload, 7, otherId, "seen"), false, "вызов чужой карточки не отмечается");
        eq((await pool.query(`SELECT seen_at FROM market.request WHERE id = $1`, [otherId])).rows[0].seen_at,
          null, "чужой вызов остался неотмеченным");

        // Идентификатор, который база не примет, — не «вызов не найден», а отказ без запроса.
        eq(await market.markRequest(ownerPayload, 7, 2_147_483_648, "seen"), false,
          "идентификатор вне int4 — отказ, а не падение базы");
      }

      // ⚠️ Чтение из Payload — ЦЕЛИКОМ: потолок чтения не решает, какие данные увидит человек.
      //
      // Что было. У `payload.find` есть `limit`, и он молча отдаёт ПЕРВЫЕ N записей. Три
      // места ставили этот потолок рядом с потолком СВОЕЙ выборки — и числа совпадали лишь
      // случайно:
      //
      //   • `pendingClaims` — выборка заявок шла БЕЗ предела, а чтение записей и
      //     пользователей шло с `limit: 200`. Живая запись за пределом показывалась
      //     персоналу как «#<id> (запись удалена)» и БЕЗ телефона: запись объявлялась
      //     удалённой, и позвонить по ней было нельзя.
      //   • `pendingEntryEdits` — `limit: 200` рядом с пределом выборки 200.
      //   • `namesOf` (`lib/comments.ts`) — `limit: 300` рядом с тем же пределом 200.
      //
      // И отдельно — «мои карточки» владельца (`ownedEntries`): `limit: 50`. Владелец с
      // пятьюдесятью одной карточкой терял её во всех списках (вызовы, комментарии,
      // рейтинг) и получал отказ на права к ней, хотя правку самой карточки мог.
      //
      // Теперь правило одно и у владельца (`lib/payload-read.ts`): читать надо ЦЕЛИКОМ.
      // Проверка зовёт настоящие функции модуля с заглушкой Payload, которая читает
      // «как настоящий адаптер» — с потолком `limit` и постранично, — и потому ловит
      // именно тот дефект: раньше ответ обрывался на потолке.
      {
        const entryDocs = [];
        for (let i = 1; i <= 205; i += 1) {
          entryDocs.push({
            id: 9000 + i,
            name: `Карточка ${9000 + i}`,
            owner: 7,
            phones: [{ number: `+7912000${String(i).padStart(4, "0")}` }],
          });
        }
        const userDocs = [];
        for (let i = 1; i <= 205; i += 1) {
          userDocs.push({ id: 8000 + i, name: `Заявитель ${8000 + i}` });
        }
        // Заглушка уважает `limit` и `page` — как настоящий адаптер: предел страницы
        // режет ответ, и правило «прочитать целиком» обязано его обойти.
        const stub = {
          async find({ collection, where, limit, page, sort }) {
            let rows = (collection === "entries" ? entryDocs : userDocs).filter((d) => {
              if (!where) return true;
              return Object.entries(where).every(([field, cond]) => {
                if (field === "id" && cond && Array.isArray(cond.in)) return cond.in.includes(d.id);
                if (field === "owner" && cond && "equals" in cond) return d.owner === cond.equals;
                return true;
              });
            });
            if (sort === "name") {
              rows = [...rows].sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"));
            }
            const size = limit ?? 10;
            const start = ((page ?? 1) - 1) * size;
            const slice = rows.slice(start, start + size);
            return {
              docs: slice,
              totalDocs: rows.length,
              totalPages: Math.max(1, Math.ceil(rows.length / size)),
              page: page ?? 1,
            };
          },
        };

        await pool.query(
          `INSERT INTO market.claim (entry_id, user_id, status)
           SELECT 9000 + g, 8000 + g, 0 FROM generate_series(1, 205) g`,
        );
        const claims = await market.pendingClaims(stub);
        const mine = claims.filter((c) => c.entryId >= 9001);
        eq(mine.length, 205, "очередь персонала: прочитаны все заявки, а не первые 200");
        const last = mine.find((c) => c.entryId === 9205);
        eq(last?.entryName, "Карточка 9205",
          "заявка за пределом прежнего потолка: имя ЖИВОЙ карточки, а не «запись удалена»");
        eq(last?.entryPhones.length, 1,
          "и телефон у неё есть — персоналу есть что назвать при звонке");
        eq(last?.userLabel, "Заявитель 8205",
          "и заявитель назван: молчаливое «#<id>» вместо имени — та же ложь");
        await pool.query(`DELETE FROM market.claim WHERE entry_id >= 9001`);

        // «Мои карточки» владельца: потолка нет, иначе часть СВОИХ карточек пропадает.
        const many = [];
        for (let i = 1; i <= 60; i += 1) many.push({ id: 700 + i, name: `Моя ${700 + i}`, owner: 7 });
        const ownerStub = {
          async find({ where, limit, page, sort }) {
            let rows = many.filter((d) => {
              if (!where) return true;
              return Object.entries(where).every(([field, cond]) => {
                if (field === "owner" && cond && "equals" in cond) return d.owner === cond.equals;
                return true;
              });
            });
            if (sort === "name") {
              rows = [...rows].sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"));
            }
            const size = limit ?? 10;
            const start = ((page ?? 1) - 1) * size;
            const slice = rows.slice(start, start + size);
            return {
              docs: slice,
              totalDocs: rows.length,
              totalPages: Math.max(1, Math.ceil(rows.length / size)),
              page: page ?? 1,
            };
          },
        };
        const owned = await market.ownedEntries(ownerStub, 7);
        eq(owned.length, 60, "владелец видит все свои карточки, а не первые 50");
        eq(owned.some((e) => e.id === 760), true,
          "и последняя карточка не пропала из его кабинета");
        ok("чтение из Payload целиком проверено");
      }

      // ⚠️ ПОТОЛОК ЧТЕНИЯ ИЗ СЫРОГО SQL НЕ РЕШАЕТ, ЧТО УВИДИТ ЧЕЛОВЕК: владелец видит ВСЕ
      // вызовы по своим карточкам (промт КАРМАНА #1386).
      //
      // Что было. `requestsForOwner` читал с `LIMIT 100`, а счётчик непросмотренных вызовов
      // в шапке считал ВСЕ (`count(*)` без предела). То есть бейдж обещал «5 новых», а список
      // мог не содержать ни одного из них — и отметить их «видел» было нечем: отмечать можно
      // только то, что видно. Плюс обещание на экране — «Вызовы хранятся 30 дней», — а
      // вызовы за пределом сотни не показывались вовсе.
      //
      // Проверка — ПОВЕДЕНИЕМ на живой базе: вызовов больше прежнего потолка, и владелец
      // получает все. Читается постранично (шаг владельца — 100), то есть проверка заодно
      // доказывает, что постраничное чтение не теряет строки на границе страниц.
      //
      // ⚠️ Время у строк разное, но ПАРАМИ: две строки делят одну отметку `at` — как два
      // вызова в одну секунду. Порядок прежний — по времени, а при равном времени решает `id`;
      // на границе страниц именно этот случай и ломает чтение, если курсор не учитывает `id`.
      // Время идёт ВМЕСТЕ с порядком вставки: чем больше номер строки, тем она свежее.
      {
        const MANY = SQL_STEP + 50;
        await pool.query(
          `INSERT INTO market.request (entry_id, address, lat, lng, phone, note, at)
           SELECT 666, 'ул. Ленина, ' || g, 56.2, 49.9, '+79120000000',
                  'вызов номер ' || g, now() - ((($2 - g) / 2) || ' seconds')::interval
             FROM generate_series(1, $1) g`,
          [MANY, MANY],
        );
        const requestStub = {
          async find({ where, limit, page, sort }) {
            let rows = [{ id: 666, name: "Моя карточка", owner: 7 }].filter((d) => {
              if (!where) return true;
              return Object.entries(where).every(([field, cond]) => {
                if (field === "owner" && cond && "equals" in cond) return d.owner === cond.equals;
                return true;
              });
            });
            if (sort === "name") {
              rows = [...rows].sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"));
            }
            const size = limit ?? 10;
            const start = ((page ?? 1) - 1) * size;
            const slice = rows.slice(start, start + size);
            return {
              docs: slice,
              totalDocs: rows.length,
              totalPages: Math.max(1, Math.ceil(rows.length / size)),
              page: page ?? 1,
            };
          },
        };
        const reqs = await market.requestsForOwner(requestStub, 7);
        eq(reqs.length, MANY, "владелец видит ВСЕ вызовы по своим карточкам, а не первые 100");
        eq(reqs[0]?.at >= reqs[reqs.length - 1]?.at, true,
          "и порядок прежний: новые сверху");
        // Страница не потеряла и не задвоила строки на границе: все вызовы разные.
        eq(new Set(reqs.map((r) => r.id)).size, MANY,
          "и ни один вызов не потерян и не задвоен на границе страниц");
        await pool.query(`DELETE FROM market.request WHERE entry_id = 666`);
      }

      // --- спринт 9: звёзды — один голос на устройство в день, формула владельца
      const { RATINGS_DDL_UP } = await import("../lib/market-ddl.ts");
      await pool.query(RATINGS_DDL_UP);
      process.env.PAYLOAD_SECRET ??= "check-secret";
      const ratings = await import("../lib/ratings.ts");
      const w1 = await ratings.addWorker(1, "  водитель   Василий ");
      eq(w1?.name, "водитель Василий", "работник заведён, пробелы схлопнуты");
      eq(await ratings.addWorker(1, "В"), null, "имя из одной буквы — отказ");
      // ⚠️ Длина имени работника — общим правилом (`MAX_WORKER_NAME`, `lib/form-limits.ts`):
      // то же число стоит в форме кабинета, и правило обязано быть одно. Проверяем поведение:
      // сервер обрезает имя по потолку, а не отказывает и не молчит.
      const { MAX_WORKER_NAME } = await import("../lib/form-limits.ts");
      const longNamed = await ratings.addWorker(1, "я".repeat(MAX_WORKER_NAME + 25));
      eq(longNamed?.name.length, MAX_WORKER_NAME, "имя работника обрезано по потолку");
      if (longNamed) await ratings.removeWorker(1, longNamed.id);
      const d = new Date("2026-09-07T12:00:00Z");
      eq(await ratings.rate(1, 0, "dev-A-0123456789abcdef", 5, d), "ok", "голос фирме");
      eq(await ratings.rate(1, 0, "dev-A-0123456789abcdef", 3, d), "ok", "передумал — тот же голос");
      eq(await ratings.rate(1, w1.id, "dev-A-0123456789abcdef", 5, d), "ok", "голос работнику");
      eq(await ratings.rate(1, w1.id, "dev-B-0123456789abcdef", 4, d), "ok", "второе устройство работнику");
      eq(await ratings.rate(1, 999, "dev-B-0123456789abcdef", 4, d), "no_worker", "несуществующий работник");
      eq(await ratings.rate(1, 0, "dev-B-0123456789abcdef", 6, d), "bad_stars", "6 звёзд — отказ");
      const rs = await ratings.ratingStats([1, 2], d, pool);
      eq(rs.get(1)?.count, 3, "голосов всего (фирма 1 + работник 2)");
      eq(rs.get(1)?.avg, 4, "среднее по формуле владельца: (3+5+4)/3");
      eq(rs.get(1)?.workers[0]?.avg, 4.5, "среднее работника");
      eq(rs.get(2), undefined, "у записи 2 рейтинга нет");
      eq(ratings.ratingLine(rs.get(1)), "★ 4,0 (3)", "строка для карточки");
      eq(await ratings.removeWorker(1, w1.id), true, "работник убран");
      // ⚠️ Нецелое имя работника — это «такого нет», а не ошибка базы. `NaN` в параметре
      // типа `integer` даёт `неверный синтаксис для типа integer: "NaN"`, и запрос падал
      // необработанно: `/api/cabinet` отвечал 500 вместо 404 «работник не найден».
      eq(await ratings.removeWorker(1, NaN), false, "нецелый id работника — отказ, а не падение базы");
      eq(await ratings.removeWorker(1, 1.5), false, "дробный id работника — тоже отказ");
      eq(await ratings.removeWorker(NaN, w1.id), false, "нецелая id карточки — тоже отказ");

      // ⚠️ Потолок работников не обходится гонкой. Счёт активных работников и вставка
      // шли ДВУМЯ запросами без блокировки, то есть между ними было окно, в котором
      // потолок ещё не помечен израсходованным. Кнопка «Добавить работника» в кабинете
      // не защищена от двойного клика, поэтому параллельные запросы — не умозрительный
      // сценарий, а достижимый: все видели одно и то же число и все вставляли, то есть
      // карточка получала больше работников, чем потолок обещал.
      //
      // ⚠️ Проверка сделана ДЕТЕРМИНИРОВАННОЙ, а не «запустим четыре параллельно и посмотрим».
      // Окно между счётом и вставкой — доли миллисекунды, и на живой базе оно чаще всего не
      // открывается: такой тест был бы зелёным и без замка, то есть не проверял бы ничего
      // (правило проекта: проверка, которая не может провалиться, хуже отсутствующей — но и
      // проверка, которая не может ПРОВАЛИТЬСЯ, тоже не проверка).
      //
      // Поэтому здесь берётся тот самый замок карточки (`workerLockKey`) и держится на
      // отдельном соединении: пока он взят, добавление обязано ЖДАТЬ. Это и есть
      // утверждение «счёт и вставка идут под одним замком» — и оно проверяется точно.
      {
        // Потолок работников живёт в `lib/form-limits.ts` — тем же местом, что и границы
        // форм, и потому читается оттуда, а не из модуля рейтингов.
        const { MAX_WORKERS } = await import("../lib/form-limits.ts");
        const cap = MAX_WORKERS;
        await pool.query(`DELETE FROM market.worker WHERE entry_id = $1`, [3]);
        for (let i = 0; i < cap - 1; i += 1) await ratings.addWorker(3, `Работник ${i}`);
        const filled = await pool.query(
          `SELECT count(*)::int AS n FROM market.worker WHERE entry_id = $1 AND active`, [3]);
        eq(filled.rows[0].n, cap - 1, "карточка доведена до предпоследнего места потолка");

        // Замок карточки взят на отдельном соединении — как его держал бы другой процесс.
        const holder = await pool.connect();
        let released = false;
        try {
          await holder.query("BEGIN");
          await takeAdvisoryLock(holder, ratings.workerLockKey(3));
          let finished = false;
          const pending = ratings.addWorker(3, "Под замком").then(() => { finished = true; });
          await new Promise((r) => setTimeout(r, 300));
          eq(finished, false, "добавление работника ждёт замок карточки, а не идёт мимо него");
          // Пока карточка занята, лишний работник не добавляется.
          eq((await pool.query(
            `SELECT count(*)::int AS n FROM market.worker WHERE entry_id = $1 AND active`, [3])).rows[0].n,
            cap - 1, "пока карточка занята, работников не добавили");
          await holder.query("ROLLBACK");
          released = true;
          holder.release();
          await pending;
          eq(finished, true, "после освобождения замка работник заведён");
        } finally {
          if (!released) {
            await holder.query("ROLLBACK").catch(() => {});
            holder.release();
          }
        }

        // И поведение на пределе: потолок достигнут — следующий отказ.
        const atCap = await pool.query(
          `SELECT count(*)::int AS n FROM market.worker WHERE entry_id = $1 AND active`, [3]);
        eq(atCap.rows[0].n, cap, "потолок работников не превышен");
        eq(await ratings.addWorker(3, "Сверх потолка"), null, "сверх потолка — отказ");
        await pool.query(`DELETE FROM market.worker WHERE entry_id = $1`, [3]);
      }

      const rs2 = await ratings.ratingStats([1], d, pool);
      eq(rs2.get(1)?.workers.length, 0, "убранный работник со страницы ушёл");
      eq(rs2.get(1)?.count, 3, "его голоса остались в общем рейтинге");
      await pool.query(`UPDATE market.rating SET day = '2025-01-01'`);
      eq(await ratings.pruneRatings(pool, d), 3, "голоса старше года удалены");
      await pool.query(MARKET_DDL_DOWN);
      ok("схема market снесена");
    }

    // --- спринт 5: краудсигналы — одна отметка на номер с устройства в сутки
    {
      const { CROWD_DDL_UP, CROWD_DDL_DOWN } = await import("../lib/crowd-ddl.ts");
      process.env.PAYLOAD_SECRET ??= "check-secret";
      const crowd = await import("../lib/crowd-signals.ts");
      await pool.query(CROWD_DDL_DOWN);
      await pool.query(CROWD_DDL_UP);
      const day = new Date("2026-09-07T10:00:00Z");
      await crowd.recordCall(1, "device-A-0123456789abcdef", day);
      await crowd.recordCall(1, "device-A-0123456789abcdef", day);   // повтор — та же строка
      await crowd.recordAnswer(1, "device-A-0123456789abcdef", "no_answer", true, day);
      await crowd.recordAnswer(1, "device-A-0123456789abcdef", "answered", false, day); // передумал
      await crowd.recordCall(1, "device-B-0123456789abcdef", day);
      await crowd.recordAnswer(1, "device-B-0123456789abcdef", "no_answer", true, day);
      await crowd.recordCall(2, "device-A-0123456789abcdef", day);
      const st = await crowd.entryStats([1, 2, 3], day, pool);
      eq(st.get(1)?.calls, 2, "звонков по номеру 1 (два устройства, повторы схлопнуты)");
      eq(st.get(1)?.noAnswer, 1, "без ответа — последнее слово устройства A «дозвонился»");
      eq(st.get(1)?.priceMismatch, 1, "цена не совпала у одного");
      eq(st.get(2)?.calls, 1, "номер 2 — один звонок");
      eq(st.get(3), undefined, "по номеру 3 сигналов нет");
      // ⚠️ Окно агрегата — из владельца сроков (`lib/retention-limits.ts`), а не написано
      // руками: гейт проверяет, что строка на карточке называет ТО ЖЕ окно, по которому
      // агрегат считается.
      eq(crowd.statsLine(st.get(1)), `за ${daysText(limits.CROWD_WINDOW_DAYS)}: 2 звонка, 1 без ответа, цена не совпала у 1`, "строка для карточки");

      // ⚠️ «Цена не совпала» — это УСТРОЙСТВА, а не строки. Строка уникальна по
      // (entry_id, device_ref, day), поэтому одно устройство, отметившее «цена не совпала»
      // в два разных дня, даёт две строки — а подпись обещает людям двух разных
      // посетителей («цена не совпала у 2»). Правда была «у 1»: один человек с одним
      // телефоном. Считать надо по устройствам, как это уже сделано рядом в `entryReach`.
      const day2 = daysAfter(day, 1);
      await crowd.recordAnswer(1, "device-B-0123456789abcdef", "no_answer", true, day2);
      const st2 = await crowd.entryStats([1], day2, pool);
      eq(st2.get(1)?.calls, 3, "звонков по-прежнему строки: три строки от двух устройств");
      eq(st2.get(1)?.noAnswer, 2, "без ответа — тоже строки: обе от одного устройства B");
      eq(st2.get(1)?.priceMismatch, 1, "цена не совпала: одно устройство в два дня — всё равно одно устройство");
      eq(crowd.statsLine(st2.get(1)), `за ${daysText(limits.CROWD_WINDOW_DAYS)}: 3 звонка, 2 без ответа, цена не совпала у 1`,
        "строка для карточки: «цена не совпала у 1», а не «у 2»");

      const old = daysBefore(day, 100);
      await crowd.recordCall(1, "device-C-0123456789abcdef", old);
      eq(await crowd.pruneCrowdSignals(pool, day), 1, "строка старше 90 суток удалена");
      eq((await crowd.entryStats([1], daysAfter(day, 40), pool)).get(1), undefined,
        "через 40 дней агрегат «за месяц» пуст");
      const refA = crowd.deviceRef("device-A-0123456789abcdef");
      eq(refA.equals(crowd.deviceRef("device-A-0123456789abcdef")), true, "псевдоним устройства стабилен");
      eq(refA.equals(crowd.deviceRef("device-B-0123456789abcdef")), false, "и различает устройства");
      await pool.query(CROWD_DDL_DOWN);
      ok("схема crowd снесена");
    }

    // --- витрина «быстрый набор»: поле без номера не рекомендуется
    //
    // ⚠️ Что было. `lib/hot-numbers.ts` проверял у карточки только «есть ли поле
    // телефона», а поле бывает и не номером: «по договору», «уточняйте» — обычное дело
    // в справочнике услуг. Такая карточка попадала в «быстрый набор», а `bestPhone`
    // возвращал поле без цифр — то есть витрина предлагала «позвонить» в пустоту и
    // спрашивала «дозвонились?» после нажатия на слово без номера.
    //
    // Признак «поле без цифр — не номер» один на продукт (`isRealPhone`,
    // `lib/phone-key.ts`); раньше он был написан в трёх местах и в трёх видах, и
    // витрина его не применяла вовсе.
    {
      const { rankHot } = await import("../lib/hot-numbers.ts");
      const { isRealPhone } = await import("../lib/phone-key.ts");
      const NOW = new Date("2026-12-01T10:00:00Z");
      const facts = new Map();

      eq(isRealPhone("8 912 000-00-00"), true, "поле с цифрами — номер");
      eq(isRealPhone("по договору"), false, "поле без цифр — не номер");
      eq(isRealPhone("уточняйте по адресу"), false, "и «уточняйте по адресу» — не номер");

      // Карточка, у которой нет НИ ОДНОГО настоящего номера, в «быстрый набор» не
      // попадает: рекомендовать её нечем.
      const onlyText = rankHot(
        [{ id: 1, name: "Служба по договору", category: "taxi", phones: [{ number: "по договору" }] }],
        facts,
        NOW,
      );
      eq(onlyText.length, 0, "карточка без настоящего номера в «быстрый набор» не попадает");

      // Карточка с настоящим номером — попадает, и показывается ИМЕННО он: поле без
      // цифр первым в списке витрину не должно было ломать.
      const mixed = rankHot(
        [
          {
            id: 2,
            name: "Такси «Стрела»",
            category: "taxi",
            phones: [{ number: "по договору" }, { number: "8 912 000-00-00" }],
          },
        ],
        facts,
        NOW,
      );
      eq(mixed.length, 1, "карточка с настоящим номером в «быстрый набор» попадает");
      eq(mixed[0]?.phone.number, "8 912 000-00-00", "и показывается настоящий номер, а не поле без цифр");

      // Обычная карточка — как прежде: поведение одиночного случая не изменилось.
      const plain = rankHot(
        [{ id: 3, name: "Такси «Ромашка»", category: "taxi", phones: [{ number: "8 912 111-11-11" }] }],
        facts,
        NOW,
      );
      eq(plain.length, 1, "карточка с обычным номером — как прежде");
      eq(plain[0]?.phone.number, "8 912 111-11-11", "и номер прежний");
      ok("витрина «быстрый набор» проверена");
    }

    // --- множественное число: один экземпляр правила на весь продукт
    //
    // Правило «одна / две-четыре / много» было написано дважды — функцией в
    // `lib/crowd-signals.ts` и таблицей хвостов в `lib/shelves.ts`. Теперь оно одно
    // (`lib/plural.ts`), и гейт проверяет его на числах, где русский счёт ломается чаще
    // всего: 11–14 (всегда «много», хотя оканчиваются на 1–4) и числа вида 21/22/101/111.
    {
      const { plural, pluralIndex } = await import("../lib/plural.ts");
      const forms = ["номер", "номера", "номеров"];
      const word = (n) => forms[pluralIndex(n)];
      eq(word(1), "номер", "одна: 1");
      eq(word(2), "номера", "несколько: 2");
      eq(word(4), "номера", "несколько: 4");
      eq(word(5), "номеров", "много: 5");
      eq(word(11), "номеров", "11 — много, хотя оканчивается на 1");
      eq(word(12), "номеров", "12 — много, хотя оканчивается на 2");
      eq(word(14), "номеров", "14 — много, хотя оканчивается на 4");
      eq(word(21), "номер", "21 — одна");
      eq(word(22), "номера", "22 — несколько");
      eq(word(25), "номеров", "25 — много");
      eq(word(101), "номер", "101 — одна");
      eq(word(111), "номеров", "111 — много, а не одна");
      eq(word(112), "номеров", "112 — много");
      eq(plural(3, "звонок", "звонка", "звонков"), "звонка", "слово по числу: 3 звонка");
      eq(plural(7, "звонок", "звонка", "звонков"), "звонков", "слово по числу: 7 звонков");

      // Подпись полки — второй бывший экземпляр того же правила. Строки сверяются
      // посимвольно: сводить к одному месту должно значить «текст тот же», а не
      // «текст похожий».
      const shelves = await import("../lib/shelves.ts");
      eq(shelves.shelfCount(0), "Собираем — добавьте первый номер", "подпись полки: пусто");
      eq(shelves.shelfCount(1), "1 номер", "подпись полки: 1 номер");
      eq(shelves.shelfCount(2), "2 номера", "подпись полки: 2 номера");
      eq(shelves.shelfCount(5), "5 номеров", "подпись полки: 5 номеров");
      eq(shelves.shelfCount(11), "11 номеров", "подпись полки: 11 номеров");
      eq(shelves.shelfCount(21), "21 номер", "подпись полки: 21 номер");
      eq(shelves.shelfCount(500), "500 номеров", "подпись полки: 500 номеров");
      eq(shelves.shelfCount(501), "500+ номеров", "подпись полки: потолок 500");

      // ⚠️ «Счётчик не прочитан» — это НЕ «полка пуста».
      //
      // Раньше потребитель читал счётчик как `counts.get(key) ?? 0`, то есть «не знаю»
      // превращалось в «ноль»: плашка обещала «Собираем — добавьте первый номер» и вела
      // на форму предложения полку, в которой полсотни номеров. Счётчики полок брались
      // одним `Promise.all`, и падение одного запроса отменяло ВСЕ — то есть отказ базы
      // на полке превращался в ложь посетителю о конкретной полке.
      eq(shelves.shelfCount(undefined), "", "подпись полки: счётчик не прочитан — молчим, а не «собираем»");
      const { SITES } = await import("../lib/sites.ts");
      const someShelf = shelves.shelves()[0];
      eq(shelves.shelfHref(SITES[0], someShelf, 0).includes("#predlozhit"), true,
        "пустая полка ведёт на форму предложения");
      eq(shelves.shelfHref(SITES[0], someShelf, undefined).includes("#predlozhit"), false,
        "полка с НЕИЗВЕСТНЫМ счётчиком не выдаётся за пустую");
    }

    // --- карма справочника: один голос на устройство, повтор отзывает
    //
    // ⚠️ Схему crowd поднимаем СВОИМ вызовом CROWD_DDL_UP, а не надеемся на предыдущий
    // раздел: тот заканчивается `DROP SCHEMA crowd CASCADE`, а KARMA_DDL_UP начинается
    // сразу с `CREATE TABLE crowd.karma` и без схемы упал бы. Тот же порядок, что у
    // рейтингов относительно market.
    {
      const { CROWD_DDL_UP, CROWD_DDL_DOWN, KARMA_DDL_UP } = await import("../lib/crowd-ddl.ts");
      const karma = await import("../lib/karma.ts");
      const { phoneKey } = await import("../lib/phone-key.ts");
      await pool.query(CROWD_DDL_DOWN);
      await pool.query(CROWD_DDL_UP);
      await pool.query(KARMA_DDL_UP);

      const dev = "device-K-0123456789abcdef";
      const other = "device-L-0123456789abcdef";

      eq(phoneKey("+7 912 000-00-00"), "+79120000000", "ключ номера: международный формат");
      eq(phoneKey("89120000000"), "+79120000000", "ключ номера: восьмёрка даёт тот же ключ");
      eq(phoneKey("8 (83347) 2-22-22"), "+78334722222", "ключ номера: городской со скобками");
      eq(phoneKey("2-22-22"), "22222", "ключ номера: короткий местный не достраивается");
      eq(phoneKey("по договору"), "", "ключ номера: не номер — пустой ключ");
      eq(phoneKey(phoneKey("+7 912 000-00-00")), "+79120000000", "нормализация идемпотентна");

      eq(await karma.vote(1, "", dev, 1, pool), "set", "голос за организацию поставлен");
      eq(await karma.vote(1, "", other, 1, pool), "set", "второе устройство добавило свой");
      // eq сравнивает через ===, поэтому счётчики сводятся к строке karmaLine — той же,
      // что видит человек на карточке. Заодно это проверяет и саму подпись.
      eq(karma.karmaLine((await karma.karmaStats([1], pool)).get(1)?.org), "+2 −0", "сумма по организации");

      eq(await karma.vote(1, "", dev, 1, pool), "cleared", "повтор той же кнопки отзывает голос");
      eq(karma.karmaLine((await karma.karmaStats([1], pool)).get(1)?.org), "+1 −0", "после отзыва остался один");

      eq(await karma.vote(1, "", other, -1, pool), "set", "смена знака");
      eq(karma.karmaLine((await karma.karmaStats([1], pool)).get(1)?.org), "+0 −1",
        "смена знака не добавляет второй голос, а двигает тот же");

      // Тот же номер, записанный двумя способами, — один ключ и одна карма.
      await karma.vote(1, "89120000000", dev, 1, pool);
      await karma.vote(1, "+7 912 000-00-00", other, 1, pool);
      eq(karma.karmaLine((await karma.karmaStats([1], pool)).get(1)?.phones.get("+79120000000")), "+2 −0",
        "переформатированный номер не расщепляет карму");

      // Один номер в двух карточках — две независимые кармы.
      await karma.vote(2, "89120000000", dev, -1, pool);
      eq(karma.karmaLine((await karma.karmaStats([1], pool)).get(1)?.phones.get("+79120000000")), "+2 −0",
        "карма номера не течёт между организациями");

      eq(await karma.vote(1, "по договору", dev, 1, pool), "bad_target",
        "поле без цифр не сливается с часовым организации");

      const stale = daysBefore(new Date(), limits.KARMA_RETENTION_DAYS + 1);
      await pool.query(`UPDATE crowd.karma SET at = $1 WHERE entry_id = 2`, [stale]);
      eq(await karma.pruneKarma(pool), 1, "голос старше года удалён регламентом");

      // ⚠️ Гонка за голос: два параллельных нажатия одной кнопки.
      //
      // Прежде чтение голоса и запись были РАЗНЫМИ запросами, и параллельные нажатия
      // теряли голос: два одинаковых нажатия оставляли голос ПОСТАВЛЕННЫМ (а по правилу
      // повтор тем же знаком его отзывает), а два разных знака стирали строку целиком.
      // Теперь чтение и запись — одна транзакция под advisory-замком по тройке
      // (карточка, номер, устройство).
      //
      // Окно widens триггером: без задержки два запроса могли случайно разойтись по
      // времени, и гонка не проявилась бы — а проверка, которая не может провалиться,
      // хуже отсутствующей.
      {
        await pool.query(`
          CREATE OR REPLACE FUNCTION crowd.karma_slow_insert() RETURNS trigger AS $$
          BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$ LANGUAGE plpgsql`);
        await pool.query(`CREATE TRIGGER karma_slow BEFORE INSERT ON crowd.karma
          FOR EACH ROW EXECUTE FUNCTION crowd.karma_slow_insert()`);

        const raceDev = "device-S-0123456789abcdef";
        const both = await Promise.all([
          karma.vote(5, "", raceDev, 1, pool),
          karma.vote(5, "", raceDev, 1, pool),
        ]);
        eq(both.filter((r) => r === "set").length, 1, "гонка: одно нажатие поставило голос");
        eq(both.filter((r) => r === "cleared").length, 1,
          "гонка: второе нажатие отозвало голос — иначе двойное нажатие оставляло бы его");
        eq(karma.karmaLine((await karma.karmaStats([5], pool)).get(5)?.org), null,
          "после двух нажатий голоса нет: он не потерян и не задвоился");

        await pool.query(`DROP TRIGGER karma_slow ON crowd.karma`);
        await pool.query(`DROP FUNCTION crowd.karma_slow_insert()`);
      }

      // ⚠️ Гейт держит ТОТ ЖЕ замок, что и модуль.
      //
      // Линза обещает: правило «потолок не обходится одновременными запросами» проверяется
      // гейтом, и гейт должен держать тот же ключ, что и модуль — иначе проверка не может
      // доказать главное. Для `workerLockKey` и `TRIP_LOCK_CLASS` так и было; для кармы,
      // заявок и правок — нет: гейт доказывал ИТОГ (одна приёмка прошла, вторая отказала),
      // но не держал ключ модуля, а потому не мог отличить «замок защитил» от «просто не
      // повезло». Здесь гейт берёт замок КЛЮЧОМ МОДУЛЯ — и голос обязан встать.
      {
        const { deviceRef } = await import("../lib/crowd-signals.ts");
        const holder = await pool.connect();
        let finished = false;
        try {
          await holder.query("BEGIN");
          await takeAdvisoryLock(holder, karma.karmaLockKey(3, "", deviceRef(dev)));
          const pending = karma.vote(3, "", dev, 1, pool).then(() => { finished = true; });
          await new Promise((r) => setTimeout(r, 300));
          eq(finished, false, "голос ждёт замок карточки — гейт держит тот же ключ, что и модуль");
          await holder.query("COMMIT");
          await pending;
        } finally {
          await holder.query("ROLLBACK").catch(() => {});
          holder.release();
        }
      }

      eq(await karma.karmaReady(pool), true, "готовность схемы кармы видна");
      await pool.query(CROWD_DDL_DOWN);
      eq(await karma.karmaReady(pool), false, "и пропадает вместе со схемой");
      ok("карма проверена");
    }

    // --- подсказки организаций и очередь новых номеров (2026-09-10)
    //
    // Схему market поднимаем СВОИМ вызовом: раздел спринта 8 выше заканчивается её сносом,
    // а ENTRY_EDIT_DDL_UP схему не создаёт. Тот же порядок, что у кармы относительно crowd.
    {
      const { MARKET_DDL_UP, MARKET_DDL_DOWN, ENTRY_EDIT_DDL_UP } = await import("../lib/market-ddl.ts");
      const edits = await import("../lib/entry-edits.ts");
      const org = await import("../lib/org-search.ts");

      // Поиск — чистая функция, базы ему не нужно.
      const corpus = [
        { id: 1, name: "Такси «Стрела»", category: "taxi", phones: ["+7 912 000-00-00"] },
        { id: 2, name: "Магазин «Ромашка»", category: "shop", phones: [] },
        { id: 3, name: "Стрелка", category: "shop", phones: [] },
        { id: 4, name: "Автостоп", category: "taxi", phones: [] },
      ];
      const first = (q, c) => org.searchOrgs(corpus, q, c)[0]?.id ?? null;
      const has = (q, id) => org.searchOrgs(corpus, q).some((h) => h.id === id);
      eq(first("стрел"), 1, "подсказка: префикс, живая карточка выше пустой");
      eq(has("стрелла", 1), true, "подсказка: лишняя буква (триграммы)");
      eq(has("стрлеа", 1), true, "подсказка: перестановка букв (расстояние)");
      eq(has("Cnhtkf", 1), true, "подсказка: набрано в латинской раскладке");
      eq(has("авто стоп", 4), true, "подсказка: слово, разрезанное пробелом");
      eq(has("такси", 1), true, "подсказка: запрос из одного родового слова");
      eq(first("ромашка", "taxi"), 2, "категория — бонус к порядку, а не фильтр");
      eq(org.searchOrgs(corpus, "а").length, 0, "запрос короче двух букв — пусто");
      eq(org.nameKey("  ТАКСИ  «Стрёла» "), "такси стрела", "узкий ключ: регистр, ё, кавычки, пробелы");
      eq(org.nameKey("Такси «Стрела»") === org.nameKey("Стрела"), false,
        "узкий ключ не снимает родовые слова — магазин «Стрела» не сольётся с такси");

      await pool.query(MARKET_DDL_DOWN);
      await pool.query(MARKET_DDL_UP);
      await pool.query(ENTRY_EDIT_DDL_UP);

      eq(await edits.createEntryEdit(1, "+7 912 000-00-00", "по городу", pool), "created", "правка в очередь");
      eq(await edits.createEntryEdit(1, "89120000000", null, pool), "exists",
        "тот же номер в другой записи формата — та же строка очереди");
      eq(await edits.createEntryEdit(1, "по договору", null, pool), "bad_phone", "не номер — отказ");
      // ⚠️ ТЕКСТ С ЦИФРАМИ — ТОЖЕ НЕ НОМЕР.
      //
      // Что здесь. Проверка «номер ли это» отвечала на вопрос «есть ли в строке цифры», а
      // спрашивали — «это номер». И в очередь правок проходило всё, в чём нашлось пять цифр:
      // «цена 150 - 200», «тел 8912000 вожу газель». Приёмка персоналом публиковала такую
      // строку в карточке КАК НОМЕР, а из поля «телефон» строилась ссылка «позвонить» — то
      // есть витрина показывала «цена 150 - 200», а ссылка звала `tel:150200`. Правило
      // владельца от 2026-08-29 («наружу уходит ТОЛЬКО проверенный номер») на это отвечало
      // своим способом — ценой, что номер нельзя опубликовать, потому что номера там нет.
      eq(await edits.createEntryEdit(1, "цена 150 - 200", null, pool), "bad_phone",
        "цена с цифрами — не номер, в очередь не попадает");
      eq(await edits.createEntryEdit(1, "тел 8912000 вожу газель", null, pool), "bad_phone",
        "фраза с цифрами — не номер, в очередь не попадает");
      eq(await edits.createEntryEdit(1, "8+9120000000", null, pool), "bad_phone",
        "плюс в середине — не номер, в очередь не попадает");
      const { rows: [q1] } = await pool.query(`SELECT count(*)::int n, min(id) id FROM market.entry_edit`);
      eq(q1.n, 1, "одинаковые предложения — одна строка очереди");

      eq(await edits.rejectEntryEdit(q1.id, pool), true, "персонал отклонил");
      eq(await edits.rejectEntryEdit(q1.id, pool), false, "повторное отклонение ничего не делает");
      eq(await edits.createEntryEdit(1, "89120000000", null, pool), "created",
        "после решения тот же номер можно предложить снова");

      // ⚠️ А настоящий номер — в очередь попадает, и короткий местный тоже: пять цифр и
      // есть порог для номера, публикуемого в справочнике. Строку убираем сразу, чтобы
      // очередь дальше была та же.
      eq(await edits.createEntryEdit(1, "2-11-11", null, pool), "created",
        "короткий местный номер — в очередь попадает");
      await pool.query(`DELETE FROM market.entry_edit WHERE value = '21111'`);

      // Приёмка без Payload: заглушка с тем же контрактом, что у чтения записи
      // (`readEntryForStaff`, `lib/entry-read.ts`) и у записи.
      //
      // ⚠️ Контракт чтения — `find`, а не `findByID`: у владельца правила «записи нет» и
      // «не прочиталось» различаются САМИ, потому что `find` на отсутствующей записи не
      // возвращает документов, а на ошибке базы бросает. Заглушка повторяет это: пустой
      // список — «записи нет», а исключение — «не прочиталось».
      const calls = [];
      const fake = (entry) => ({
        find: () => Promise.resolve({ docs: entry ? [entry] : [] }),
        update: (a) => { calls.push(a); return Promise.resolve(a); },
      });
      const pending = async () =>
        (await pool.query(`SELECT id FROM market.entry_edit WHERE status = 0 ORDER BY id DESC LIMIT 1`)).rows[0].id;

      let id = await pending();
      eq(await edits.approveEntryEdit(fake(null), id, pool), "gone",
        "запись удалена, пока правка ждала: правка гаснет, а не роняет очередь");
      const { rows: [g] } = await pool.query(`SELECT status FROM market.entry_edit WHERE id = $1`, [id]);
      eq(g.status, 3, "погашена автоматом (3), а не приписана персоналу как отказ (2)");

      // ⚠️ СБОЙ ЧТЕНИЯ — не то же самое, что «записи нет».
      //
      // Чем это обернулось. Чтение карточки было обёрнуто в `.catch(() => null)`, и `.catch`
      // ловил НЕ «записи нет», а ЛЮБУЮ ошибку чтения. Оборвалось соединение с базой — и правка
      // гасилась со статусом 3 («истекла»), номер, предложенный посетителем, ПРОПАДАЛ
      // НАВСЕГДА, а персоналу говорилось «запись удалена — правка погашена». Отказ базы
      // выдавался за «карточку удалили» — ложь и одновременно тихая потеря данных.
      //
      // Теперь ошибка чтения доходит до потребителя: приёмка падает, правка остаётся в очереди,
      // и персонал может нажать ещё раз. Номер при этом не теряется.
      {
        await edits.createEntryEdit(2, "+7 905 000-00-01", null, pool);
        const brokenId = await pending();
        const broken = {
          find: () => Promise.reject(new Error("соединение с базой оборвано")),
          update: (a) => { calls.push(a); return Promise.resolve(a); },
        };
        let readFailed = null;
        try {
          await edits.approveEntryEdit(broken, brokenId, pool);
        } catch (e) {
          readFailed = String(e?.message ?? e);
        }
        eq(readFailed !== null, true, "сбой чтения не выдаётся за «запись удалена» — приёмка падает");
        const { rows: [alive] } = await pool.query(
          `SELECT status FROM market.entry_edit WHERE id = $1`, [brokenId]);
        eq(alive.status, 0, "правка осталась в очереди: её можно принять после восстановления базы");
        eq(calls.length, 0, "и номер в карточку не попал");
        await pool.query(`DELETE FROM market.entry_edit WHERE id = $1`, [brokenId]);
      }

      await edits.createEntryEdit(1, "89120000000", null, pool);
      id = await pending();
      eq(await edits.approveEntryEdit(fake({ id: 1, phones: [{ id: "a", number: "+7 912 000-00-00" }] }), id, pool),
        "already", "номер уже в карточке — второй раз не дописывается");
      eq(calls.length, 0, "и карточка при этом не переписывается");

      await edits.createEntryEdit(1, "8 (83347) 2-11-11", null, pool);
      id = await pending();
      eq(await edits.approveEntryEdit(fake({ id: 1, phones: [{ id: "a", number: "+7 912 000-00-00" }] }), id, pool),
        "added", "новый номер дописан в карточку");
      eq(JSON.stringify(calls[0]?.data?.phones),
        JSON.stringify([{ id: "a", number: "+7 912 000-00-00" }, { number: "8 (83347) 2-11-11" }]),
        "существующим номерам передан их id — адаптер не перевыпускает их без нужды");

      await edits.createEntryEdit(1, "+7 922 111-22-33", null, pool);
      id = await pending();
      const full = Array.from({ length: edits.MAX_PHONES_PER_ENTRY }, (_, i) =>
        ({ id: String(i), number: `+7 900 000-00-${String(i).padStart(2, "0")}` }));
      eq(await edits.approveEntryEdit(fake({ id: 1, phones: full }), id, pool), "full", "карточка полна — отказ");
      const { rows: [f] } = await pool.query(`SELECT status FROM market.entry_edit WHERE id = $1`, [id]);
      eq(f.status, 0, "а правка осталась ждать: её можно принять после чистки карточки");

      // ⚠️ Гонка за потолок номеров.
      //
      // Два персонала принимают две разные правки одной карточки. Прежде потолок
      // проверялся СЧЁТОМ, а номер дописывался следующим шагом, и оба видели одно и то же
      // число номеров — оба дописывали, и карточка переходила потолок. Тот же класс, что
      // закрыт для потолка работников (`lib/ratings.ts`).
      //
      // Теперь счёт и правка идут под advisory-замком карточки, а карточка перечитывается
      // под ним. Окно widens барьером: оба приёмки обязаны дойти до чтения прежде, чем
      // кто-то продолжит, — иначе гонка не проявилась бы даже на сломанном коде.
      {
        const card = {
          id: 6,
          phones: Array.from({ length: edits.MAX_PHONES_PER_ENTRY - 1 }, (_, i) =>
            ({ id: String(i), number: `+7 900 000-00-${String(i).padStart(2, "0")}` })),
        };
        const wait = makeBarrier(2);
        const slowPayload = () => ({
          find: async () => {
            await wait();
            // Снимок, а не живой объект: читатель должен увидеть состояние на момент
            // чтения — иначе гонка не проявилась бы даже на старой реализации.
            return { docs: [{ ...card, phones: card.phones.map((p) => ({ ...p })) }] };
          },
          update: async ({ data }) => { card.phones = data.phones; },
        });
        await edits.createEntryEdit(6, "+7 911 000-00-01", null, pool);
        await edits.createEntryEdit(6, "+7 911 000-00-02", null, pool);
        const { rows: queued } = await pool.query(
          `SELECT id FROM market.entry_edit WHERE entry_id = 6 AND status = 0 ORDER BY id`);
        eq(queued.length, 2, "две правки в очереди");
        const res = await Promise.all([
          edits.approveEntryEdit(slowPayload(), queued[0].id, pool),
          edits.approveEntryEdit(slowPayload(), queued[1].id, pool),
        ]);
        eq(res.filter((r) => r === "added").length, 1, "гонка: ровно одна правка принята");
        eq(res.filter((r) => r === "full").length, 1, "гонка: вторая отказала — потолок не пробит");
        eq(card.phones.length, edits.MAX_PHONES_PER_ENTRY, "потолок номеров не превышен");

        // Убираем за собой: дальше идут счётчики по всей очереди, а не по нашей карточке.
        await pool.query(`DELETE FROM market.entry_edit WHERE entry_id = 6`);
      }

      // ⚠️ Решение по правке принимается ОДИН раз.
      //
      // Advisory-замок карточки держит ДВЕ приёмки одной карточки, а решение по самой правке
      // он не держит: `rejectEntryEdit` (персонал) и `expireStaleEntryEdits` (регламент)
      // правят строку очереди напрямую. Правка читалась ДО транзакции, а `decide()` в конце
      // смотрел на `status = 0` уже ПОСЛЕ записи — и его результат никто не проверял.
      //
      // Чем это оборачивалось: персонал отклонил правку (или регламент погасил её как
      // просроченную), а параллельная приёмка всё равно дописывала номер в ОПУБЛИКОВАННУЮ
      // карточку — и правка при этом оставалась отклонённой, то есть карточка и очередь
      // говорили разное. Публиковался номер, которого персонал не принимал.
      //
      // Теперь строка правки блокируется (`FOR UPDATE`) до того, как что-то записано, и
      // отклонение, пришедшее со стороны, упирается в блокировку и после нашего COMMIT
      // отпадает. Проверка — не гонка двух запросов, а проверка блокировки: решение, пришедшее
      // СО СТОРОНЫ, вообще не может пройти, пока идёт приёмка.
      {
        await edits.createEntryEdit(7, "+7 933 000-00-01", null, pool);
        const { rows: [q7] } = await pool.query(
          `SELECT id FROM market.entry_edit WHERE entry_id = 7 AND status = 0`);
        let reached = false;
        let release;
        const hold = new Promise((r) => { release = r; });
        const stuck = {
          find: async () => ({ docs: [{ id: 7, phones: [] }] }),
          // Запись номера — последний шаг перед пометкой: блокировка строки правки к этому
          // моменту уже взята, и именно это проверяется.
          update: async () => { reached = true; await hold; },
        };
        const approving = edits.approveEntryEdit(stuck, q7.id, pool);
        for (let i = 0; i < 200 && !reached; i += 1) await new Promise((r) => setTimeout(r, 20));
        eq(reached, true, "приёмка дошла до чтения карточки");

        const other = await pool.connect();
        let blocked = false;
        try {
          await other.query(`SET lock_timeout = '400ms'`);
          await other.query(
            `UPDATE market.entry_edit SET status = 2 WHERE id = $1 AND status = 0`, [q7.id]);
        } catch (e) {
          // Код ошибки — надёжнее текста: сообщение PostgreSQL переводится под локаль сервера
          // (на этой машине оно русское), а код от таймаута блокировки всегда 55P03.
          blocked = e?.code === "55P03" || /lock timeout|тайм-аута блокировки/i.test(String(e?.message ?? e));
        } finally {
          await other.query(`RESET lock_timeout`).catch(() => {});
          other.release();
        }
        eq(blocked, true,
          "правку нельзя отклонить, пока идёт приёмка: решение принимается один раз");

        release();
        // Ответ приёмки ловим мягко: на сломанном коде модуль честно кричит, что решение
        // не записалось, — и это тоже результат проверки, а не падение гейта.
        let res = null;
        let crashed = null;
        try { res = await approving; } catch (e) { crashed = String(e?.message ?? e); }
        eq(crashed, null, "приёмка прошла без исключения");
        eq(res, "added", "приёмка прошла");
        const { rows: [fin] } = await pool.query(
          `SELECT status FROM market.entry_edit WHERE id = $1`, [q7.id]);
        eq(fin.status, 1, "правка принята — отказ, пришедший следом, отпал");
        await pool.query(`DELETE FROM market.entry_edit WHERE entry_id = 7`);
      }

      // ⚠️ Гейт держит ТОТ ЖЕ замок, что и модуль (см. блок кармы: зачем это нужно).
      {
        await edits.createEntryEdit(8, "+7 944 000-00-01", null, pool);
        const { rows: [q8] } = await pool.query(
          `SELECT id FROM market.entry_edit WHERE entry_id = 8 AND status = 0`);
        const holder = await pool.connect();
        let finished = false;
        try {
          await holder.query("BEGIN");
          await takeAdvisoryLock(holder, edits.entryEditLockKey(8));
          const payload = {
            find: async () => ({ docs: [{ id: 8, phones: [] }] }),
            update: async () => {},
          };
          const pending = edits.approveEntryEdit(payload, q8.id, pool).then(() => { finished = true; });
          await new Promise((r) => setTimeout(r, 300));
          eq(finished, false, "приёмка правки ждёт замок карточки — гейт держит тот же ключ");
          await holder.query("COMMIT");
          await pending;
        } finally {
          await holder.query("ROLLBACK").catch(() => {});
          holder.release();
        }
        await pool.query(`DELETE FROM market.entry_edit WHERE entry_id = 8`);
      }

      const old = daysBefore(new Date(), edits.EDIT_GRACE_DAYS + 1);
      await pool.query(`UPDATE market.entry_edit SET at = $1 WHERE status = 0`, [old]);
      eq(await edits.expireStaleEntryEdits(pool), 1, "не дошли руки за срок — погашена");
      eq(await edits.expireStaleEntryEdits(pool), 0, "повторное гашение идемпотентно");

      const ancient = daysBefore(new Date(), edits.EDIT_RETENTION_DAYS + 1);
      await pool.query(`UPDATE market.entry_edit SET decided_at = $1 WHERE status <> 0`, [ancient]);
      const { rows: [all] } = await pool.query(`SELECT count(*)::int n FROM market.entry_edit`);
      eq(await edits.pruneEntryEdits(pool), all.n, "решённые правки старше срока удалены");

      eq(await edits.entryEditsReady(pool), true, "готовность очереди видна");
      await pool.query(MARKET_DDL_DOWN);
      eq(await edits.entryEditsReady(pool), false, "и пропадает вместе со схемой");
      ok("подсказки и очередь правок проверены");
    }

    // --- комментарии под номерами (2026-09-10)
    //
    // Схему market снова поднимаем своим вызовом: предыдущий раздел её снёс, а
    // COMMENTS_DDL_UP схему не создаёт.
    {
      const { MARKET_DDL_UP, MARKET_DDL_DOWN, COMMENTS_DDL_UP } = await import("../lib/market-ddl.ts");
      process.env.PAYLOAD_SECRET ??= "check-secret";
      const cm = await import("../lib/comments.ts");

      // Текст — чистые функции. Фразы-«живые» взяты из состязательной проверки проекта:
      // первая версия фильтра телефонов резала именно их.
      //
      // ⚠️ Правило берётся у ВЛАДЕЛЬЦА (`lib/comment-text.ts`) и по ИМЕНИ. Раньше оно
      // бралось ЧЕРЕЗ `lib/comments.ts` (`cm.checkText(cm.cleanText(s))`) — то есть гейт
      // гонял правило по второму пути импорта и зависел от того, что этот путь жив.
      // Правило, проверяемое не тем путём, которым им пользуется продукт, проверяет не то:
      // убери второй путь — и гейт падал бы, а не доказывал.
      const { checkText, cleanText } = await import("../lib/comment-text.ts");
      const t = (s) => checkText(cleanText(s));
      eq(t("коротко"), "short", "короче десяти знаков — отказ");
      eq(t("x".repeat(401)), "long", "длиннее четырёхсот — отказ");
      // Символы за пределами BMP (эмодзи): десять кодовых единиц UTF-16, но ПЯТЬ символов.
      // Код считал длину в кодовых единицах, база — в символах, и такой текст проходил
      // проверку кода и ронял INSERT на CHECK: посетитель получал 500 вместо отказа.
      eq(t("\u{1F600}".repeat(5)), "short", "пять эмодзи — пять символов, короче десяти — отказ");
      eq(t("\u{1F600}".repeat(200)), null, "двести эмодзи — двести символов, принимается");
      eq(t("\u{1F600}".repeat(201)), "long", "двести один эмодзи — длиннее четырёхсот кодовых единиц — отказ");
      eq(t("звоните лучше 8 912 000-00-00, там дешевле"), "phone", "телефон в тексте — отказ");
      eq(t("номер +7 (912) 000 00 00 не отвечает"), "phone", "телефон со скобками — отказ");
      eq(t("цена 150 - 200 рублей, нормально"), null, "цены через тире — не телефон");
      eq(t("ждал 10 - 15 минут, это долго"), null, "минуты через тире — не телефон");
      eq(t("до Кирова 3 500 ₽, дорого вышло"), null, "сумма с разделителем тысяч — не телефон");
      eq(t("приехали 10.09.2026 вовремя, спасибо"), null, "дата через точки — не телефон");
      eq(t("заезжайте на такси-малмыж.рф там дешевле"), "link", "кириллический домен — ссылка");
      eq(t("пишите в телеграм @taxi_malmyzh быстрее"), "link", "ник мессенджера — ссылка");
      eq(t("смотрите https://example.com тут"), "link", "обычная ссылка — отказ");
      eq(t("приехали быстро, т.е. за пять минут"), null, "сокращение с точкой — не ссылка");
      eq(cleanText("  много\u200B   пробелов \n и строк  "), "много пробелов и строк",
        "невидимые символы убраны, пробелы схлопнуты");
      eq(t("звоните 8\u200B912\u200B000\u200B00\u200B00 дешевле"), "phone",
        "номер, разрезанный символами нулевой ширины, — всё равно телефон");

      await pool.query(MARKET_DDL_DOWN);
      await pool.query(MARKET_DDL_UP);
      await pool.query(COMMENTS_DDL_UP);

      const A = "dev-A-0123456789abcdef";
      const B = "dev-B-0123456789abcdef";
      const C = "dev-C-0123456789abcdef";
      const D = "dev-D-0123456789abcdef";
      const num = "+79120000000";

      const a1 = await cm.addComment(1, "", "классно катают, не опаздывают", A, pool);
      eq(a1.ok, true, "комментарий об организации опубликован сразу");
      const a2 = await cm.addComment(1, num, "трубку не берут третий день подряд", A, pool);
      eq(a2.ok, true, "комментарий о номере опубликован");
      eq((await cm.addComment(1, "", "звоните 8 912 000-00-00 там дешевле", A, pool)).reason, "phone",
        "телефон в тексте не доходит до базы");
      eq((await cm.addComment(1, "", "третий за сутки к этой карточке", A, pool)).ok, true, "третий к карточке — можно");
      eq((await cm.addComment(1, "", "четвёртый за сутки к этой карточке", A, pool)).reason, "too_many",
        "четвёртый к одной карточке с устройства — отказ");
      // Тот же короткий текст из эмодзи — но на живой базе: он обязан быть отклонён
      // словами, а не упасть на CHECK `char_length(body) BETWEEN 10 AND 400`.
      eq((await cm.addComment(3, "", "\u{1F600}".repeat(5), "dev-E-0123456789abcdef", pool)).reason, "short",
        "короткий текст из эмодзи отклонён словами, а не падением на CHECK в базе");

      eq((await cm.listComments(1, [num], null, 10, pool)).length, 3, "лента показывает всё видимое");
      eq((await cm.listComments(1, ["+79990000000"], null, 10, pool)).some((c) => c.phoneKey === num), false,
        "номер в карточке исправили — комментарий о старом номере с карточки ушёл");
      eq((await cm.commentCounts([{ id: 1, phones: [{ number: "8 912 000-00-00" }] }], pool)).get(1), 3,
        "число на кнопке сходится с лентой");
      eq((await cm.commentCounts([{ id: 1, phones: [] }], pool)).get(1), 2,
        "и после исправления номера — тоже сходится");

      // ⚠️ «За сутки» — календарные сутки UTC, а не скользящие 24 часа.
      //
      // Раньше окно было `at > now - 86_400_000`, и это было вторым окном «суток» в
      // продукте: комментарий, оставленный вчера вечером, продолжал расходовать
      // сегодняшний лимит, а лимит, обещанный человеку словами «за сутки», обнулялся
      // не в полночь, а через сутки после первого комментария. Время в проверке
      // фиксированное, иначе результат зависел бы от того, когда гейт запустили.
      {
        const F = "dev-F-0123456789abcdef";
        const NOW = new Date("2026-12-01T00:30:00.000Z");
        const y = await cm.addComment(1, "", "вчерашний комментарий подряд", F, pool,
          new Date("2026-11-30T23:30:00.000Z"));
        eq(y.ok, true, "вчерашний комментарий опубликован");
        const made = y.ok ? [y.id] : [];
        for (const label of ["первый", "второй", "третий"]) {
          const r = await cm.addComment(1, "", `${label} сегодняшний комментарий подряд`, F, pool, NOW);
          if (r.ok) made.push(r.id);
          eq(r.ok, true, `${label} за сегодняшние сутки к карточке — можно`);
        }
        const fourth = await cm.addComment(1, "", "четвёртый сегодняшний комментарий подряд", F, pool, NOW);
        eq(fourth.reason, "too_many", "четвёртый за календарные сутки — отказ");
        // Свои строки убираем: дальше идут проверки сроков, считающие видимые комментарии.
        await pool.query(`DELETE FROM market.comment WHERE id = ANY($1::int[])`, [made]);
      }

      // ⚠️ Потолок «за сутки» не обходится ПАРАЛЛЕЛЬНЫМИ запросами.
      //
      // Проверка лимита и вставка — одна транзакция под блокировкой по устройству. Раньше
      // это были два отдельных запроса: счёт, потом вставка. Между ними — окно, в которое
      // лимит ещё не помечен израсходованным, и это окно обходилось одновременными
      // запросами: четыре запроса с одного устройства видели одно и то же число и все
      // четыре вставляли. Потолок, обещанный человеку словами «не больше 3 комментариев
      // к карточке и 10 всего за сутки», не держался — а он и есть единственный барьер
      // без IP (адресов посетителей у приложения нет).
      //
      // Живой пример: человек жмёт «Опубликовать» на медленной сети, не видит ответа и
      // жмёт ещё раз — и в ленте появляется два одинаковых комментария.
      {
        const P = "dev-P-0123456789abcdef";
        const made = [];
        for (const text of ["первый комментарий перед гонкой", "второй комментарий перед гонкой"]) {
          const r = await cm.addComment(4242, "", text, P, pool);
          if (r.ok) made.push(r.id);
        }

        // ⚠️ Гонка воспроизводится, только если окно между проверкой лимита и вставкой
        // достаточно широко. На живой базе оно узкое (около миллисекунды), и гонка может
        // не проявиться — а проверка, которая иногда проходит на сломанном коде, хуже
        // отсутствующей. Триггер задерживает вставку: окно становится широким, и проверка
        // перестаёт зависеть от того, как быстро ответит база.
        //
        // Триггер снимается сразу же: дальше идут проверки, считающие строки.
        await pool.query(
          `CREATE OR REPLACE FUNCTION market.slow_insert_probe() RETURNS trigger AS $$
             BEGIN PERFORM pg_sleep(0.25); RETURN NEW; END; $$ LANGUAGE plpgsql`,
        );
        await pool.query(
          `CREATE TRIGGER slow_insert_probe_trg BEFORE INSERT ON market.comment
             FOR EACH ROW EXECUTE FUNCTION market.slow_insert_probe()`,
        );

        // Четыре одновременных запроса: потолок — один, а не четыре.
        const burst = await Promise.all([
          cm.addComment(4242, "", "гонка: первый одновременный запрос", P, pool),
          cm.addComment(4242, "", "гонка: второй одновременный запрос", P, pool),
          cm.addComment(4242, "", "гонка: третий одновременный запрос", P, pool),
          cm.addComment(4242, "", "гонка: четвёртый одновременный запрос", P, pool),
        ]);
        const accepted = burst.filter((r) => r.ok);
        for (const r of accepted) made.push(r.id);
        eq(accepted.length, 1, "параллельные запросы не обходят потолок «за сутки»");
        const { rows: [n] } = await pool.query(
          `SELECT count(*)::int AS n FROM market.comment WHERE entry_id = 4242`,
        );
        eq(n.n, 3, "в базе лежит ровно столько комментариев, сколько потолок разрешил");

        await pool.query(`DROP TRIGGER slow_insert_probe_trg ON market.comment`);
        await pool.query(`DROP FUNCTION market.slow_insert_probe()`);
        // Свои строки убираем: дальше идут проверки сроков, считающие видимые комментарии.
        await pool.query(`DELETE FROM market.comment WHERE id = ANY($1::int[])`, [made]);
      }

      // ⚠️ ГЕЙТ ДЕРЖИТ ТОТ ЖЕ ЗАМОК, ЧТО И МОДУЛЬ (промт КАРМАНА #1433).
      //
      // Что было. Ключ замка в `lib/comments.ts` стоял прямо в запросе — псевдонимом
      // устройства, — то есть ключа как ПРАВИЛА не было, и взять его гейту было нечем: гейт
      // доказывал для комментариев одно — «гонка не проявилась» (окно widened), — а правило
      // «гейт должен держать ТОТ ЖЕ ключ, что и модуль» было написано в коде четырьмя другими
      // модулями (`workerLockKey`, `claimLockKey`, `karmaLockKey`, `entryEditLockKey`) и в
      // ПЯТОМ (здесь) нарушено.
      //
      // Теперь ключ — ИМЕНОВАННАЯ функция модуля (`commentLockKey`), и гейт держит именно её.
      // Тогда проверка доказывает главное: модуль и гейт стоят на одном замке. Возьми модуль
      // другой ключ — и гейт поймает (замок не будет ждать), а гейт, взявший «не тот» ключ,
      // не сможет доказать не то, что заявляет.
      {
        const { deviceRef } = await import("../lib/crowd-signals.ts");
        const L = "dev-L-0123456789abcdef";

        // Замок устройства взят на отдельном соединении — как его держал бы другой процесс.
        const holder = await pool.connect();
        let released = false;
        try {
          await holder.query("BEGIN");
          // Ключ — прямо здесь, а не в переменной рядом: гейт должен показывать, КАКОЙ ключ он
          // держит (правило advisory-замока гейта `check:brain` требует видеть функцию ключа
          // модуля в самом вызове).
          await takeAdvisoryLock(holder, cm.commentLockKey(deviceRef(L)));
          let finished = false;
          const pending = cm
            .addComment(4244, "", "комментарий под замком проверки гейта", L, pool)
            .then((r) => {
              finished = true;
              return r;
            });
          await new Promise((r) => setTimeout(r, 300));
          eq(
            finished,
            false,
            "комментарий ждёт замок устройства — гейт держит тот же ключ, что и модуль",
          );
          await holder.query("ROLLBACK");
          released = true;
          holder.release();
          const made = await pending;
          eq(finished, true, "после освобождения замка комментарий опубликован");
          // Свою строку убираем: дальше идут проверки сроков, считающие видимые комментарии.
          if (made?.ok) await pool.query(`DELETE FROM market.comment WHERE id = $1`, [made.id]);
        } finally {
          if (!released) {
            await holder.query("ROLLBACK").catch(() => {});
            holder.release();
          }
        }
      }

      // ⚠️ ПОТОЛОК ЧТЕНИЯ ИЗ СЫРОГО SQL НЕ РЕШАЕТ, ЧТО УВИДИТ ЧЕЛОВЕК: владелец видит ВСЕ
      // комментарии о своей карточке (промт КАРМАНА #1386).
      //
      // Что было. `commentsForOwner` читал с `LIMIT 300`, а обещание в коде и на экране —
      // «ВСЕ комментарии о ней». Карточка, на которой набралось больше трёхсот комментариев,
      // прятала остальные: владелец их не видел И не мог потребовать их удалить — требование
      // владелец ставит по ВИДИМОЙ строке. Обещание «ВСЕ» — это ответ правового контура на
      // вопрос «что видит тот, о ком пишут», и потолок делал его ложью.
      //
      // Проверка — ПОВЕДЕНИЕМ на живой базе: комментариев больше прежнего потолка, и владелец
      // получает все. Читается постранично (шаг владельца — 100), то есть проверка заодно
      // доказывает, что постраничное чтение не теряет строки на границе страниц.
      {
        const MANY = SQL_STEP + 205;
        await pool.query(
          `INSERT INTO market.comment (entry_id, phone_key, body, device_ref)
           SELECT 555, '', 'комментарий владельцу под номером ' || g, $1::bytea
             FROM generate_series(1, $2) g`,
          [Buffer.from("dev-owner-0123456789abcdef"), MANY],
        );
        const ownerStub = {
          async find({ where, limit, page }) {
            const rows = [{ id: 555, name: "Моя карточка" }].filter((d) => {
              if (!where || !where.id || !where.id.in) return true;
              return where.id.in.includes(d.id);
            });
            const size = limit ?? 10;
            const start = ((page ?? 1) - 1) * size;
            const slice = rows.slice(start, start + size);
            return {
              docs: slice,
              totalDocs: rows.length,
              totalPages: Math.max(1, Math.ceil(rows.length / size)),
              page: page ?? 1,
            };
          },
        };
        const rows = await cm.commentsForOwner(ownerStub, [555], pool);
        eq(rows.length, MANY, "владелец видит ВСЕ комментарии о своей карточке, а не первые 300");
        eq(rows[0]?.id > rows[rows.length - 1]?.id, true,
          "и порядок прежний: новые сверху");
        eq(new Set(rows.map((r) => r.id)).size, MANY,
          "и ни один комментарий не потерян и не задвоен на границе страниц");
        eq(rows[0]?.entryName, "Моя карточка",
          "и имя карточки названо: запись живая, а не «запись удалена»");
        await pool.query(`DELETE FROM market.comment WHERE entry_id = 555`);
      }

      // ⚠️ ПОТОЛОК ЧТЕНИЯ ИЗ СЫРОГО SQL НЕ РЕШАЕТ, ЧТО УВИДИТ ЧЕЛОВЕК: список «поездки
      // знакомых» — это список поездок ЧЕЛОВЕКА (промт КАРМАНА #1418).
      //
      // Что было. `sharedWithUser` читал с потолком в пятьдесят строк, и поездка, привязанная к
      // аккаунту человека, просто НЕ ПОПАДАЛА в его список: без причины, без слова на экране и
      // без записи в журнал. Обещания «все» на экране там не было — страница списка, — но
      // поездка всё равно ПРОПАДАЛА, а список этот и есть то, ради чего человек вошёл
      // (решение владельца 2026-09-02, M0.A §8.8).
      //
      // Проверка — ПОВЕДЕНИЕМ на живой базе: поездок больше прежнего потолка, и человек получает
      // все. Читается постранично (шаг владельца — 100), то есть проверка заодно доказывает, что
      // постраничное чтение не теряет строку на границе страниц.
      {
        const share = await import("../lib/track-share.ts");
        const VIEWER = 424242;
        // Столько поездок, сколько шаг чтения: страница ровно одна — и вторая, с последней
        // строкой первой. Вторая ссылка последней поездки (см. ниже) приходится ИМЕННО на эту
        // границу: если курсор был бы «только поездка», вторая ссылка потерялась бы, и список
        // пришёл бы коротким на одну строку. То есть проверка ловит не только потолок, но и
        // потерю на границе страниц.
        const MANY = SQL_STEP;
        // Поездки нумеруются по времени старта: первая — самая старая, последняя — самая свежая.
        // Порядок прежний (новые сверху) проверяем по дате, а не по идентификатору.
        //
        // ⚠️ Байты — через `decode(…, 'hex')`, а НЕ записью «\x01»: в шаблонной строке JS
        // «\x01» — это НАСТОЯЩИЙ нулевой байт, и протокол PostgreSQL на таком тексте падает с
        // «неверный формат сообщения». Проверено на живой базе.
        const { rows: tripRows } = await pool.query(
          `INSERT INTO track.trip (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch)
           SELECT decode('01', 'hex'), decode(md5('trip-test-' || g::text), 'hex'),
                  now() - (($1 - g) || ' seconds')::interval, current_date, decode('00', 'hex'), 1
             FROM generate_series(1, $1) g
           RETURNING id`,
          [MANY],
        );
        const tripIds = tripRows.map((r) => r.id);
        // По одной ссылке на поездку — все привязаны к одному человеку.
        await pool.query(
          `INSERT INTO track.share (trip_id, lookup_id, verifier_hash, label, viewer_user_id)
           SELECT t.id, decode(md5('share-test-' || t.id::text), 'hex'), decode('02', 'hex'), 'знакомому', $1
             FROM unnest($2::int[]) WITH ORDINALITY AS t(id, ord)`,
          [VIEWER, tripIds],
        );
        // Вторая ссылка САМОЙ СТАРОЙ поездки — она и есть последняя строка списка, то есть
        // граница страниц проходит ровно между двумя её ссылками.
        await pool.query(
          `INSERT INTO track.share (trip_id, lookup_id, verifier_hash, label, viewer_user_id)
           VALUES ($1, decode(md5('share-test-extra'), 'hex'), decode('03', 'hex'), 'знакомому-2', $2)`,
          [tripIds[0], VIEWER],
        );
        const list = await share.sharedWithUser(VIEWER);
        eq(list.length, MANY + 1, "список поездок знакомых — весь, а не первые пятьдесят");
        eq(new Set(list.map((t) => t.lookup)).size, MANY + 1,
          "и ни одна строка не потеряна и не задвоена на границе страниц");
        eq(list[0]?.startedAt >= list[list.length - 1]?.startedAt, true,
          "и порядок прежний: новые сверху");
        eq(list[list.length - 1]?.startedAt === list[list.length - 2]?.startedAt, true,
          "и обе ссылки одной поездки на месте — граница страниц их не съела");
        await pool.query(`DELETE FROM track.trip WHERE install_ref = decode('01', 'hex')`);
      }

      // Правило текста комментария — один экземпляр на сервер и клиента: сервер берёт
      // его из общего модуля (`lib/comment-text.ts`), а не держит свою копию.
      //
      // ⚠️ Теперь в общем модуле живёт и ПРОВЕРКА текста с границами длины: раньше она
      // лежала в `lib/comments.ts`, а клиент мерил длину сам — по кодовым единицам UTF-16,
      // тогда как сервер и база считают в СИМВОЛАХ. Пять эмодзи — это десять кодовых
      // единиц и пять символов: браузер такой текст пропускал, а сервер отвечал «слишком
      // коротко». Одно правило, записанное дважды, разошлось ровно там, где человек его
      // проверяет.
      //
      // ⚠️ И второе, того же класса, но про гейт, а не про продукт. Проверка «правило —
      // один экземпляр» стояла здесь ЧЕРЕЗ ВТОРОЙ ПУТЬ ИМПОРТА: `cm` — это
      // `lib/comments.ts`, а он ПЕРЕЭКСПОРТИРОВАЛ правило из владельца, поэтому
      // `cm.cleanText === ct.cleanText` проходило только потому, что реэкспорт жил.
      // То есть гейт доказывал «один экземпляр» тем самым способом, который сам и создавал
      // дефект: убери реэкспорт — и проверка падала бы, а не доказывала. Ровно та грабля,
      // что разобрана с `MAX_BATCH` (промт КАРМАНА #908): гейт, который проверяет, что
      // путь один, не должен через этот путь идти.
      //
      // Теперь «один путь импорта» проверяет СТАТИЧЕСКИЙ гейт (`check:brain`, §5.23):
      // у правила один владелец (`lib/comment-text.ts`) и один путь. А этот гейт проверяет
      // ЖИВОЕ: сервер применяет правило владельца — те же отказы и с теми же причинами.
      {
        // ⚠️ Правило берётся у ВЛАДЕЛЬЦЯ и ПО ИМЕНИ (`const { … } = await import(…)`).
        // Через объект (`ct.checkText`) не берём: это второй путь к правилу, и гейт
        // `check:brain` §5.23 такие обращения запрещает — и правильно: взятое по имени
        // правило читается в одном месте, а взятое через объект — в двух.
        const { MIN_LEN, MAX_LEN, commentChars, checkText, cleanText } =
          await import("../lib/comment-text.ts");
        // Границы длины — у владельца, и они те же, что и в базе (`char_length`).
        eq(MIN_LEN, 10, "нижняя граница длины — одна");
        eq(MAX_LEN, 400, "верхняя граница длины — одна");
        // Мера длины — символы, как в базе (`char_length`), а не кодовые единицы.
        eq(commentChars("\u{1F600}".repeat(5)), 5, "пять эмодзи — пять символов");
        eq(commentChars("абв"), 3, "три буквы — три символа");
        eq(checkText(cleanText("\u{1F600}".repeat(5))), "short",
          "текст из пяти эмодзи — короче десяти СИМВОЛОВ — отказ тем же правилом");
        // ⚠️ Сервер применяет правило ВЛАДЕЛЬЦА: та же причина отказа на том же тексте.
        // Сверка идёт через живое поведение (`addComment`), а не через идентичность
        // переэкспорта: переэкспорта больше нет, и сверять нечего. Если бы у сервера была
        // своя мера длины (кодовые единицы вместо символов), причины разошлись бы.
        const shortText = "\u{1F600}".repeat(5);
        eq((await cm.addComment(4243, "", shortText, "dev-R-0123456789abcdef", pool)).reason,
          checkText(cleanText(shortText)),
          "сервер отклоняет короткий текст той же причиной, что и правило владельца");
        const linkText = "посмотрите тут https://example.com пожалуйста";
        eq((await cm.addComment(4243, "", linkText, "dev-R-0123456789abcdef", pool)).reason,
          checkText(cleanText(linkText)),
          "и ссылку — той же причиной, что и правило владельца");
      }

      // Жалобы: три разных устройства — скрыт до проверки.
      const id = a1.id;
      eq(await cm.reportComment(id, B, pool), "counted", "первая жалоба");
      eq(await cm.reportComment(id, B, pool), "counted", "повтор с того же устройства ничего не двигает");
      eq(await cm.reportComment(id, C, pool), "counted", "вторая жалоба");
      eq(await cm.reportComment(id, D, pool), "hidden", "третья с другого устройства — скрыт до проверки");
      eq((await cm.listComments(1, [num], null, 10, pool)).find((c) => c.id === id)?.text, null,
        "текст скрытого не отдаётся никому");
      eq((await cm.reviewQueue(pool)).some((r) => r.id === id), true, "скрытый — в очереди персонала");

      eq(await cm.restoreByStaff(id, pool), true, "персонал вернул");
      eq(await cm.reportComment(id, "dev-E-0123456789abcdef", pool), "counted",
        "возвращённый жалобами больше не скрывается");
      eq((await cm.reviewQueue(pool)).some((r) => r.id === id), false, "и из очереди ушёл");

      // Требование владельца — не жалоба, и исход у него всегда честный.
      //
      // ⚠️ КАРТОЧКА передаётся, а не выводится из списка владельца: раньше функция получала
      // список идентификаторов и отбирала комментарий по `entry_id = ANY(...)`, то есть
      // вопрос «моя ли карточка?» решался ПОТРЕБИТЕЛЕМ — списком. Теперь решение принимает
      // правило владельца (`isOwnCard`, `lib/entry-owner.ts`), а сюда приходит карточка.
      const own = a2.id;
      eq(await cm.demandByOwner(2, own, pool), "not_found", "чужой карточки требование не касается");
      eq(await cm.demandByOwner(1, own, pool), "hidden", "требование скрывает сразу, не дожидаясь трёх жалоб");
      eq(await cm.demandByOwner(1, own, pool), "already_pending", "повтор — «уже ждёт решения»");
      eq(await cm.restoreByStaff(own, pool), true, "персонал рассмотрел и оставил");
      eq(await cm.demandByOwner(1, own, pool), "kept", "владелец видит исход, а не молчаливое ok");
      eq(await cm.demandByOwner(1, id, pool), "requeued", "требование к возвращённому — снова в очередь");
      eq((await cm.reviewQueue(pool)).some((r) => r.id === id), true, "и оно правда в очереди");
      eq(await cm.hideByStaff(id, pool), true, "персонал скрыл насовсем");
      eq(await cm.demandByOwner(1, id, pool), "removed", "скрытый персоналом — «уже скрыт»");
      eq((await cm.listComments(1, [num], null, 10, pool)).some((c) => c.id === id), false,
        "скрытый персоналом из ленты ушёл совсем, без заглушки");

      // Своё удаление — только с того же устройства.
      const a3 = await cm.addComment(2, "", "мой комментарий, передумал его оставлять", B, pool);
      eq(await cm.removeOwnComment(a3.id, A, pool), "not_yours", "чужой комментарий удалить нельзя");
      eq(await cm.removeOwnComment(a3.id, B, pool), "removed", "свой — удаляется с того же устройства");
      eq(await cm.removeOwnComment(a3.id, B, pool), "not_found", "второй раз — удалять уже нечего");

      // Сроки. Скрытый персоналом без отметки времени тоже не вечен: возраст — от создания.
      await pool.query(
        `UPDATE market.comment SET state = 2, hidden_at = NULL, at = now() - interval '31 days' WHERE id = $1`,
        [own],
      );
      eq((await cm.pruneComments(pool)).hidden, 1, "скрытый без отметки скрытия удалён по сроку от создания");
      await pool.query(`UPDATE market.comment SET at = now() - interval '366 days' WHERE state IN (0, 3)`);
      eq((await cm.pruneComments(pool)).visible, 1, "видимые старше года удалены");

      // Комментарии к удалённым записям. В базе проверки (CI) таблиц Payload нет вовсе — тогда
      // подметание обязано молча пропуститься, а не уронить регламент.
      await pool.query(`DELETE FROM market.comment`);
      const { rows: [pe] } = await pool.query(`SELECT to_regclass('public.entries') IS NOT NULL AS yes`);
      if (!pe.yes) {
        eq(await cm.pruneOrphanComments(pool), 0, "нет таблицы записей — подметание пропущено, а не упало");
        await pool.query(`CREATE TABLE public.entries (id integer PRIMARY KEY)`);
      }
      await cm.addComment(987654, "", "комментарий к удалённой записи", C, pool);
      eq(await cm.pruneOrphanComments(pool), 1, "комментарий к удалённой записи подметён");
      if (!pe.yes) await pool.query(`DROP TABLE public.entries`);

      eq(await cm.commentsReady(pool), true, "готовность комментариев видна");
      await pool.query(MARKET_DDL_DOWN);
      eq(await cm.commentsReady(pool), false, "и пропадает вместе со схемой");
      ok("комментарии проверены");
    }

    // вернуть поездку в исходное для дальнейших проверок регламента
    await pool.query(`UPDATE track.trip SET alarm_at = NULL, disclosed_at = NULL, all_ok_at = NULL, last_point_at = NULL WHERE id = $1`, [trip.id]);
    await pool.query(`DELETE FROM track.share WHERE trip_id = $1`, [trip.id]);
  }

  const tampered = Buffer.from(one.pt);
  tampered[20] ^= 1;
  try {
    crypto.openPoint(tripKey, trip.id, 42, startedAt.getTime(), tampered);
    fail("правка байта шифротекста не обнаружена — целостности нет");
  } catch { ok("правка байта шифротекста обнаружена"); }

  // --- приём через настоящие функции старта и приёма, а не в обход
  //
  // Выше точки вставлялись напрямую, чтобы проверить механику партиций. Здесь проверяется
  // путь, которым пойдёт клиент: startTrip выдаёт токен записи, ingestPoints его требует.
  {
    const h = await trips.startTrip("install-через-апи");
    h.writeToken.length >= 40 ? ok("startTrip выдал токен записи") : fail("токен записи короткий");
    eq(h.day, utcDay(new Date()), "day поездки — дата старта в UTC");

    const batch = (from, to) =>
      Array.from({ length: to - from }, (_, k) => ({ seq: from + k, point: mkPoint(from + k) }));

    const r1 = await trips.ingestPoints(h.tripId, h.writeToken, batch(0, 40));
    eq(r1.ok && r1.accepted, 40, "принято через ingestPoints");
    const r2 = await trips.ingestPoints(h.tripId, h.writeToken, batch(0, 40));
    eq(r2.ok && r2.accepted, 0, "повтор через ingestPoints вставил");
    const r3 = await trips.ingestPoints(h.tripId, h.writeToken, batch(20, 60));
    eq(r3.ok && r3.accepted, 20, "досылка с перекрытием через ingestPoints");

    // ⚠️ Порядковый номер точки — целое `integer` в базе (`track.point.seq`) и 32-битное
    // поле в AAD. Значение вне int4 база не примет, а исключение ушло бы из роута
    // наружу пятисоткой. Раньше номер не был ограничен ни в роуте, ни в модуле.
    //
    // Сначала — что именно база отвергает: иначе утверждение «модуль не строит запрос из
    // такого значения» повисало бы в воздухе.
    {
      let refused = false;
      try {
        await pool.query(
          `INSERT INTO track.point (day, trip_id, seq, pt) VALUES ('2026-09-07', 999999, 2147483648, '\\x00'::bytea)`,
        );
      } catch (e) {
        refused = /вне диапазона|out of range/i.test(e instanceof Error ? e.message : String(e));
      }
      eq(refused, true, "база не принимает порядковый номер вне диапазона int4");

      let badSeq = null;
      try {
        badSeq = await trips.ingestPoints(h.tripId, h.writeToken, [
          { seq: 2147483648, point: mkPoint(0) },
        ]);
      } catch (e) {
        fail(`приём упал на номере вне диапазона int4: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (badSeq) {
        (!badSeq.ok && badSeq.reason === "bad_seq")
          ? ok("приём отклоняет номер вне диапазона int4 — до запроса к базе")
          : fail(`номер вне диапазона принят: ${JSON.stringify(badSeq)}`);
      }
    }

    // Внутренний trip_id — маленькое целое и перебирается за секунды. Без токена приём был
    // бы открыт любому, кто умеет считать, поэтому чужой токен обязан выглядеть как
    // «поездки нет», а не как «поездка есть, но не ваша».
    const bad = await trips.ingestPoints(h.tripId, "чужой-токен", batch(100, 101));
    (!bad.ok && bad.reason === "not_found")
      ? ok("чужой токен записи отклонён и не выдаёт существование поездки")
      : fail(`чужой токен не отклонён: ${JSON.stringify(bad)}`);

    // ⚠️ Отзыв ссылки — СОСТОЯНИЕ, а не разовое действие.
    //
    // Отзыв срабатывал условием `revoked_at IS NULL`, то есть ровно один раз: повторный
    // вызов (двойное нажатие, потерянный ответ, вторая вкладка) получал 404 — и человек видел
    // «не удалось отозвать» на действии, которое удалось. Теперь отзыв идемпотентен.
    {
      const share = await import("../lib/track-share.ts");
      const made = await share.createShare(h.tripId, h.writeToken, "отзыв-проверка");
      eq(made.ok, true, "отзыв: ссылка выдана");
      const shareId = made.ok ? made.share.id : 0;
      eq(await share.revokeShare(h.tripId, h.writeToken, shareId), true, "отзыв: первый — успех");
      eq(await share.revokeShare(h.tripId, h.writeToken, shareId), true,
        "отзыв: повтор — тоже успех (уже отозвано, а не отказ)");
      eq(await share.revokeShare(h.tripId, h.writeToken, 999999999), false,
        "отзыв: несуществующей ссылки — отказ");
      eq(await share.revokeShare(h.tripId, "чужой-токен", shareId), false,
        "отзыв: чужой токен записи не отзывает");
    }

    // Причина завершения — вход для лестницы эскалации спринта 4. Поездка, закрытая
    // таймером после неподвижности и трёх неотвеченных напоминаний, может означать не
    // «забыл выключить», а «что-то случилось»; постфактум их не отличить — трасса у обеих
    // одинаковая, стоит на месте.
    await trips.finishTrip(h.tripId, h.writeToken, "idle");
    const { rows: [fr] } = await pool.query(
      `SELECT finish_reason, state FROM track.trip WHERE id = $1`, [h.tripId]);
    eq(fr.finish_reason, "idle", "причина завершения записана");
    eq(fr.state, 1, "поездка закрыта");

    const closed = await trips.ingestPoints(h.tripId, h.writeToken, batch(200, 201));
    (!closed.ok && closed.reason === "closed")
      ? ok("в закрытую поездку дописать нельзя")
      : fail("закрытая поездка приняла точку");

    const tooMany = await trips.ingestPoints(h.tripId, h.writeToken, batch(0, MAX_BATCH + 1));
    (!tooMany.ok && tooMany.reason === "too_many")
      ? ok(`пачка больше ${MAX_BATCH} отклонена`)
      : fail("слишком большая пачка принята");

    // Убираем эту поездку, чтобы не мешать проверкам ретеншна ниже.
    await pool.query(`DELETE FROM track.point WHERE trip_id = $1`, [h.tripId]);
    await pool.query(`DELETE FROM track.trip WHERE id = $1`, [h.tripId]);
  }

  // --- регламент: прогон пишет аудит, и его свежесть измерима
  //
  // M0.A §3.4 требует не написанной процедуры, а показанной работы расписания: отсутствие
  // строки аудита за 25 часов — сигнал поломки. Значит строка обязана появляться даже
  // тогда, когда делать было нечего, иначе «нет строки» перестаёт что-либо означать.
  {
    // Ветка «прогонов не было вовсе» проверяется явно: именно она отличает «расписание
    // сломалось» от «расписание ещё не запускалось», и путать их нельзя.
    await pool.query(`DELETE FROM track.maintenance_run`);
    const before = await sched.hoursSinceLastRun();
    before === null ? ok("без прогонов свежесть — null, а не ноль") : fail(`ожидался null, получено ${before}`);

    const r = await maint.runMaintenance(pool, startedAt);
    // «Запас НЕ ПРОЧИТАН» (null) — третье состояние, и на здоровой базе оно невозможно.
    r.runway !== null && typeof r.runway === "number"
      ? ok(`прогон регламента вернул запас партиций: ${r.runway} сут`)
      : fail(`прогон не вернул запас партиций (получено ${r.runway})`);
    eq(r.failed.length, 0, "на здоровой базе ни один шаг регламента не отказал");

    const after = await sched.hoursSinceLastRun();
    (after !== null && after < 1)
      ? ok("после прогона свежесть измеряется и близка к нулю")
      : fail(`свежесть после прогона: ${after}`);

    const { rows: [audit] } = await pool.query(
      `SELECT count(*)::int n FROM track.maintenance_run WHERE job='ensure_partitions' AND ok`);
    audit.n > 0 ? ok("прогон записал строку аудита") : fail("прогон не оставил строки аудита");
  }

  // --- регламент: отказ одного шага — не отказ остальных
  //
  // ⚠️ Правило проекта: «отказ одной процедуры — не отказ всего прогона». Оно было
  // применено на один уровень ниже (отказ одной поездки не отменяет свёртку остальных),
  // а на уровне ПРОЦЕДУР — нет: один общий try/catch вокруг всего прогона отменял и
  // удаление сырья, и погашение свёрнутых трасс, и чат, и вызовы, и рейтинги, и карму, и
  // комментарии, и аккаунты. То есть одна битая строка в одной таблице выключала
  // обещание срока хранения целиком.
  //
  // Проверка идёт на настоящей функции `runSteps` — с настоящим падающим шагом.
  {
    const order = [];
    const logged = [];
    const outcome = await maint.runSteps(
      [
        { name: "первый", run: async () => { order.push("первый"); } },
        { name: "второй", run: async () => { order.push("второй"); throw new Error("сломался"); } },
        { name: "третий", run: async () => { order.push("третий"); } },
      ],
      (m) => logged.push(m),
    );
    eq(order.join(","), "первый,второй,третий", "отказ шага не отменяет следующие шаги");
    eq(outcome.done.length, 2, "отработавшие шаги засчитаны");
    eq(outcome.failed.length, 1, "упавший шаг помечен");
    eq(outcome.failed[0].name, "второй", "имя упавшего шага известно");
    eq(logged.length, 1, "отказ написан в журнал, а не съеден молча");
    eq(logged[0].includes("второй"), true, "в журнале названо, какой шаг отказал");
  }

  // --- автозакрытие
  await pool.query(`UPDATE track.trip SET last_point_at = $2 WHERE id = $1`,
    [trip.id, new Date(startedAt.getTime() + N * 3000)]);
  const later = hoursAfter(startedAt, 10);
  const closed = await maint.closeAbandoned(pool, later);
  eq(closed.abandoned, 1, "оборванных поездок закрыто");

  // Поездка без единой точки — отдельная ветка, иначе висела бы вечно
  await pool.query(
    `INSERT INTO track.trip (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [crypto.installRef("i2"), randomBytes(16), startedAt, DAY, Buffer.alloc(1), epoch]);
  eq((await maint.closeAbandoned(pool, later)).voided, 1, "поездок без точек удалено");
  const { rows: [empty] } = await pool.query(
    `SELECT count(*)::int n FROM track.erasure_log WHERE action='delete_empty_trip'`);
  empty.n === 1 ? ok("удаление пустой поездки записано в журнал") : fail("пустая поездка удалена без записи в журнал");

  // --- свёртка на T+48 ч
  const afterFold = hoursAfter(startedAt, 60);
  eq((await maint.foldDueTrips(pool, afterFold)).folded, 1, "свёрнуто поездок");
  const { rows: [f] } = await pool.query(
    `SELECT folded_vertices, folded_track, rolled_at FROM track.trip WHERE id=$1`, [trip.id]);
  f.rolled_at ? ok("отметка свёртки поставлена") : fail("rolled_at не проставлен");
  (f.folded_vertices > 2 && f.folded_vertices < N)
    ? ok(`вершин после прореживания: ${f.folded_vertices} из ${N} (${f.folded_track.length} Б блоб)`)
    : fail(`прореживание дало ${f.folded_vertices} вершин из ${N}`);
  const unpacked = crypto.openTripField(tripKey, "folded", trip.id, startedAt.getTime(), f.folded_track);
  unpacked.length > 0 ? ok("свёрнутая трасса расшифровывается") : fail("свёрнутая трасса пуста");

  // --- свёртка: повреждённая точка и негодная поездка не роняют регламент
  //
  // ⚠️ Прежде точки поездки расшифровывались одним `map` без защиты, и одна битая точка
  // бросала исключение из всего прогона. Свёртка стоит в НАЧАЛЕ регламента, а падение на
  // ней отменяло удаление сырья по возрасту, погашение свёрнутых трасс и ВСЕ прочие
  // чистки: одна строка в одной таблице выключала обещание срока хранения целиком.
  // Правило «повреждённое пропускаем, а не роняем» теперь одно на все чтения точек
  // (`lib/track-points.ts`), и отказ одной поездки не отменяет остальные.
  {
    const mkFoldTrip = async (install) => {
      const { rows: [t] } = await pool.query(
        `INSERT INTO track.trip (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch, state, ended_at)
         VALUES ($1,$2,$3,$4,$5,$6,1,$7) RETURNING id`,
        [crypto.installRef(install), randomBytes(16), startedAt, DAY, Buffer.alloc(0), epoch, startedAt],
      );
      const key = crypto.newTripKey();
      await pool.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`,
        [t.id, crypto.wrapTripKey(key, t.id, epoch)]);
      return { id: t.id, key };
    };

    // Поездка, у которой одна точка повреждена (правка байта шифротекста).
    const good = await mkFoldTrip("install-повреждённая");
    for (let i = 0; i < 20; i++) {
      const boxed = crypto.sealPoint(good.key, good.id, i, startedAt.getTime(), mkPoint(i));
      const pt = i === 7 ? (() => { const b = Buffer.from(boxed); b[20] ^= 1; return b; })() : boxed;
      await pool.query(`INSERT INTO track.point (day, trip_id, seq, pt) VALUES ($1,$2,$3,$4)`,
        [DAY, good.id, i, pt]);
    }
    // Поездка, ключ которой нечитаем: её свёрка невозможна вовсе.
    const broken = await mkFoldTrip("install-негодная");
    await pool.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`,
      [broken.id, Buffer.alloc(0)]);

    const res = await maint.foldDueTrips(pool, afterFold);
    eq(res.folded, 1, "свёрнута здоровая поездка — сломанная не отменила прогон");
    eq(res.failed, 1, "сломанная поездка посчитана отказом, а не молчанием");
    eq(res.damaged, 1, "повреждённая точка пропущена, а не сорвала свёртку");

    const { rows: [gf] } = await pool.query(
      `SELECT rolled_at, folded_vertices FROM track.trip WHERE id = $1`, [good.id]);
    gf.rolled_at ? ok("поездка с повреждённой точкой свёрнута и помечена") : fail("поездка не свёрнута");
    (gf.folded_vertices > 0 && gf.folded_vertices < 20)
      ? ok(`трасса собрана из живых точек: ${gf.folded_vertices} вершин из 20`)
      : fail(`вершин после прореживания: ${gf.folded_vertices}`);

    const { rows: [bf] } = await pool.query(
      `SELECT rolled_at FROM track.trip WHERE id = $1`, [broken.id]);
    bf.rolled_at === null ? ok("негодная поездка не помечена свёрнутой") : fail("негодная поездка помечена свёрнутой");

    const { rows: [fl] } = await pool.query(
      `SELECT count(*)::int n FROM track.maintenance_run WHERE job = 'fold' AND ok = false`);
    fl.n > 0 ? ok("отказ свёртки записан в журнал прогонов (громко, а не тихо)") : fail("отказ свёртки нигде не записан");

    // Убираем за собой: эти поездки не должны мешать проверке удаления партиций ниже.
    await pool.query(`DELETE FROM track.point WHERE trip_id = ANY($1)`, [[good.id, broken.id]]);
    await pool.query(`DELETE FROM track.trip WHERE id = ANY($1)`, [[good.id, broken.id]]);
  }

  // --- свёртка: поездку нельзя свернуть дважды
  //
  // ⚠️ Список поездок к свёртке читался БЕЗ замка, и поездку могла свернуть другой
  // прогон регламента между чтением и нашим захватом. Тогда свёртка писала поездку дважды,
  // в журнал уничтожения падало по две строки на одну поездку, а счётчик показывал две
  // свёртки вместо одной.
  //
  // Теперь поездка ПЕРЕЧИТЫВАЕТСЯ под замком: второй, дождавшись его, видит `rolled_at` и
  // пропускает поездку. Проверкаwidens окно: она сама держит замок поездки, поэтому свёртка
  // ОБЯЗАНА ждать — и это проверяется отдельно (замок нельзя потерять при правке).
  {
    const { rows: [t] } = await pool.query(
      `INSERT INTO track.trip (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch, state, ended_at)
       VALUES ($1,$2,$3,$4,$5,$6,1,$7) RETURNING id`,
      [crypto.installRef("install-гонка-свёртки"), randomBytes(16), startedAt, DAY, Buffer.alloc(0), epoch, startedAt],
    );
    const key = crypto.newTripKey();
    await pool.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`,
      [t.id, crypto.wrapTripKey(key, t.id, epoch)]);
    for (let i = 0; i < 5; i++) {
      await pool.query(`INSERT INTO track.point (day, trip_id, seq, pt) VALUES ($1,$2,$3,$4)`,
        [DAY, t.id, i, crypto.sealPoint(key, t.id, i, startedAt.getTime(), mkPoint(i))]);
    }

    const holder = await pool.connect();
    let finished = false;
    try {
      await holder.query("BEGIN");
      // Замок — у ВЛАДЕЛЬЦА (`takeAdvisoryLockById`), то есть уровня ТРАНЗАКЦИИ: он умирает
      // вместе с транзакцией и утечь в пул не может.
      //
      // ⚠️ Прежде гейт держал СЕССИОННЫЙ замок (`pg_advisory_lock`) и отпускал его руками
      // (`pg_advisory_unlock`) — то есть ровно той формой, которую владелец объявляет
      // смертельной («замок уровня сессии… утечь в пул может», `lib/track-maintenance.ts`).
      // И ручного отпускания в ветке отказа не было вовсе: падение проверки — ровно тогда,
      // когда она ловит поломку, — возвращало соединение в пул с ЖИВЫМ замком. Плюс
      // соединение уходило в пул с ОТКРЫТОЙ транзакцией, и её унаследовал бы следующий
      // заёмщик пула.
      await takeAdvisoryLockById(holder, maint.TRIP_LOCK_CLASS, t.id);
      const running = maint.foldDueTrips(pool, afterFold).then(() => { finished = true; });
      await new Promise((r) => setTimeout(r, 300));
      eq(finished, false, "свёртка ждёт замок поездки — значит, он взят");

      // «Другой прогон» успел свернуть поездку первым: отмечаем свёртку и отпускаем замок.
      // Замок отпускает сам COMMIT — он уровня транзакции, отдельный `unlock` больше не нужен
      // и не нужен был: ручной отпуск не срабатывал в ветке отказа.
      await pool.query(`UPDATE track.trip SET rolled_at = now() WHERE id = $1`, [t.id]);
      await holder.query("COMMIT");
      await running;
    } finally {
      // Откат — ДО возврата соединения в пул: иначе следующий заёмщик получил бы чужую
      // открытую транзакцию (так же сделано в остальных блоках гейта).
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }

    const { rows: [logged] } = await pool.query(
      `SELECT count(*)::int n FROM track.erasure_log WHERE action = 'fold' AND target = $1`, [String(t.id)]);
    eq(logged.n, 0, "уже свёрнутая поездка не свёрнута повторно — запись в журнал одна");
    const { rows: [state] } = await pool.query(
      `SELECT folded_track FROM track.trip WHERE id = $1`, [t.id]);
    eq(state.folded_track, null, "и трасса не переписана второй раз");

    await pool.query(`DELETE FROM track.point WHERE trip_id = $1`, [t.id]);
    await pool.query(`DELETE FROM track.trip WHERE id = $1`, [t.id]);
  }

  // --- удаление по возрасту: инвариант «не уносить несвёрнутое»
  await pool.query(`UPDATE track.trip SET rolled_at = NULL WHERE id = $1`, [trip.id]);
  const wayLater = daysAfter(startedAt, 60);

  // Пустые партиции соседних недель уходят законно — инвариант защищает не «все партиции»,
  // а ту, в которой лежат точки несвёрнутой поездки. Проверяем именно её.
  const dropped1 = await maint.dropAgedPartitions(pool, wayLater);
  const { rows: [survived] } = await pool.query(
    `SELECT count(*)::int n FROM track.point WHERE day = $1 AND trip_id = $2`, [DAY, trip.id]);
  survived.n === N
    ? ok(`партиция несвёрнутой поездки уцелела (пустых соседних удалено ${dropped1.length})`)
    : fail(`сырьё несвёрнутой поездки удалено: осталось ${survived.n} из ${N}`);
  const { rows: [skip] } = await pool.query(
    `SELECT count(*)::int n FROM track.maintenance_run WHERE job='drop_partition' AND ok = false`);
  skip.n > 0 ? ok("отказ удаления записан в журнал прогонов (громко, а не тихо)") : fail("отказ удаления нигде не записан");

  await pool.query(`UPDATE track.trip SET rolled_at = now() WHERE id = $1`, [trip.id]);
  const dropped = await maint.dropAgedPartitions(pool, wayLater);
  dropped.length > 0 ? ok(`партиций удалено после свёртки: ${dropped.length}`) : fail("партиции не удалились и после свёртки");

  const { rows: [left] } = await pool.query(`SELECT count(*)::int n FROM track.point`);
  eq(left.n, 0, "сырых точек осталось");

  const { rows: [jr] } = await pool.query(
    `SELECT count(*)::int n FROM track.erasure_log WHERE action='drop_partition'`);
  jr.n > 0 ? ok("удаление записано в журнал уничтожения") : fail("журнал уничтожения пуст");

  // --- холодный слой по сроку
  eq(await maint.pruneFolded(pool, daysAfter(startedAt, 200)), 1, "свёрнутых трасс погашено по сроку");

  // --- холодный слой: свёрнутая поездка БЕЗ точек тоже уходит по сроку
  //
  // ⚠️ Прежде холодный слой узнавался по `folded_track IS NOT NULL` — то есть по наличию
  // свёрнутой трассы. Поездка, которой нечего сворачивать (ни одной точки: человек закрыл
  // запись, не отправив ни одной, либо все точки оказались поврежды), сворачивается пустой:
  // `rolled_at` поставлена, `folded_vertices = 0`, а `folded_track` — NULL. Такая поездка
  // для `pruneFolded` была НЕВИДИМОЙ, и её ключ поездки (`trip_key_wrapped`) оставался в
  // базе навсегда — то есть обещание «холодный слой живёт 6 месяцев» для неё не исполнялось
  // НИКОГДА, а не «иногда позже».
  //
  // Теперь холодный слой узнаётся по `rolled_at` — той же отметке, которую ставит свёртка, —
  // и поездка без трассы уходит по сроку вместе со всеми. Ключ при этом стирается РОВНО
  // один раз: повторный прогон не трогает уже стёртое и не пишет вторую строку в журнал.
  {
    const mkEmpty = async (install) => {
      const { rows: [t] } = await pool.query(
        `INSERT INTO track.trip (install_ref, lookup_id, started_at, day, trip_key_wrapped, key_epoch, state, ended_at)
         VALUES ($1,$2,$3,$4,'\\x'::bytea,$5,1,$3) RETURNING id`,
        [crypto.installRef(install), randomBytes(16), startedAt, DAY, epoch],
      );
      const key = crypto.newTripKey();
      await pool.query(`UPDATE track.trip SET trip_key_wrapped = $2 WHERE id = $1`,
        [t.id, crypto.wrapTripKey(key, t.id, epoch)]);
      return t.id;
    };

    const emptyId = await mkEmpty("install-без-точек");

    // Сворачиваем: поездка без точек сворачивается пустой — отметка есть, трассы нет.
    const foldedEmpty = await maint.foldDueTrips(pool, afterFold);
    eq(foldedEmpty.folded, 1, "поездка без точек свёрнута — пустой свёрткой");
    const { rows: [fe] } = await pool.query(
      `SELECT rolled_at, folded_track, folded_vertices, octet_length(trip_key_wrapped) AS keylen
         FROM track.trip WHERE id = $1`, [emptyId]);
    fe.rolled_at ? ok("отметка свёртки поставлена и на поездке без точек") : fail("поездка без точек не помечена свёрнутой");
    fe.folded_track === null ? ok("трассы нет — сворачивать было нечего") : fail("поездка без точек получила трассу");
    eq(fe.folded_vertices, 0, "вершин ноль — сворачивать было нечего");
    eq(fe.keylen > 0, true, "ключ поездки ещё жив: срок холодного слоя не наступил");

    // Поездка, которую НЕ удалось свернуть (сырьё ещё в партиции), ключа сохраняет:
    // без ключа сырьё не прочитать, а сырьё ещё не отслужило срок.
    const unfoldedId = await mkEmpty("install-несвёрнутая");

    const cold = daysAfter(startedAt, 200);
    eq(await maint.pruneFolded(pool, cold), 1, "поездка без точек погашена по сроку холодного слоя");
    const { rows: [ce] } = await pool.query(
      `SELECT octet_length(trip_key_wrapped) AS keylen, rolled_at FROM track.trip WHERE id = $1`, [emptyId]);
    eq(ce.keylen, 0, "ключ поездки без точек стёрт по сроку — обещание исполнено");
    ce.rolled_at ? ok("отметка свёртки на месте: срок отсчитывается от конца поездки") : fail("отметка свёртки пропала");
    const { rows: [cu] } = await pool.query(
      `SELECT octet_length(trip_key_wrapped) AS keylen FROM track.trip WHERE id = $1`, [unfoldedId]);
    eq(cu.keylen > 0, true, "ключ несвёрнутой поездки не тронут — её сырьё ещё нужно прочитать");

    // Повторный прогон не трогает стёртое и не пишет вторую строку в журнал уничтожения.
    eq(await maint.pruneFolded(pool, cold), 0, "повторный прогон холодного слоя ничего не трогает");
    const { rows: [pe] } = await pool.query(
      `SELECT count(*)::int n FROM track.erasure_log WHERE action = 'prune_folded' AND target = $1`,
      [String(emptyId)]);
    eq(pe.n, 1, "в журнале уничтожения одна строка — а не по одной на прогон");

    await pool.query(`DELETE FROM track.trip WHERE id = ANY($1)`, [[emptyId, unfoldedId]]);
  }

  // --- срок партиции: считается только там, где он вычислился
  //
  // Верхняя граница партиции читается регуляркой из `pg_get_expr`, и на границе, которую
  // регулярка не разобрала, она возвращает NULL. Прежде код считал `new Date("nullT…")` —
  // это Invalid Date, а сравнение Invalid Date с чем угодно даёт false, то есть «не пора».
  // Удаление при этом ПРОДОЛЖАЛОСЬ: партиция без прочитанной границы уходила в DROP
  // вместе с сырьём, которое ещё не отслужило срок.
  {
    const cutoff = new Date("2026-09-07T00:00:00Z");
    eq(maint.partitionAged("2026-08-31", cutoff), true, "партиция: граница до отсечки — пора удалять");
    eq(maint.partitionAged("2026-09-07", cutoff), true, "партиция: граница ровно на отсечке — пора");
    eq(maint.partitionAged("2026-09-14", cutoff), false, "партиция: граница после отсечки — не пора");
    eq(maint.partitionAged(null, cutoff), false, "партиция: граница не прочитана — не пора (и не удаляем)");
    eq(maint.partitionAged("не-дата", cutoff), false, "партиция: граница не разобралась — не пора");
    // ⚠️ Граница, прочитанная не в ISO, — тот же случай: «не пора», и сырьё не уходит.
    // Именно такую строку PostgreSQL отдаёт при `DateStyle = 'Postgres, MDY'`.
    eq(maint.partitionAged("12-14-2026", cutoff), false, "партиция: граница не в ISO — не пора (и не удаляем)");
  }

  // --- граница партиции: ОДИН экземпляр правила на оба потребителя
  //
  // ⚠️ Верхняя граница партиции читалась регуляркой из `pg_get_expr` ДВАЖДЫ в одном файле:
  // в «сколько суток осталось» (`partitionRunwayDays`) и в «удалять ли партицию по сроку»
  // (`dropAgedPartitions`). Копия в одном файле ничем не отличается от копии в двух, а правка
  // одной ничего не сказала бы другой: при смене PostgreSQL написание границы в
  // `pg_get_expr` может измениться, и одна копия продолжит читать NULL — то есть молча
  // решит, что «срок не вычислился». Теперь каталог и выражение написаны один раз
  // (`partitionBounds`), и оба потребителя берут один и тот же список.
  //
  // Проверка: запас партиций вперёд обязан совпадать с самой дальней границей из каталога.
  // Если правило снова разъедется, числа разойдутся.
  {
    const bounds = await maint.partitionBounds(pool);
    eq(bounds.length > 0, true, "каталог партиций прочитан");
    // ⚠️ Ожидание считается ОБЩИМ примитивом (`utcDayStartOf`, `lib/day.ts`), а не своей
    // копией разбора: гейт, который проверяет «один экземпляр правила», не должен держать
    // второй — иначе он проверяет свою копию, а не модуль.
    const starts = bounds
      .map((b) => (b.upper === null ? null : utcDayStartOf(b.upper)))
      .filter((d) => d !== null);
    const last = starts.length ? Math.max(...starts.map((d) => d.getTime())) : null;
    const expected = last === null ? 0 : daysSince(startedAt, new Date(last));
    eq(await maint.partitionRunwayDays(pool, startedAt), expected,
      "запас партиций и каталог границ — одно и то же правило");
    eq(bounds.every((b) => b.name.startsWith("point_")), true, "в каталоге только партиции точек");
  }

  // --- граница, написанная не в ISO: запас НЕ ПРОЧИТАН, а не NaN
  //
  // ⚠️ Это тот самый случай, который раньше гасил тревогу молча.
  //
  // PostgreSQL рисует границу партиции в написании ТЕКУЩЕЙ сессии (`DateStyle`): при
  // `DateStyle = 'Postgres, MDY'` та же граница приходит как `12-14-2026`, и
  // `new Date("12-14-2026T00:00:00Z")` — это Invalid Date, то есть `NaN`. А `NaN` в
  // сравнении всегда ложь: тревога «запас партиций на исходе» — единственное, что
  // предупреждает об остановке приёма точек, — МОЛЧА ГАСЛА, а в журнал уходило «запас
  // партиций NaN суток».
  //
  // Проверка на живой базе: та же сессия, только с другим `DateStyle`.
  {
    const client = await pool.connect();
    try {
      await client.query("SET datestyle = 'Postgres, MDY'");
      const badBounds = await maint.partitionBounds(client);
      eq(badBounds.length > 0, true, "каталог партиций прочитан (сессия с не-ISO DateStyle)");
      eq(
        badBounds.every((b) => b.upper !== null && !/^\d{4}-\d{2}-\d{2}$/.test(b.upper)),
        true,
        "при DateStyle = 'Postgres, MDY' граница приходит не в ISO — ровно тот случай, который раньше давал NaN",
      );
      const bad = await maint.partitionRunwayDays(client, startedAt);
      eq(bad, null, "запас партиций НЕ ПРОЧИТАН, когда граница не в ISO");
      eq(Number.isNaN(bad), false, "запас не NaN — иначе тревога «запас на исходе» молчала бы");
    } finally {
      await client.query("RESET datestyle");
      client.release();
    }
  }

  // --- ретеншн аккаунтов посетителей: 12 месяцев без входа (решение владельца 2026-09-03)
  //
  // Таблиц Payload у этой проверки нет: в CI она идёт против отдельной базы. А в базе
  // разработчика они есть и НАСТОЯЩИЕ — прогонять по ним удаление людей нельзя ни при
  // каких условиях. Поэтому `users` и `entries` поднимаются стендами в отдельной схеме:
  // запрос ретеншна обращается к ним без имени схемы, и `search_path` теневого пула
  // уводит его в стенды, а `public` остаётся нетронутым. Схемы `market` и `track` в
  // запросе названы явно и подмене не подлежат — они настоящие.
  //
  // Чего этот приём не ловит: расхождение имён колонок со схемой, которую строит Payload.
  // Стенд повторяет её вручную (`role`, `last_login_at`, `created_at`, `entries.owner_id`),
  // и если Payload однажды переименует колонку, проверка останется зелёной. Ловит она
  // другое, и ровно то, ради чего написана: три исключения из удаления.
  {
    const retention = await import("../lib/account-retention.ts");
    const { MARKET_DDL_UP, MARKET_DDL_DOWN } = await import("../lib/market-ddl.ts");
    const SH = "check_accounts";
    // Без `,public` в search_path намеренно: с ним провал подмены не заметен — запрос
    // молча ушёл бы в настоящую public.users базы разработчика. Схемы market и track в
    // ретеншне названы явно, now()/to_regclass живут в pg_catalog, так что одной теневой
    // схемы достаточно.
    const shadow = new pg.Pool({ connectionString: uri, options: `-c search_path=${SH}` });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${SH} CASCADE`);
      await pool.query(`CREATE SCHEMA ${SH}`);
      await pool.query(`
        CREATE TABLE ${SH}.users (
          id            integer PRIMARY KEY,
          role          text NOT NULL,
          oidc_sub      text,
          last_login_at timestamptz,
          created_at    timestamptz NOT NULL
        );
        CREATE TABLE ${SH}.entries (id integer PRIMARY KEY, owner_id integer);
      `);
      // Подмена состоялась? Без этой строки провал теневой схемы выглядел бы как успешный
      // прогон — по настоящим таблицам базы разработчика.
      const { rows: [shadowed] } = await shadow.query(
        `SELECT to_regclass('users') = to_regclass('${SH}.users') AS yes`);
      eq(shadowed.yes, true, "теневая схема подменила users");
      await pool.query(MARKET_DDL_DOWN);
      await pool.query(MARKET_DDL_UP);

      // ⚠️ Готовность ретеншна ошибку базы НЕ глотает — в отличие от обычной готовности
      // (`relationsReady`). Причина записана в самом модуле: чистка, которая при
      // недоступности своей схемы не пропускает прогон, а удаляет по неполному условию,
      // опаснее не работающей. Различие вынесено в общий модуль готовности схем, и
      // поэтому его надо держать гейтом — иначе «не глотает» останется только комментарием.
      eq(await retention.accountRetentionReady(pool), true, "ретеншн: схема market на месте — готовы");
      await pool.query(MARKET_DDL_DOWN);
      eq(await retention.accountRetentionReady(pool), false, "ретеншн: схемы нет — не готовы");
      {
        // А вот настоящая ошибка базы — не «не готовы», а отказ: исключение доходит наружу.
        let threw = false;
        try {
          await retention.accountRetentionReady({
            query: async () => { throw new Error("база упала"); },
          });
        } catch { threw = true; }
        eq(threw, true, "ретеншн: сбой базы не глотается — прогон не идёт по неполному условию");
      }
      await pool.query(MARKET_DDL_UP);

      // ⚠️ Гейт готовности обязан покрывать ВСЁ, что процедура уборки трогает, — а она
      // трогает три таблицы: `market.claim`, `market.request` и `track.share`. Прежде
      // гейт знал только про первые две: на развёртывании, где схема `track` ещё не
      // применена, он отвечал «готовы», прогон шёл, аккаунты удалялись — а уборка падала
      // на третьем запросе, откатывалась ЦЕЛИКОМ, и в журнал уничтожения не попадала ни
      // одна строка. Журнал этот — доказательство исполнения срока, и молчание в нём
      // хуже пропуска.
      //
      // Проверка — переименованием таблицы: `to_regclass` перестаёт её находить, гейт
      // обязан ответить «не готовы», а после возврата имени — снова «готовы».
      await pool.query(`ALTER TABLE track.share RENAME TO share_tmp`);
      eq(await retention.accountRetentionReady(pool), false, "ретеншн: без track.share — не готовы");
      await pool.query(`ALTER TABLE track.share_tmp RENAME TO share`);
      eq(await retention.accountRetentionReady(pool), true, "ретеншн: track.share на месте — готовы");

      const long = daysBefore(new Date(), 400);  // заведомо больше 12 месяцев
      const near = daysBefore(new Date(), 45);   // больше месяца, меньше года
      await shadow.query(
        `INSERT INTO users (id, role, oidc_sub, last_login_at, created_at) VALUES
           (1,'superadmin',NULL,$1,$1), (2,'user','sub-2',$2,$1), (3,'user','sub-3',$1,$1),
           (4,'user','sub-4',$1,$1), (5,'user','sub-5',$1,$1), (6,'user','sub-6',NULL,$1),
           (7,'user','sub-7',$1,$1), (8,'user',NULL,$1,$1)`,
        [long, near],
      );
      await shadow.query(`INSERT INTO entries (id, owner_id) VALUES (10, 4), (11, NULL)`);
      await pool.query(
        `INSERT INTO market.claim (entry_id, user_id, status) VALUES (10,5,0), (11,7,2)`,
      );
      const { rows: [req] } = await pool.query(
        `INSERT INTO market.request (entry_id, customer_user_id, address, phone)
         VALUES (11, 3, 'ул. Прибрежная, 5', '+79120000000') RETURNING id`,
      );

      const stub = {
        deleted: [],
        async delete({ id }) {
          this.deleted.push(id);
          await shadow.query(`DELETE FROM users WHERE id = $1`, [id]);
        },
      };
      const r = await retention.pruneVisitorAccounts(stub, shadow);

      eq(r.deleted, 3, "удалено просроченных аккаунтов посетителей");
      eq(r.keptInUse, 2, "оставлено используемых (владелец карточки и заявитель)");
      eq(r.failed, 0, "отказов удаления не было");
      eq(stub.deleted.sort((a, b) => a - b).join(","), "3,6,7", "удалены именно они");
      const left = await shadow.query(`SELECT id FROM users ORDER BY id`);
      eq(left.rows.map((x) => x.id).join(","), "1,2,4,5,8",
        "остались персонал, свежий, владелец, заявитель и парольный без oidc_sub");

      // Журнал: не «сколько строк», а «про кого и на каком основании» — иначе проверка
      // зелена и при записи про чужих людей.
      const jr = await pool.query(
        `SELECT target, basis, detail FROM track.erasure_log
          WHERE action='delete_visitor_account' ORDER BY id`);
      eq(jr.rows.map((x) => x.target).join(","), "3,6,7", "в журнале записаны именно удалённые");
      eq(jr.rows.every((x) => x.basis === `retention_${limits.ACCOUNT_RETENTION_MONTHS}m`), true,
        "основание у всех — срок владельца");
      eq(jr.rows.every((x) => x.detail?.role === "user"
        && x.detail?.basis === `retention_${limits.ACCOUNT_RETENTION_MONTHS}m`), true,
        "в журнале записано основание, а не пустота");
      const { rows: [leak] } = await pool.query(
        `SELECT count(*)::int n FROM track.erasure_log
          WHERE action='delete_visitor_account'
            AND (detail::text ILIKE '%name%' OR detail::text ILIKE '%sub%')`);
      eq(leak.n, 0, "журнал не хранит того, срок чего вышел");

      const { rows: [cl] } = await pool.query(`SELECT count(*)::int n FROM market.claim`);
      eq(cl.n, 1, "заявка удалённого убрана, заявка живого осталась");
      const { rows: [rqn] } = await pool.query(`SELECT count(*)::int n FROM market.request`);
      eq(rqn.n, 1, "сам вызов остался бизнесу");
      const { rows: [rq] } = await pool.query(
        `SELECT customer_user_id FROM market.request WHERE id = $1`, [req.id]);
      eq(rq.customer_user_id, null, "вызов отвязан от удалённого");

      const again = await retention.pruneVisitorAccounts(stub, shadow);
      eq(again.deleted, 0, "повторный прогон идемпотентен");

      // Срок — не декорация: сузим его так, чтобы под него попал и «свежий» (45 суток).
      const wide = await retention.pruneVisitorAccounts(stub, shadow, 1);
      eq(wide.deleted, 1, "при сроке в месяц удаляется и свежий посетитель");
      const { rows: [adm] } = await pool.query(
        `SELECT count(*)::int n FROM ${SH}.users WHERE role='superadmin'`);
      eq(adm.n, 1, "персонал не удаляется ни при каком сроке");
      const { rows: [nosub] } = await pool.query(
        `SELECT count(*)::int n FROM ${SH}.users WHERE id = 8`);
      eq(nosub.n, 1, "посетитель без oidc_sub не удаляется: его вход мы не измеряем");

      // Срок 0 означал бы «удалить всех» — такой аргумент всегда опечатка.
      let threw = false;
      try { await retention.pruneVisitorAccounts(stub, shadow, 0); } catch { threw = true; }
      eq(threw, true, "нулевой срок отвергнут, а не исполнен");

      // --- перепроверка вплотную к удалению: три охраны, каждая на своём кандидате
      //
      // Без этого блока stillExpired не проверен ничем: в основном сценарии он повторяет
      // условие, по которому кандидат уже отобран, и провалиться не может. Гонку
      // подсовываем заглушкой — она успевает изменить базу между перепроверками.
      for (const [n, sql, why] of [
        [21, `UPDATE users SET last_login_at = now() WHERE id = 21`, "успел войти"],
        [22, `INSERT INTO entries (id, owner_id) VALUES (12, 22)`, "успел стать владельцем"],
        [23, `INSERT INTO market.claim (entry_id, user_id, status) VALUES (13, 23, 0)`, "успел подать заявку"],
      ]) {
        await shadow.query(
          `INSERT INTO users (id, role, oidc_sub, last_login_at, created_at)
           VALUES (20,'user','sub-20',$1,$1), ($2,'user',$3,$1,$1)`,
          [long, n, `sub-${n}`],
        );
        const racer = {
          deleted: [],
          async delete({ id }) {
            this.deleted.push(id);
            // Пока удаляем первого, второй «оживает» — ровно то окно, ради которого
            // перепроверка и написана.
            if (id === 20) await (sql.includes("market.") ? pool : shadow).query(sql);
            await shadow.query(`DELETE FROM users WHERE id = $1`, [id]);
          },
        };
        const race = await retention.pruneVisitorAccounts(racer, shadow);
        eq(race.deleted, 1, `гонка: удалён только первый (второй ${why})`);
        // 2 — владелец и заявитель из основного сценария, они никуда не делись; +1 — тот,
        // кто ожил между выборкой и удалением.
        eq(race.keptInUse, 3, `гонка: второй сохранён (${why})`);
        const { rows: [alive] } = await shadow.query(`SELECT count(*)::int n FROM users WHERE id = $1`, [n]);
        eq(alive.n, 1, `гонка: аккаунт ${n} цел`);
        await shadow.query(`DELETE FROM users WHERE id = $1`, [n]);
        await shadow.query(`DELETE FROM entries WHERE id = 12`);
        await pool.query(`DELETE FROM market.claim WHERE user_id = $1`, [n]);
      }

      // --- один битый аккаунт не должен останавливать очередь
      //
      // ⚠️ Это главное утверждение темы. Правило «один битый не должен останавливать
      // очередь» было выполнено для половины шагов: удаление ошибку перехватывало, считало
      // её и шло дальше, а перепроверка «аккаунт всё ещё просрочен» (`stillExpired`) бросала
      // наружу — и прогон падал ЦЕЛИКОМ. Кандидаты отбираются по `ORDER BY id`, то есть
      // битый аккаунт остаётся первым навсегда, и ВСЕ остальные просроченные аккаунты не
      // удалялись НИКОГДА — при внешне работающем регламенте и при обещании владельцу
      // «аккаунт, в который не входили 12 месяцев, удаляется».
      //
      // Битый аккаунт устраиваем настоящей ошибкой базы НА ПЕРЕПРОВЕРКЕ — той самой
      // строке, где раньше исключение выходило наружу. Подмена — на уровне соединения:
      // всё остальное (выборка кандидатов, удаление, уборка ссылок) идёт в теневую схему
      // как обычно.
      {
        await shadow.query(
          `INSERT INTO users (id, role, oidc_sub, last_login_at, created_at)
           VALUES (40,'user','sub-40',$1,$1), (41,'user','sub-41',$1,$1)`, [long]);
        const broken = 40;
        const flaky = {
          query: (sql, params) => shadow.query(sql, params),
          async connect() {
            const c = await shadow.connect();
            return {
              async query(sql, params) {
                if (String(sql).includes("FOR UPDATE SKIP LOCKED") && params?.[0] === broken) {
                  throw new Error("перепроверка не прошла: база отказала");
                }
                return c.query(sql, params);
              },
              release() { c.release(); },
            };
          },
        };
        const removed = [];
        const logged = [];
        let threw = false;
        let r = null;
        try {
          r = await retention.pruneVisitorAccounts(
            {
              async delete({ id }) {
                removed.push(id);
                await shadow.query(`DELETE FROM users WHERE id = $1`, [id]);
              },
            },
            flaky,
            limits.ACCOUNT_RETENTION_MONTHS,
            (m) => logged.push(m),
          );
        } catch { threw = true; }
        eq(threw, false, "битый аккаунт не оборвал прогон — очередь дошла до конца");
        if (r) {
          eq(r.failed, 1, "битый аккаунт посчитан отказом");
          eq(r.deleted, 1, "остальные просроченные аккаунты удалены");
          eq(removed.join(","), "41", "удалён второй, а битый — нет");
          const { rows: [alive] } = await shadow.query(`SELECT count(*)::int n FROM users WHERE id = 40`);
          eq(alive.n, 1, "битый аккаунт остался в базе — его не удаляли");
          eq(logged.some((m) => m.includes("40")), true,
            "об отказе сказано громко, с номером аккаунта");
        }
        await shadow.query(`DELETE FROM users WHERE id IN (40,41)`);
      }

      // --- срок заявки на владение: 30 дней (решение владельца 2026-09-03)
      //
      // Исключение из ретеншна не может быть бессрочным, иначе оно отменяет сам срок.
      {
        const market = await import("../lib/market.ts");
        const stale = daysBefore(new Date(), limits.CLAIM_GRACE_DAYS + 5);

        // (а) Механика гашения — на пользователе 2, который под срок ретеншна не подпадает,
        // чтобы проверка гашения не зависела от удаления аккаунтов.
        await pool.query(
          `INSERT INTO market.claim (entry_id, user_id, at) VALUES (14,2,$1), (15,2,now())`,
          [stale],
        );
        eq(await market.expireStaleClaims(pool), 1, "просроченная заявка погашена");
        const { rows: [st] } = await pool.query(`SELECT status FROM market.claim WHERE entry_id = 14`);
        eq(st.status, 3, "статус истёкшей — 3, а не 2: отказа персонал не выносил");
        const { rows: [fresh] } = await pool.query(`SELECT status FROM market.claim WHERE entry_id = 15`);
        eq(fresh.status, 0, "свежая заявка не тронута");
        eq(await market.expireStaleClaims(pool), 0, "повторное гашение идемпотентно");

        // Истёкшую можно подать заново — иначе UNIQUE (entry_id, user_id) запирал бы
        // человека навсегда из-за того, что персонал не дошёл до звонка.
        eq((await market.createClaim(14, 2)).state, "created", "истёкшую заявку можно подать заново");
        eq((await market.createClaim(14, 2)).status, 0, "переоткрытая заявка ждёт звонка");
        eq((await market.myClaims(2)).get(14), 0, "заявка снова ждёт звонка");
        await pool.query(`UPDATE market.claim SET status = 2 WHERE entry_id = 14`);
        // ⚠️ ГЛАВНОЕ утверждение находки (промт КАРМАНА #1104). Отклонённую заявку кнопка
        // не переоткрывает — и сервер обязан сказать, что она ОТКЛОНЕНА, а не «отправлена».
        // Прежде он отвечал «exists», а клиент рисовал по ЛЮБОМУ ответу «заявка отправлена —
        // мы позвоним подтвердить»: человек, чью заявку отклонили, ждал звонка, которого
        // не будет. На СТАРОЙ реализации это утверждение падает: статуса в ответе нет вовсе.
        eq((await market.createClaim(14, 2)).state, "exists", "отклонённую заявку кнопкой не переоткрыть");
        eq((await market.createClaim(14, 2)).status, 2, "отклонённая заявка осталась отклонённой — клиент рисует отказ, а не «отправлена»");
        // То же для подтверждённой: заявку подтвердили, карточка у человека уже его.
        await pool.query(`UPDATE market.claim SET status = 1 WHERE entry_id = 14`);
        eq((await market.createClaim(14, 2)).status, 1, "подтверждённая заявка осталась подтверждённой");
        await pool.query(`DELETE FROM market.claim WHERE user_id = 2`);

        // (б) Возраст заявки снимает защиту ДО гашения: предикат смотрит на дату, а не
        // только на статус, — иначе между часовыми прогонами защита была бы вечной.
        await shadow.query(
          `INSERT INTO users (id, role, oidc_sub, last_login_at, created_at)
           VALUES (30,'user','sub-30',$1,$1), (31,'user','sub-31',$1,$1)`, [long]);
        await pool.query(
          `INSERT INTO market.claim (entry_id, user_id, at) VALUES (14,30,$1), (15,31,now())`,
          [stale],
        );
        await retention.pruneVisitorAccounts(
          { async delete({ id }) { await shadow.query(`DELETE FROM users WHERE id=$1`, [id]); } },
          shadow,
        );
        const { rows: [g30] } = await shadow.query(`SELECT count(*)::int n FROM users WHERE id = 30`);
        eq(g30.n, 0, "просроченная заявка не защищает аккаунт и до её гашения");
        const { rows: [g31] } = await shadow.query(`SELECT count(*)::int n FROM users WHERE id = 31`);
        eq(g31.n, 1, "свежая заявка аккаунт защищает");

        await pool.query(`DELETE FROM market.claim`);
        await shadow.query(`DELETE FROM users WHERE id IN (30,31)`);
      }

      // --- удаление по просьбе человека: тот же путь, другое основание
      {
        await shadow.query(
          `INSERT INTO users (id, role, oidc_sub, last_login_at, created_at)
           VALUES (40,'user','sub-40',now(),now()), (41,'user','sub-41',now(),now())`);
        await shadow.query(`INSERT INTO entries (id, owner_id) VALUES (16, 41)`);
        await pool.query(`INSERT INTO market.claim (entry_id, user_id) VALUES (17, 40)`);

        eq(await retention.ownsEntries(shadow, 41), true, "владелец карточки распознан");
        eq(await retention.ownsEntries(shadow, 40), false, "не владелец — не владелец");

        const stub2 = { async delete({ id }) { await shadow.query(`DELETE FROM users WHERE id=$1`, [id]); } };
        await retention.eraseUser(stub2, shadow, 40, "request");
        const { rows: [gone] } = await shadow.query(`SELECT count(*)::int n FROM users WHERE id = 40`);
        eq(gone.n, 0, "аккаунт удалён по просьбе");
        const { rows: [cl40] } = await pool.query(
          `SELECT count(*)::int n FROM market.claim WHERE user_id = 40`);
        eq(cl40.n, 0, "заявки удалённого убраны и на этом пути");
        const { rows: [jb] } = await pool.query(
          `SELECT basis, detail FROM track.erasure_log
            WHERE action='delete_visitor_account' AND target='40'`);
        eq(jb.basis, "request", "в журнале основание «просьба», а не срок");
        eq(jb.detail?.role, "user", "и роль записана");

        // Удаление из админки приходит в ту же реализацию — только основанием и ролью.
        // Проверяем её напрямую: хук коллекции поверх неё это три строки склейки, а вся
        // логика уборки живёт здесь.
        await shadow.query(
          `INSERT INTO users (id, role, oidc_sub, last_login_at, created_at)
           VALUES (42,'superadmin',NULL,now(),now())`);
        await pool.query(`INSERT INTO market.claim (entry_id, user_id) VALUES (18, 42)`);
        await shadow.query(`DELETE FROM users WHERE id = 42`);   // как это сделала бы админка
        eq(await retention.recordUserErasure(shadow, 42, "admin", "superadmin"), true,
          "уборка после удаления из админки прошла");
        const { rows: [cl42] } = await pool.query(
          `SELECT count(*)::int n FROM market.claim WHERE user_id = 42`);
        eq(cl42.n, 0, "ссылки сотрудника тоже убраны");
        const { rows: [js] } = await pool.query(
          `SELECT action, basis FROM track.erasure_log WHERE target='42'`);
        eq(js.action, "delete_staff_account", "у сотрудника своё действие в журнале");
        eq(js.basis, "admin", "и основание «админка»");

        await shadow.query(`DELETE FROM users WHERE id = 41`);
        await shadow.query(`DELETE FROM entries WHERE id = 16`);
      }
    } finally {
      await shadow.end().catch(() => {});
      await pool.query(MARKET_DDL_DOWN).catch(() => {});
      await pool.query(`DROP SCHEMA IF EXISTS ${SH} CASCADE`).catch(() => {});
    }
  }
} finally {
  // Схемы пересоздаются пустыми, а не сносятся: миграции в payload_migrations помечены
  // применёнными, и база разработчика без схемы разошлась бы со своим же журналом миграций.
  //
  // `market` и `crowd` попали сюда не сразу: разделы выше сносят их своим же DOWN, и до
  // 2026-09-03 проверка оставляла базу разработчика без них. Замечено, когда сквозная
  // проверка кнопки удаления упала на «отношение market.claim не существует» — то есть
  // грабля успела сработать на живом человеке, прежде чем её починили.
  await pool.query(`DROP SCHEMA IF EXISTS track CASCADE`).catch(() => {});
  await pool.query(TRACK_DDL_ALL).catch(() => {});
  const ddl = await import("../lib/market-ddl.ts").catch(() => null);
  if (ddl) {
    await pool.query(ddl.MARKET_DDL_UP).catch(() => {});
    await pool.query(ddl.RATINGS_DDL_UP).catch(() => {});
    // Очередь новых номеров (2026-09-10) — тоже в схеме market и тоже после неё.
    await pool.query(ddl.ENTRY_EDIT_DDL_UP).catch(() => {});
    // Комментарии (2026-09-10) — в той же схеме и тоже после неё.
    await pool.query(ddl.COMMENTS_DDL_UP).catch(() => {});
  }
  const crowdDdl = await import("../lib/crowd-ddl.ts").catch(() => null);
  if (crowdDdl) {
    await pool.query(crowdDdl.CROWD_DDL_UP).catch(() => {});
    // Строго ПОСЛЕ схемы: KARMA_DDL_UP её не создаёт (см. раздел кармы выше).
    await pool.query(crowdDdl.KARMA_DDL_UP).catch(() => {});
  }
  await pool.end();
  console.log("схемы track, market и crowd очищены и пересозданы пустыми");
}

if (failed > 0) {
  console.error(`\nпровалено проверок: ${failed}`);
  process.exit(1);
}
console.log("\nсхема трасс проверена целиком");
