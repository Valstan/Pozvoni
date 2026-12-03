"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import ShareTripPanel from "@/components/ShareTripPanel";
import { installId } from "@/lib/install-id";
import {
  closeSegment,
  decide,
  isMoving,
  newSamplerState,
  toApiPoint,
  type Fix,
  type SamplerState,
} from "@/lib/track-sampling";
import {
  IDLE,
  answerStillHere,
  idleClear,
  idleReset,
  idleTick,
  newIdleState,
  type IdleState,
} from "@/lib/track-idle";
import {
  browserStore,
  clearSession,
  createQueueRunner,
  deliverThenClose,
  isPermanentFailure,
  loadQueue,
  loadSession,
  saveQueue,
  saveSession,
  ServerRefusal,
  type Delivery,
  type Failure,
  type QueuedPoint,
  type QueueRunner,
  type TripSession,
} from "@/lib/track-client";

// Клиент записи поездки — M0.A §2.1 (политика записи) и §2.5 (батарея).
//
// Запись только на переднем плане: это решение владельца 2026-07-23, и оно не «ограничение
// браузера», а свойство продукта. Скрытой слежки не бывает по построению.
//
// Само решение «писать эту точку или нет» живёт в lib/track-sampling.ts и проверяется
// детерминированными сценариями (npm run check:sampling). Здесь — только браузерная обвязка:
// разрешения, Wake Lock, очередь досылки и честное состояние на экране.

type Phase = "idle" | "recording" | "paused" | "finished";

/** Сессия поездки на устройстве — общее правило (`lib/track-client.ts`). */
type Session = TripSession;
/** Точка в очереди на отправку — общее правило (`lib/track-client.ts`). */
type Queued = QueuedPoint;

/** Отправляем накопленное не чаще этого — пачками, а не по точке. */
const FLUSH_MS = 15_000;
/** ...и не реже, чем накопится столько точек. */
const FLUSH_POINTS = 25;

/**
 * Что сказать человеку о неполной доставке точек.
 *
 * ⚠️ Три исхода — и слова для них разные, потому что люди должны понимать разное.
 *
 * «Нет связи» — беда ВРЕМЕННАЯ: те же точки уйдут, как только сеть вернётся, и клиент
 * продолжает пробовать сам. Такое состояние штатное (M0.A §2.1), пугать им не надо.
 *
 * «Сервер сбойнул» — тоже временная беда, но называть её «нет связи» нельзя: связи была,
 * а сервер ответил ошибкой. Точки остаются в очереди, клиент пробует снова.
 *
 * «Сервер не принял» — беда ПОСТОЯННАЯ: сервер понял запрос и отказал (поездка закрыта,
 * поездки нет, запись выключена, точка негодна). Те же точки, отправленные снова, будут
 * отвергнуты снова, и обещать, что они «уйдут сами», нельзя — обещание было бы ложью, а
 * очередь в хранилище росла бы без предела. Человеку сказано, что делать: поездку закрыть.
 */
function deliveryProblem(failure: Failure | null): string | null {
  if (!failure) return null;
  if (failure.kind === "offline") return "нет связи — точки копятся и уйдут сами";
  if (failure.kind === "server-error") {
    return (
      "сервер ответил ошибкой" +
      (failure.reason ? `: ${failure.reason}` : "") +
      " — точки копятся, попробуем снова"
    );
  }
  return (
    "сервер не принял точки" +
    (failure.reason ? `: ${failure.reason}` : "") +
    " — сами они не уйдут, поездку лучше закрыть"
  );
}

/**
 * Что сказать человеку, когда поездка закрыта, а точки ушли не все.
 *
 * ⚠️ Здесь слова другие, чем при неполной доставке на живую: поездка ЗАКРЫТА, уйти точкам
 * больше некуда, и обещать «уйдут сами» было бы обещанием, которого не будет. Сказать
 * «эти точки потеряны» — правда, и её человек должен услышать.
 *
 * ⚠️ Но называть причину «нет связи» можно только когда связи действительно не было:
 * при отказе сервера человек должен знать, что отказ был, — иначе он будет думать, что
 * запись сорвалась из-за сети, и поедет проверять телефон вместо того, чтобы закрыть
 * поездку.
 */
function lostPointsProblem(failure: Failure | null): string {
  const why =
    !failure || failure.kind === "offline"
      ? "нет связи"
      : failure.kind === "server-error"
        ? "сервер ответил ошибкой"
        : "сервер точки не принял";
  const reason = failure && failure.reason ? `: ${failure.reason}` : "";
  return `точки не все ушли: ${why}${reason} — поездка закрыта, эти точки потеряны`;
}

/**
 * Что сказать человеку, когда поездку закрыть не вышло.
 *
 * ⚠️ Про точки — ПО ФАКТУ, а не «как получилось». Раньше строка начиналась с «точки ушли»,
 * и это была ложь: закрытие могло не дойти из-за обрыва связи, а тогда точки остались в
 * очереди и НЕ ушли. Человек читал «точки ушли» и верил, что маршрут записан, — а в базе
 * его не было (или был неполным). Итог доставки приходит отдельным словом, и здесь оно
 * говорится прямо: ушли все или нет.
 *
 * ⚠️ Повтор советуется НЕ ВСЕГДА. Отказ сервера — навсегда: сервер эти данные не примет
 * больше никогда, и «попробуйте закрыть поездку ещё раз» — совет бессмысленный. Признак
 * общий (`isPermanentFailure`, `lib/track-client.ts`): пока он был выведен из порядка
 * веток в соседнем сообщении, здесь о нём забыли, и человек получал совет, который не
 * мог сработать.
 */
function closeProblem(closeFailure: Failure | null, delivery: Delivery): string {
  const points = delivery.complete ? "точки ушли" : "точки не все ушли";
  const reason = closeFailure?.reason ? ` (${closeFailure.reason})` : "";
  if (isPermanentFailure(closeFailure)) {
    return (
      `${points}, но закрыть поездку не вышло: сервер отказал${reason}. Повтор не поможет — ` +
      "этот запрос сервер больше не примет."
    );
  }
  if (closeFailure && closeFailure.kind === "server-error") {
    return (
      `${points}, но закрыть поездку не вышло: сервер ответил ошибкой${reason}. ` +
      "Попробуйте закрыть поездку ещё раз."
    );
  }
  return (
    `${points}, но закрыть поездку не вышло: связь оборвалась. Поездка осталась открытой — ` +
    "сервер закроет её через шесть часов и откроет маршрут контакту. Закройте поездку ещё раз."
  );
}

/**
 * Что сказать человеку, когда ответ «я здесь» не дошёл до сервера.
 *
 * ⚠️ Молчать об этом нельзя: пока сервер не знает, что человек на месте, его лестница
 * «мёртвой руки» считает молчание своей жизнью — 20 минут без точек поднимают тревогу, а
 * ещё 10 минут ОТКРЫВАЮТ маршрут доверенному контакту (`docs/SHARING.md`). То есть человек,
 * нажавший «я здесь», увидел бы «вопрос снят», а его маршрут всё равно раскрыли бы.
 *
 * ⚠️ Различаются два вида отказа, как и везде в поездочном контуре: сервер ответил и
 * отказал (у него есть причина) — и ответа не было вовсе (обрыв связи).
 */
function stillHereProblem(failure: unknown): string {
  if (failure instanceof ServerRefusal) {
    return `сервер не принял ответ: ${failure.reason || "попробуйте ещё раз"}`;
  }
  return "нет связи — сервер не узнал, что вы здесь; нажмите ещё раз";
}

// Лестница «человек забыл выключить запись» — это НЕ удобство, а половина «мёртвой руки».
//
// Мировая практика трекеров (Strava, Runkeeper, Garmin, водительские приложения) сводится к
// трём шагам: автопауза на околонулевой скорости через минуты, напоминание через десяток
// минут, автозавершение через полчаса-час. Числа ниже в этом коридоре и намеренно ближе к
// его нижней границе: у нас продукт безопасности, и висящая «активная поездка», про которую
// все забыли, обесценивает саму идею — доверенный контакт видит запись там, где давно ничего
// не происходит.
//
// ⚠️ Сами пороги и вся лестница — общее правило (`lib/track-idle.ts`). Здесь только браузерная
// обвязка: когда человек едет, когда он ответил «я здесь» и что показать на экране.
//
// ⚠️ Неподвижность и молчание означают ЛИБО «забыл выключить», ЛИБО «что-то случилось», и
// различить их нельзя ничем, кроме вопроса самому человеку. Поэтому напоминания — это не
// удобство, а дискриминатор: ответил — забыл; не ответил трижды — повод для тревоги, и
// завершение помечается `idle`.

export default function TripRecorder({ loginHref }: { loginHref: string }) {
  // Компонент грузится только в браузере (ssr: false на странице), поэтому localStorage
  // читается при инициализации состояния, а не эффектом: эффект дал бы лишний рендер и
  // мигание пустого поля, а правило react-hooks/set-state-in-effect право по существу.
  const [phase, setPhase] = useState<Phase>(() => (loadSession(browserStore()) ? "paused" : "idle"));
  const [error, setError] = useState<string | null>(null);
  /**
   * Доставка точек — ОТДЕЛЬНАЯ строка от общей ошибки.
   *
   * ⚠️ Почему отдельная. Строка ошибки была одна на ВСЕ причины, и доставка обнуляла её
   * целиком (`setError(delivery.complete ? null : …)`). А носила она в том числе
   * предупреждение «экран может погаснуть сам — тогда запись прервётся» — то есть ровно
   * то, что человеку сказать НУЖНО, и что относится к другой причине. Предупреждение
   * жило до ближайшей успешной доставки, то есть до пятнадцати секунд после старта, — а
   * риск оставался до конца поездки. И наоборот: обрыв связи в доставке стирал всё, что
   * человеку сказать о старте или о геолокации.
   *
   * Теперь у доставки своя строка, и успешная доставка обнуляет только её.
   */
  const [deliveryNote, setDeliveryNote] = useState<string | null>(null);
  const [needLogin, setNeedLogin] = useState(false);
  /**
   * Старт идёт — кнопка заблокирована. Без этого двойное нажатие на медленной сети
   * создаёт ДВЕ поездки: вторая становится текущей, первая осиротевает и закрывается
   * серверным автозакрытием только через шесть часов, всё это время числясь активной.
   */
  const [starting, setStarting] = useState(false);
  const [recorded, setRecorded] = useState(0);
  const [queued, setQueued] = useState(() => loadQueue(browserStore()).length);
  /** Сколько напоминаний «вы ещё пишете?» уже показано без ответа. */
  const [nagCount, setNagCount] = useState(0);
  /**
   * Ответ «я здесь» не дошёл до сервера — сказать об этом отдельно от общей строки ошибки:
   * общая строка может нести другое (экран погас, закрытие не дошло), а здесь — ровно одно:
   * сервер не услышал человека, и вопрос «вы ещё записываете?» остаётся.
   */
  const [stillHereNote, setStillHereNote] = useState<string | null>(null);
  /** Поездку закрыл таймер, а не человек — это надо сказать прямо, а не молча закрыть. */
  const [autoFinished, setAutoFinished] = useState(false);
  const [lastFixAgoS, setLastFixAgoS] = useState<number | null>(null);
  const [stillMin, setStillMin] = useState(0);
  const [accuracyM, setAccuracyM] = useState<number | null>(null);
  /**
   * Зеркало `session` для рендера: панель «поделиться» — часть разметки, а читать ref во
   * время рендера нельзя. Меняется вместе с session в start/finish.
   */
  const [activeTrip, setActiveTrip] = useState<Session | null>(() => loadSession(browserStore()));
  /** Последняя завершённая поездка — ссылки на неё работают и после конца (M0.A §6.4). */
  const [lastTrip, setLastTrip] = useState<Session | null>(null);

  // Восстановление из хранилища читается ровно один раз ленивым инициализатором состояния,
  // а ссылки заводятся уже этим значением. Так нет ни setState в эффекте, ни правки ref
  // во время рендера — оба правила линтера правы по существу.
  const [restored] = useState(() => ({
    session: loadSession(browserStore()),
    queue: loadQueue(browserStore()),
  }));

  const sampler = useRef<SamplerState>(newSamplerState());
  // Незавершённая сессия после перезагрузки не возобновляет запись молча — но и не
  // теряется: точки в очереди досылаются, а поездка помечена прерванной, и следующий фикс
  // станет началом нового сегмента.
  const session = useRef<Session | null>(restored.session);
  const queue = useRef<Queued[]>(restored.queue);
  const watchId = useRef<number | null>(null);
  const wakeLock = useRef<WakeLockSentinel | null>(null);
  const lastFixAt = useRef<number | null>(null);
  /**
   * Отправитель очереди — на поездку, а не на компонент: у каждой поездки свой ключ
   * записи, и отправитель прошлой поездки нельзя направить в новую.
   *
   * ⚠️ Правило доставки — в `lib/track-client.ts` (`createQueueRunner`): пачки идут по
   * одной, следующая ждёт предыдущую, и отправленные точки снимаются с очереди на месте.
   * Здесь живёт только привязка отправителя к поездке.
   */
  const runner = useRef<{ tripId: number; run: QueueRunner } | null>(null);
  /**
   * Часы неподвижности — общее правило (`lib/track-idle.ts`).
   *
   * ⚠️ Раньше это были три отдельных `useRef` прямо здесь, и из-за этого две беды.
   *
   * Первая: правило «когда спросить человека» было написано в трёх местах сразу (с какого
   * момента стоим, когда спросили, сколько раз спросили) плюс числа порогов — то есть
   * правка одной половины ничего не сказала бы остальным, а само правило нельзя было
   * проверить: состояние жило в React, и сценарий «человек стоит, а приложение молчит» был
   * виден только глазами на живом прогоне.
   *
   * Вторая, и она дороже: часы не переживали разрыв записи. Поездка переживает перезагрузку
   * страницы (сессия лежит в хранилище), а после перезагрузки отсчёт был пуст — и лестница
   * не срабатывала НИКОГДА, до первого зафиксированного движения. Подробнее — у `resume`.
   */
  const idle = useRef<IdleState>(newIdleState());

  // Возраст последнего фикса — то самое «явное состояние записи» (M0.A §2.1): человек
  // должен видеть, что запись идёт, а не догадываться.
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      setLastFixAgoS(lastFixAt.current === null ? null : Math.round((now - lastFixAt.current) / 1000));
      // Считается здесь, а не в рендере: и `Date.now()`, и чтение ссылки во время рендера —
      // нечистые операции, и правило линтера про это право по существу.
      setStillMin(
        idle.current.stillSince === null
          ? 0
          : Math.floor((now - idle.current.stillSince) / 60_000),
      );
    }, 1000);
    return () => clearInterval(t);
  }, []);

  // Вводить нечего: право записи даёт обычная сессия приложения (cookie), та же, что и в
  // админке. Секрета, который надо где-то прочитать и куда-то ввести, больше нет — а
  // значит, нечему и утекать.
  //
  // ⚠️ Отказ сервера — ОТДЕЛЬНЫЙ исход, а не «любая ошибка». Сервер ответил и не принял
  // (поездка закрыта, поездки нет, запись выключена) — это не то же, что оборвавшаяся
  // связь, и различие решается здесь, один раз: дальше его несёт `ServerRefusal`.
  //
  // ⚠️ Причина отказа живёт в ТЕЛЕ ответа, и тело читается ВСЕГДА — даже при отказе.
  // Раньше тело не читалось вовсе, и различения не было: отказ сервера и обрыв связи
  // выглядели одинаково, а человек получал «нет связи — точки уйдут сами» на отказ
  // сервера, который эти точки не примет никогда.
  const api = useCallback(async (body: Record<string, unknown>) => {
    const res = await fetch("/api/track", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const raw = (await res.json().catch(() => ({}))) as { error?: unknown };
      throw new ServerRefusal(res.status, typeof raw.error === "string" ? raw.error : "");
    }
    return (await res.json()) as Record<string, unknown>;
  }, []);

  /**
   * Отправитель очереди для поездки — один на поездку.
   *
   * ⚠️ Ключ записи у поездки свой, поэтому отправитель прошлой поездки нельзя
   * направить в новую: точки ушли бы не туда. Отсюда и проверка по `tripId`.
   */
  const runnerFor = useCallback(
    (s: Session): QueueRunner => {
      if (runner.current?.tripId !== s.tripId) {
        runner.current = {
          tripId: s.tripId,
          run: createQueueRunner(async (batch) => {
            await api({ action: "points", tripId: s.tripId, writeToken: s.writeToken, points: batch });
          }),
        };
      }
      return runner.current.run;
    },
    [api],
  );

  /**
   * Отправить накопленное.
   *
   * ⚠️ Правило доставки — в `lib/track-client.ts`, а не здесь: пачки по одной, по пределу
   * сервера, следующая отправка ждёт предыдущую. Отправленные точки снимаются с очереди
   * на месте — снимать их должен тот, кто их отправил, иначе счётчик разойдётся с базой.
   */
  const flush = useCallback(async () => {
    const s = session.current;
    if (!s || queue.current.length === 0) return;
    const delivery = await runnerFor(s).send(queue.current);
    saveQueue(browserStore(), queue.current);
    setQueued(queue.current.length);
    // ⚠️ Строка ДОСТАВКИ, а не общая строка ошибки: успешная доставка не имеет права
    // стирать то, что сказано о другой причине (см. `deliveryNote`).
    setDeliveryNote(delivery.complete ? null : deliveryProblem(delivery.failure));
  }, [runnerFor]);

  useEffect(() => {
    if (phase !== "recording") return;
    const t = setInterval(flush, FLUSH_MS);
    return () => clearInterval(t);
  }, [phase, flush]);

  const onFix = useCallback((pos: GeolocationPosition) => {
    const s = session.current;
    if (!s) return;
    lastFixAt.current = Date.now();
    // ⚠️ Точность на экране — число, а не «NaN». Браузер отдаёт её не-числом, когда
    // геолокация не сошлась, а `Math.round(NaN)` — это NaN, и человек читал «точность ≈ NaN м».
    // Не-число — это «не знаем», и оно значит «показывать нечего» (`null`).
    setAccuracyM(Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null);

    const speed = typeof pos.coords.speed === "number" && !Number.isNaN(pos.coords.speed)
      ? pos.coords.speed : null;

    const fix: Fix = {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracyM: pos.coords.accuracy,
      // Скорость уже посчитана выше — то же самое выражение было написано дважды, и две
      // копии разошлись бы при первой же правке проверки «браузер дал скорость или нет».
      speedMs: speed,
      tMs: Date.now() - s.startedAtMs,
    };

    const d = decide(sampler.current, fix);

    // Движение сбрасывает лестницу напоминаний: человек явно едет, спрашивать не о чем.
    //
    // ⚠️ Едет человек — по ДВУМ честным признакам, и оба у владельца правила
    // (`lib/track-sampling.ts`, `isMoving`): браузер назвал скорость выше порога либо
    // человек физически сдвинулся (точка записана как «движение»).
    //
    // ⚠️ Раньше браузер БЕЗ скорости (а он её не сообщает — `coords.speed === null`) считался
    // «не едет»: человек ЕХАЛ, а лестница спрашивала «вы ещё записываете?», и через три
    // молчаливых напоминания поездка закрывалась сама с причиной `idle` — а такая поездка
    // РАСКРЫВАЕТ маршрут доверенному контакту (`docs/SHARING.md`). То есть обычная поездка
    // получала в данных признак «с человеком что-то случилось».
    if (isMoving(speed, d)) {
      // Правило сброса — общее (`lib/track-idle.ts`), как и сами часы.
      const hadNag = idle.current.lastNagAt !== null;
      idleReset(idle.current, Date.now());
      if (hadNag) setNagCount(0);
    }

    if (!d.record) return;

    queue.current.push({ seq: s.nextSeq, point: toApiPoint(fix, d) });
    s.nextSeq += 1;
    saveSession(browserStore(), s);
    saveQueue(browserStore(), queue.current);
    setQueued(queue.current.length);
    setRecorded((n) => n + 1);
    if (queue.current.length >= FLUSH_POINTS) void flush();
  }, [flush]);

  const startWatch = useCallback(() => {
    if (watchId.current !== null) return;
    watchId.current = navigator.geolocation.watchPosition(
      onFix,
      (e) =>
        // Отказ в разрешении — не «ошибка геолокации», а тупик: поездка уже создана на
        // сервере, а точек в ней не будет ни одной. Промпт всплывает ПОСЛЕ сетевого
        // запроса (разрешение просится не в жесте, а в watchPosition), поэтому такое
        // состояние достижимо обычным нажатием «Не разрешать».
        setError(
          e.code === e.PERMISSION_DENIED
            ? "доступ к местоположению не разрешён — точек не будет; завершите поездку, разрешите доступ в настройках браузера и начните заново"
            : `геолокация: ${e.message}`,
        ),
      // enableHighAccuracy — единственный режим, в котором трасса вообще имеет смысл;
      // он же самый расходный по батарее, и это признано в M0.A §2.5.
      { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 },
    );
  }, [onFix]);

  const stopWatch = useCallback(() => {
    if (watchId.current !== null) {
      navigator.geolocation.clearWatch(watchId.current);
      watchId.current = null;
    }
  }, []);

  const acquireWakeLock = useCallback(async () => {
    // ⚠️ Предупреждение — по РЕЗУЛЬТАТУ, а не по исключению.
    //
    // Что было. Предупреждение «экран может погаснуть сам — тогда запись прервётся»
    // показывалось только тогда, когда браузер ОТКЛОНИЛ запрос удержания. Если API нет
    // вовсе (`navigator.wakeLock === undefined` — целый класс браузеров и режимов), то
    // `navigator.wakeLock?.request("screen")` давало `undefined`, `?? null` — `null`,
    // исключения не было, и предупреждения тоже не было.
    //
    // Чем это обернулось. Ровно там, где риск реальнее всего — экран гаснет, браузер душит
    // вкладку, запись рвётся, поездка остаётся открытой, а через полчаса сервер открывает
    // маршрут доверенному контакту, — человек не получал ни слова. И риск этот не
    // выдуманный: без Wake Lock экран гаснет, страница уходит в фон, и запись
    // прерывается by-design (M0.A §2.5).
    //
    // Теперь решение — по факту: удержания нет → говорим. Способ неважен: отказ браузера,
    // отсутствие API или иное — риск один и тот же.
    //
    // Отказ запроса ловится отдельно и НЕ роняет старт поездки: поездка на сервере уже
    // создана, и бросок здесь оставил бы человека с «не удалось начать поездку» при живой
    // поездке. Предупреждение при этом всё равно показывается — удержания-то нет.
    let lock: WakeLockSentinel | null = null;
    try {
      lock = await (navigator.wakeLock?.request("screen") ?? null);
    } catch {
      lock = null;
    }
    wakeLock.current = lock;
    if (!lock) {
      // Не «ошибка записи»: запись при этом идёт — рвётся она не от отказа в блокировке,
      // а от погасшего экрана, и сказать надо ровно это.
      setError("экран может погаснуть сам — тогда запись прервётся; держите его включённым");
    }
  }, []);

  // Уход в фон рвёт запись by-design. Граница сегмента ценнее прочих точек, поэтому
  // сегмент закрывается явно, а не «само получится».
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        closeSegment(sampler.current);
        setPhase((p) => (p === "recording" ? "paused" : p));
        stopWatch();
        void flush();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [flush, stopWatch]);

  /**
   * Перевести запись в режим «идёт».
   *
   * ⚠️ Это ЕДИНСТВЕННОЕ место, где запись начинается: и старт новой поездки, и возобновление
   * прерванной идут через него. Пока их было две, возобновление забывало запускать отсчёт
   * неподвижности — и лестница напоминаний после перезагрузки страницы не срабатывала
   * никогда (подробнее — у `resume`).
   *
   * Здесь же отсчёт начинается заново, потому что в разрыве записи мы НЕ ЗНАЕМ, стоял
   * человек или ехал, — и считать не с чего, кроме момента, когда наблюдение возобновилось.
   * Тот же довод, что у отсчёта стоянки (`closeSegment`, `lib/track-sampling.ts`).
   */
  const beginRecording = useCallback(async () => {
    idleReset(idle.current, Date.now());
    setNagCount(0);
    setPhase("recording");
    await acquireWakeLock();
    startWatch();
  }, [acquireWakeLock, startWatch]);

  async function start() {
    if (starting) return;
    setError(null);
    setDeliveryNote(null);
    setNeedLogin(false);
    setStarting(true);
    try {
      const r = await api({ action: "start", installId: installId() });
      const s: Session = {
        tripId: Number(r.tripId),
        writeToken: String(r.writeToken),
        startedAtMs: Date.now(),
        nextSeq: 0,
      };
      session.current = s;
      // Отправитель очереди — на эту поездку: ключ записи у неё свой.
      runnerFor(s);
      saveSession(browserStore(), s);
      setActiveTrip(s);
      sampler.current = newSamplerState();
      queue.current = [];
      saveQueue(browserStore(), []);
      setRecorded(0);
      setQueued(0);
      await beginRecording();
    } catch (e) {
      // Код ответа — у отказа сервера (`ServerRefusal`), а не разбором текста ошибки: пока
      // код лежал в `message`, потребитель разбирал строку, и правило «401 — войдите, 404 —
      // запись выключена» жило бы в потребителе. Поведение прежнее: 401 — зовём войти,
      // 404 — «запись выключена», всё прочее — «не удалось начать поездку».
      const status = e instanceof ServerRefusal ? e.status : null;
      if (status === 401) {
        // Не ошибка, а состояние: человек просто не вошёл. Показываем ссылку на вход,
        // а не пугающее «нет доступа».
        setNeedLogin(true);
      } else {
        setError(
          status === 404
            ? "запись выключена на сервере (этап A)"
            : "не удалось начать поездку",
        );
      }
    } finally {
      setStarting(false);
    }
  }

  async function resume() {
    setError(null);
    setDeliveryNote(null);
    closeSegment(sampler.current);
    // Отправитель очереди — на восстановленную поездку: её точки лежат в очереди из
    // хранилища и должны уйти в эту поездку, а не в какую-нибудь другую.
    const s = session.current;
    if (s) runnerFor(s);
    // ⚠️ Отсчёт неподвижности начинается здесь же — как и при старте. Раньше возобновление
    // его не запускало, и поездка, продолженная после перезагрузки страницы, НИКОГДА не
    // спрашивала «вы ещё записываете?» — до первого зафиксированного движения.
    //
    // Чем это обернулось: человек мог доехать, забыть выключить запись, и поездка висела до
    // серверного автозакрытия через шесть часов. Доверенный контакт всё это время видел
    // тревогу, а потом раскрытие маршрута, — вместо вопроса, который человек мог бы
    // услышать и ответить на. То есть ровно тот случай, ради которого лестница существует.
    //
    // Причина та же, что у отсчёта стоянки (`closeSegment`, `lib/track-sampling.ts`): в
    // разрыве записи мы не знали, стоял человек или ехал, — и потому считаем заново.
    await beginRecording();
    void flush();
  }

  /**
   * Завершить поездку.
   *
   * ⚠️ ПОРЯДОК ЗНАЧИМ, и он теперь такой: сначала уходит очередь, потом — закрытие.
   *
   * Что было. Очередь отправлялась отдельно от закрытия, и закрытие её обгоняло: сервер
   * закрывает поездку, а закрытая поездка точки не принимает («поездка уже закрыта»).
   * Отсюда две настоящие потери:
   *
   *   • пачка, которая была в пути в момент нажатия: отправка видела «занято» и выходила
   *     молча, а закрытие поездки уходило вперёд — и пачка отклонялась навсегда;
   *   • очередь длиннее одной пачки: уходила только первая пачка, остальное терялось при
   *     закрытии.
   *
   * Обе потери молчали: человек видел «Поездка завершена» и счётчик точек, часть которых
   * никто никогда не получил, — а доверенный контакт потом смотрел на трассу с дырой в
   * самом важном месте (последние минуты поездки).
   *
   * Теперь очередь уходит целиком, несколькими пачками, и только потом поездка закрывается.
   */
  const finish = useCallback(async (reason: "user" | "idle" = "user") => {
    stopWatch();
    closeSegment(sampler.current);
    // Лестница напоминаний и удержание экрана — снимаем СРАЗУ: запись остановлена, и
    // независимо от того, дошло ли закрытие до сервера, человек больше не записывает.
    idleClear(idle.current);
    setNagCount(0);
    try { await wakeLock.current?.release(); } catch { /* уже отпущен */ }
    wakeLock.current = null;
    const s = session.current;
    // Сессию снимаем СРАЗУ: фикс, пришедший между отправкой и закрытием, записался бы в
    // очередь уже закрытой поездки — и потерялся бы вместе с ней.
    session.current = null;
    if (s) {
      // ⚠️ `closed` — это «ДОШЛО ли закрытие до сервера», а не «закрылась ли поездка». Поле
      // возвращалось всегда, а читался только `delivery`: разборка была `{ delivery }`, и
      // поле `closed` молча выбрасывалось.
      //
      // Чем это обернулось. Обрыв связи в момент закрытия — запрос не доходит, поездка
      // остаётся ОТКРОКОЙ на сервере, а человек видел «Поездка завершена»: точки ушли,
      // ошибки нет, `delivery.complete` — истина, и никакого текста. Дальше регламент через
      // шесть часов закрывает поездку как `abandoned` — а это РАСКРЫТИЕ маршрута контакту
      // (`docs/SHARING.md`, «раскрытие: поездка закрыта как idle / abandoned»). То есть
      // человек нажал «завершить» и получил ровно обратное обещанному.
      const { delivery, closed, closeFailure } = await deliverThenClose(
        queue.current,
        runnerFor(s),
        async () => {
          await api({ action: "finish", tripId: s.tripId, writeToken: s.writeToken, reason });
        },
      );
      saveQueue(browserStore(), queue.current);
      setQueued(queue.current.length);
      // Доставка закончилась — её строка больше не нужна: ниже говорится о точках и о
      // закрытии вместе, одним сообщением.
      setDeliveryNote(null);

      // ⚠️ Закрытие НЕ дошло. Молчать об этом нельзя, и поездку нельзя считать закрытой:
      // сессию НЕ снимаем — в ней токен записи, а он единственный способ закрыть поездку.
      // Поездка остаётся в списке незакрытой, и её можно закрыть ещё раз (кнопка «Завершить
      // поездку»), вместо того чтобы висеть открытой до автозакрытия.
      if (!closed) {
        session.current = s;
        setActiveTrip(s);
        setPhase("paused");
        // ⚠️ Итог доставки — в сообщение: без него строка утверждала «точки ушли» даже там,
        // где они остались в очереди (обрыв связи), и человек верил, что маршрут записан.
        setError(closeProblem(closeFailure, delivery));
        return;
      }

      // Честно: поездка закрыта, и уйти точкам больше некуда. Обещать «уйдут сами» здесь
      // нельзя — обещание было бы ложью ровно тогда, когда человек уже закрыл поездку и
      // думает, что всё записано. А ушли все — сообщения о связи быть не должно.
      setError(delivery.complete ? null : lostPointsProblem(delivery.failure));
    }
    // Хранилище — через правило (`clearSession`): доступ к нему бросает в приватном
    // режиме, а бросок здесь прерывал завершение на полпути — поездка на сервере уже
    // закрыта, а экран продолжал показывать «идёт запись».
    clearSession(browserStore());
    runner.current = null;
    setLastTrip(s);
    setActiveTrip(null);
    setPhase("finished");
    setAutoFinished(reason === "idle");
  }, [api, runnerFor, stopWatch]);

  /** Напоминание должно быть заметно с закрытыми глазами: вибрация плюс короткий сигнал. */
  const nudge = useCallback(() => {
    try { navigator.vibrate?.([300, 150, 300]); } catch { /* нет вибромотора */ }
    try {
      // Звук через WebAudio, а не <audio src>: файла нет, а внешних запросов у нас
      // не бывает по правилу проекта. Разрешение на звук уже есть — человек нажимал «начать».
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 880;
      gain.gain.value = 0.15;
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
      setTimeout(() => void ctx.close(), 700);
    } catch { /* звук не обязателен */ }
  }, []);

  // Лестница «вы ещё пишете?» — она же половина «мёртвой руки» (M0.A §5.3).
  //
  // Неподвижность и молчание означают ЛИБО «забыл выключить», ЛИБО «что-то случилось».
  // Различить это можно только вопросом самому человеку: ответил — забыл, не ответил
  // трижды — повод для тревоги. Поэтому завершение помечается `idle`, а не `user`.
  useEffect(() => {
    if (phase !== "recording") return;
    const t = setInterval(() => {
      // Решение лестницы — общее правило (`lib/track-idle.ts`): там и пороги, и счётчик
      // напоминаний, и «пора ли спросить». Здесь только браузерная обвязка.
      const v = idleTick(idle.current, Date.now());
      if (v === "wait") return;
      setNagCount(idle.current.nags);
      if (v === "auto-finish") {
        void finish("idle");
        return;
      }
      nudge();
    }, 10_000);
    return () => clearInterval(t);
  }, [phase, nudge, finish]);

  /**
   * Человек ответил «я здесь» — лестница сбрасывается, поездка продолжается. Серверу тоже
   * говорим «всё в порядке»: его лестница считает молчание независимо и могла уже поднять
   * тревогу контактам (M0.A §5.3, окно отмены).
   *
   * ⚠️ ПОРЯДОК ЗНАЧИМ: сброс лестницы — ПОСЛЕ ответа сервера, и только если он дошёл.
   *
   * Что было. Сброс стоял ДО отправки, а отправка шла с `.catch(() => {})` — отказ глотался
   * молча. То есть человек видел «вопрос снят» (блок напоминания исчезал), а сервер не знал,
   * что человек на месте, — и его лестница «мёртвой руки» продолжала считать молчание.
   *
   * Чем это обернулось. 20 минут без точек на сервере — тревога, ещё 10 минут — РАСКРЫТИЕ
   * маршрута доверенному контакту (`docs/SHARING.md`). Пока идёт запись, точки идут каждую
   * минуту (heartbeat) и тревога не поднимается, — но heartbeat требует фикса геолокации, а
   * фикса может не быть вовсе (нет сигнала, телефон в подвале). Тогда сервер считал тишину
   * настоящей, а человек — живым: он только что нажал «я здесь». И его маршрут всё равно
   * раскрывали контакту — то есть человек ответил, а его выдали тревоге.
   *
   * Теперь правило одно и у владельца (`answerStillHere`, `lib/track-idle.ts`): не дошёл
   * ответ — лестница НЕ сброшена, вопрос остаётся (нажать можно ещё раз), а человек узнаёт,
   * что сервер его не услышал. Слова — здесь, исход — у владельца.
   */
  const stillHere = useCallback(async () => {
    const s = session.current;
    if (!s) return;
    const r = await answerStillHere(
      idle.current,
      async () => {
        await api({ action: "ok", tripId: s.tripId, writeToken: s.writeToken });
      },
      Date.now(),
    );
    if (!r.ok) {
      setStillHereNote(stillHereProblem(r.error));
      return;
    }
    setNagCount(0);
    setStillHereNote(null);
  }, [api]);

  const stale = lastFixAgoS !== null && lastFixAgoS > 30;

  return (
    <section className="rec">
      {phase === "idle" && (
        <>
          <button className="rec-btn" onClick={() => void start()} disabled={starting}>
            {starting ? "Начинаю…" : "Начать поездку"}
          </button>
          {needLogin && (
            <p className="rec-error">
              Сессия кончилась, пока страница была открыта —{" "}
              {/* Роут отвечает редиректом на чужой хост: нужна полная навигация, не <Link>. */}
              <a href={loginHref} rel="nofollow">войдите заново</a>. Вводить ничего не
              потребуется: право записи даёт сам вход.
            </p>
          )}
          <p className="page-sub">
            Запись идёт только пока экран включён и эта страница открыта. Это свойство
            продукта, а не ограничение: скрытой слежки здесь не бывает.
          </p>
        </>
      )}

      {(phase === "recording" || phase === "paused") && (
        <>
          <p className={`rec-state ${phase === "recording" && !stale ? "rec-live" : "rec-broken"}`}>
            {phase === "paused"
              ? "запись прервана"
              : stale
                ? `нет фиксов ${lastFixAgoS} с`
                : "идёт запись"}
          </p>

          {/* Напоминание — не всплывашка: диалог браузера блокирует поток и не виден, если
              человек смотрит в другую сторону. Крупный блок с одной кнопкой заметен и не
              требует прицеливаться. */}
          {nagCount > 0 && phase === "recording" && (
            <div className="rec-nag">
              <p className="rec-nag-title">
                {nagCount >= IDLE.count ? "Последнее напоминание" : "Вы ещё записываете?"}
              </p>
              <p className="page-sub">
                Ничего не движется уже {stillMin} мин. Если поездка кончилась — завершите её.
                {nagCount >= IDLE.count && " Через пять минут запись завершится сама."}
              </p>
              {/* Ответ не дошёл — сказано тут же, у кнопки: сервер не услышал, тревога на нём
                  не снята, и маршрут он всё равно может открыть контакту. Вопрос остаётся —
                  нажать можно ещё раз. */}
              {stillHereNote && <p className="rec-error">{stillHereNote}</p>}
              <div className="rec-row">
                <button className="rec-btn" onClick={() => void stillHere()}>Я здесь, продолжаем</button>
                <button className="rec-btn rec-stop" onClick={() => void finish("user")}>
                  Завершить
                </button>
              </div>
            </div>
          )}

          <p className="page-sub">
            Точек записано: <b>{recorded}</b>
            {queued > 0 && <> · ждут отправки: <b>{queued}</b></>}
            {accuracyM !== null && <> · точность ≈ {accuracyM} м</>}
          </p>
          {/* ⚠️ Прерванная запись переживает закрытие вкладки: она лежит в localStorage и
              поднимается инициализатором состояния. Поэтому человек, зашедший «начать
              поездку», видит здесь не кнопку старта, а незакрытый прошлый заход — и без
              этой строчки это неотличимо от «кнопка пропала». Новая поездка начинается
              только после того, как прошлая закрыта: двух активных быть не может. */}
          {phase === "paused" && (
            <p className="page-sub">
              Это <b>прошлая незакрытая</b> поездка — она прервалась, когда страница ушла в
              фон или закрылась, либо закрыть её не вышло. Пока она не закончена, новую начать
              нельзя: продолжите её или завершите, и кнопка «Начать поездку» вернётся.
            </p>
          )}
          <div className="rec-row">
            {phase === "paused" && <button className="rec-btn" onClick={() => void resume()}>Продолжить</button>}
            <button className="rec-btn rec-stop" onClick={() => void finish("user")}>Завершить поездку</button>
          </div>

          {activeTrip && (
            <ShareTripPanel
              api={api}
              tripId={activeTrip.tripId}
              writeToken={activeTrip.writeToken}
              finished={false}
            />
          )}
        </>
      )}

      {phase === "finished" && (
        <>
          <p className="rec-state">
            {autoFinished
              ? "Запись завершена сама: ничего не двигалось и на напоминания никто не ответил."
              : "Поездка завершена."} Точек: <b>{recorded}</b>.
          </p>
          <button className="rec-btn" onClick={() => { setAutoFinished(false); setPhase("idle"); }}>
            Ещё одна
          </button>
          {lastTrip && (
            <ShareTripPanel api={api} tripId={lastTrip.tripId} writeToken={lastTrip.writeToken} finished />
          )}
        </>
      )}

      {error && <p className="rec-error">{error}</p>}
      {deliveryNote && <p className="rec-error">{deliveryNote}</p>}
    </section>
  );
}
