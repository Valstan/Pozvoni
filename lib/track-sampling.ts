// Политика записи точек на клиенте — M0.A §2.1, числами из таблицы, а не на глаз.
//
// Логика вынесена из компонента намеренно: решение «записывать этот фикс или нет» — это то
// единственное в клиенте, что определяет и качество трассы, и расход батареи, и объём
// хранилища. Такое проверяют детерминированными сценариями (scripts/check-sampling.mjs), а
// не наблюдением за собой на прогулке.
//
// Здесь нет ни одного обращения к браузеру: чистые функции над числами.

/** Фикс от геолокации, приведённый к тому, что нам нужно. */
export type Fix = {
  lat: number;
  lng: number;
  /** Заявленная точность, метры. */
  accuracyM: number;
  /** Скорость, м/с; null — браузер не дал. */
  speedMs: number | null;
  /** Миллисекунды от старта поездки. */
  tMs: number;
};

export type SamplerState = {
  /**
   * Последняя ЗАПИСАННАЯ точка ХОРОШЕГО качества — геометрическая база: от неё считаются
   * смещение и курс. Плохой фикс сюда не попадает никогда, иначе одна сотовая привязка за
   * 500 м утащила бы за собой всю последующую геометрию.
   */
  last: { lat: number; lng: number; tMs: number } | null;
  /**
   * Время последней записанной точки ЛЮБОГО качества — временна́я база: от неё считаются
   * пол, живость и heartbeat.
   *
   * Разведено с `last` не из аккуратности. Если считать heartbeat от геометрической базы,
   * то после heartbeat по плохому фиксу она не сдвигается — и heartbeat срабатывает на
   * КАЖДОМ следующем фиксе. При потере сигнала это не «одна точка в минуту», а поток
   * точек ровно тогда, когда они меньше всего нужны. Поймано проверкой.
   */
  lastRecordTMs: number | null;
  /** Курс последнего записанного отрезка, градусы; null пока отрезка нет. */
  lastHeading: number | null;
  /** Когда скорость упала ниже порога стоянки; null — не стоим. */
  stopSince: number | null;
  /** Когда последний раз записали точку стоянки. */
  lastStopEmit: number | null;
  /** Сегмент записи открыт (первый фикс сегмента ещё не записан). */
  segmentPending: boolean;
};

export const FLAG_LOW_QUALITY = 0b0000_0001;
export const FLAG_SEGMENT_START = 0b0000_0010;
export const FLAG_STOP = 0b0000_1000;

// ⚠️ Биты b2 (конец сегмента) и b4 (маяк батареи) заведены ПРОТОКОЛОМ (разрядка поля
// `flags`, `lib/track-crypto.ts`), но клиент их НИКОГДА не выставляет: конец сегмента
// отмечается началом следующего, а про маяк батареи решения владельца не было. Константы
// для них удалены как мёртвый код — держать их значило бы читать их как «клиент умеет».
//
// Прореживание (`lib/track-maintenance.ts`) по-прежнему оставляет биты 1–3 нетронутыми: маска
// на бит b2 не мешает, даже пока он не выставляется.

/** Пороги M0.A §2.1. Вынесены в константы, чтобы настройка была правкой числа, а не поиском. */
export const POLICY = {
  /** Фикс хуже этого в пороги не засчитывается (§2.1). */
  maxAccuracyM: 50,
  /** Жёсткий пол: не чаще одной точки в 2 с. watchPosition частоту не гарантирует. */
  floorMs: 2_000,
  /** Смещение ≈ 8 радиусов ошибки GPS: срабатывание означает реальное движение. */
  moveM: 40,
  /** Поворот. ⚠️ Порог подлежит эмпирической настройке (§2.1) — 30° это всего 1,7σ шума. */
  turnDeg: 30,
  /** Гвардия поворота: работает на скоростях ниже ~9 км/ч, где курс скачет от шума. */
  turnMinMoveM: 5,
  /** Живость при движении. */
  livenessMs: 30_000,
  /** Heartbeat в любом случае: «приложение было открыто и было вот здесь». */
  heartbeatMs: 60_000,
  /** Ниже этой скорости считаем, что стоим. */
  stopSpeedMs: 1,
  /** Стоянка длиннее — одна точка в минуту вместо N одинаковых. */
  stopAfterMs: 60_000,
} as const;

export function newSamplerState(): SamplerState {
  return {
    last: null,
    lastRecordTMs: null,
    lastHeading: null,
    stopSince: null,
    lastStopEmit: null,
    segmentPending: true,
  };
}

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Расстояние по большому кругу, метры. */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Курс из точки в точку, градусы 0..360. */
export function bearingDeg(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x =
    Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
    Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return (Math.atan2(y, x) * 180) / Math.PI + 180;
}

/** Разница курсов по кратчайшей дуге, 0..180. */
export function headingDelta(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

export type Decision = {
  record: boolean;
  /** Почему записали — для отладки и для настройки порога поворота на реальных поездках. */
  reason: "segment-start" | "move" | "turn" | "liveness" | "heartbeat" | "stop" | "none";
  flags: number;
  /** Длительность стоянки в секундах — только для точек стоянки. */
  stopS: number;
};

/**
 * Что о движении человека сказала скорость, которую назвал браузер.
 *
 * ⚠️ `unknown` — браузер скорость НЕ сообщил (`coords.speed === null`: устройство её не
 * знает). Это НЕ «ноль м/с».
 */
export type Motion = "moving" | "standing" | "unknown";

/**
 * Единственный ответ на вопрос «человек едет или стоит» — по скорости.
 *
 * ⚠️ Почему тут «неизвестно», а не «стоит». Скорость браузер сообщает не всегда: часть
 * устройств и браузеров её не знает вовсе, и тогда клиент честно получает `null`. Раньше
 * неизвестная скорость подставлялась как ноль (`speedMs ?? 0`), то есть НЕИЗВЕСТНОЕ
 * превращалось в «человек стоит» — а это выдумывание, и оно стоило дорого:
 *
 *   • политика записывала ТОЧКУ СТОЯНКИ с растущей длительностью («стоял 60 с», «стоял
 *     123 с», «стоял 249 с») — в то время как человек ЕХАЛ;
 *   • после первой минуты «стояния» ветка стоянки отдавала `NO` и глушила точки движения
 *     вовсе — то есть трасса едущего вырождалась в одну точку в минуту, и углы улиц
 *     терялись;
 *   • лестница напоминаний («вы ещё записываете?») видела того же человека неподвижным и
 *     через три молчаливых напоминания закрывала поездку с причиной `idle` — а такая
 *     поездка РАСКРЫВАЕТ маршрут доверенному контакту (`docs/SHARING.md`).
 *
 * Тот же довод, что у отсчёта стоянки (`closeSegment`): там, где мы НЕ ЗНАЕМ, стоял человек
 * или ехал, — считать нечего. Неизвестная скорость — ровно такое «не знаем».
 *
 * ⚠️ Порог — тот же самый, что и прежде (`POLICY.stopSpeedMs`), и он остаётся единственным
 * экземпляром: правило «едем/стоим» одно на продукт.
 */
export function motionBySpeed(speedMs: number | null): Motion {
  if (speedMs === null) return "unknown";
  if (speedMs >= POLICY.stopSpeedMs) return "moving";
  return "standing";
}

/**
 * Едет ли человек — по обоим честным признакам.
 *
 * ⚠️ Их два, и оба у владельца правила. Первый — скорость, которую назвал браузер. Второй —
 * геометрия: человек физически сдвинулся (смещение больше `POLICY.moveM`), и это видно
 * даже тогда, когда браузер скорость не сообщил. Второй признак спасает случай, когда
 * скорости нет вовсе: иначе едущий человек выглядел бы неподвижным.
 *
 * ⚠️ Когда скорость названа — верят ЕЙ, а геометрия её не перебивает. Это не «второй
 * признак слабее», а направление ошибки: лестница напоминаний — половина «мёртвой руки», и
 * лишний сброс означает, что вопрос «вы ещё записываете?» не прозвучит вовсе. Между
 * «браузер сказал: стоит» и «координата скакнула на 40 м» верить надо браузеру: если он
 * назвал скорость, то он же знает, что человек стоял, а скачок — это шум привязки.
 *
 * ⚠️ Поворот (`reason === "turn"`) сюда НЕ входит: он срабатывает от шума на смещении от
 * 5 м, а человек на 5 м не сдвинулся.
 */
export function isMoving(speedMs: number | null, decision: Decision): boolean {
  if (speedMs !== null) return motionBySpeed(speedMs) === "moving";
  return decision.reason === "move";
}

const NO: Decision = { record: false, reason: "none", flags: 0, stopS: 0 };

/**
 * Решить, становится ли фикс точкой трассы. Состояние меняется ТОЛЬКО при записи —
 * иначе отброшенные фиксы сдвигали бы базу порогов и трасса зависела бы от частоты,
 * которую браузер не гарантирует.
 */
export function decide(state: SamplerState, fix: Fix): Decision {
  const poor = fix.accuracyM > POLICY.maxAccuracyM;

  const commit = (d: Decision): Decision => {
    if (!d.record) return d;
    // Временна́я база сдвигается всегда: точка записана, значит следующий heartbeat —
    // через минуту после неё, а не через минуту после последней хорошей.
    state.lastRecordTMs = fix.tMs;
    // Геометрическая — только по хорошему фиксу.
    if (!poor) {
      state.lastHeading = state.last ? bearingDeg(state.last, fix) : state.lastHeading;
      state.last = { lat: fix.lat, lng: fix.lng, tMs: fix.tMs };
    }
    state.segmentPending = false;
    return d;
  };

  // Первая точка сегмента записи — всегда, без оглядки на пол и пороги: границы сегментов
  // ценнее прочих точек, запись рвётся by-design (§2.1).
  if (state.segmentPending) {
    return commit({
      record: true,
      reason: "segment-start",
      flags: FLAG_SEGMENT_START | (poor ? FLAG_LOW_QUALITY : 0),
      stopS: 0,
    });
  }

  // Время считается от последней ЗАПИСАННОЙ точки любого качества, геометрия — от
  // последней хорошей. Разница существенна ровно при потере сигнала (см. SamplerState).
  const sinceRecord = state.lastRecordTMs === null ? Infinity : fix.tMs - state.lastRecordTMs;

  // Heartbeat — единственное, что проходит сквозь плохую точность: продукт обещает
  // «приложение было открыто и было вот здесь», и молчание здесь дороже неточности.
  if (sinceRecord >= POLICY.heartbeatMs) {
    return commit({
      record: true,
      reason: "heartbeat",
      flags: poor ? FLAG_LOW_QUALITY : 0,
      stopS: 0,
    });
  }

  // Всё остальное считается только по хорошим фиксам.
  if (poor) return NO;
  // Жёсткий пол: watchPosition может сыпать чаще, чем нужно.
  if (sinceRecord < POLICY.floorMs) return NO;
  if (state.last === null) return NO;

  const moved = distanceM(state.last, fix);
  // ⚠️ Стоянка — только когда скорость ИЗВЕСТНА и ниже порога. Неизвестная скорость — это
  // «не знаю», а не «стоит»: см. `motionBySpeed`. Иначе едущий человек получал бы точки
  // стоянки с растущей длительностью, а трасса его вырождалась бы в точку в минуту.
  const standing = motionBySpeed(fix.speedMs) === "standing";

  // Стоянка: N одинаковых точек несут ноль информации и жгут больше всего байт.
  if (standing) {
    if (state.stopSince === null) state.stopSince = fix.tMs;
    const stoodMs = fix.tMs - state.stopSince;
    if (stoodMs >= POLICY.stopAfterMs) {
      const sinceEmit = state.lastStopEmit === null ? Infinity : fix.tMs - state.lastStopEmit;
      if (sinceEmit >= POLICY.stopAfterMs) {
        state.lastStopEmit = fix.tMs;
        return commit({
          record: true,
          reason: "stop",
          flags: FLAG_STOP,
          stopS: Math.round(stoodMs / 1000),
        });
      }
      return NO;
    }
  } else {
    state.stopSince = null;
    state.lastStopEmit = null;
  }

  if (moved >= POLICY.moveM) {
    return commit({ record: true, reason: "move", flags: 0, stopS: 0 });
  }

  // Поворот. Гвардия по смещению активна только на малых скоростях: выше 9 км/ч пять
  // метров проезжаются быстрее, чем истекает пол в 2 с, и условие выполняется всегда.
  if (state.lastHeading !== null && moved > POLICY.turnMinMoveM) {
    const delta = headingDelta(state.lastHeading, bearingDeg(state.last, fix));
    if (delta >= POLICY.turnDeg) {
      return commit({ record: true, reason: "turn", flags: 0, stopS: 0 });
    }
  }

  if (!standing && sinceRecord >= POLICY.livenessMs) {
    return commit({ record: true, reason: "liveness", flags: 0, stopS: 0 });
  }

  // Разрывы фиксов видны снаружи по heartbeat: молчание не записанной точки означает, что
  // приложение было открыто и было вот здесь. Отдельного счётчика фиксов в состоянии нет —
  // он ничего не решал и только занимал место.
  return NO;
}

/**
 * Явно закрыть сегмент записи: следующий фикс станет его началом.
 *
 * ⚠️ Здесь обнуляется и ОТСЧЁТ СТОЯНКИ (`stopSince`, `lastStopEmit`). Это не мелочь, а
 * половина найденной ошибки.
 *
 * Что было. Стоянка считается от ПЕРВОГО замеченного фикса (`stopSince`), и обе её часы
 * (`stopSince` — с какой точки стоим, `lastStopEmit` — когда последний раз поставили точку
 * стоянки) жили в состоянии сегмента. Но разрыв записи — это ровно то место, где НЕИЗВЕСТНО,
 * что человек делал: приложение ушло в фон (телефон в кармане, звонок, экран погас), и всё
 * это время фиксов не было. Счётчик, который через этот разрыв протянулся, отвечает на вопрос
 * «где человек был», на который у нас нет ответа.
 *
 * Чем это обернулось — на КАЖДОЙ паузе, а пауза в поездке обычна (экран погас, звонок,
 * переключение приложения):
 *
 *   • на первом же фиксе после возвращения клиент писал ТОЧКУ СТОЯНКИ с длительностью,
 *     в которую входила вся пауза: человек вернулся и стоял три секунды, а в трассе
 *     появлялось «стоял 25 минут» (точка стоянки пишет `stopS` — сколько стояли);
 *   • сама точка лишняя: политика обещает «одна точка стоянки в минуту», а выходило —
 *     одна на каждый возврат, плюс честная минутная;
 *   • и это молчало: длительность стоянки в интерфейсе не показывается, и ошибка была
 *     видна только в данных — то есть ровно там, где её никто не смотрит.
 *
 * Теперь разрыв обнуляет оба часа: стоянка, которую мы не видели, и не считается. Первая
 * точка стоянки после разрыва появляется только после полной минуты НАБЛЮДАЕМОЙ стоянки и
 * называет честную длительность. Поведение при непрерывной записи прежнее — там разрывов нет.
 */
export function closeSegment(state: SamplerState): void {
  state.segmentPending = true;
  state.lastHeading = null;
  // Стоянка не переживает разрыв: между сегментами приложение могло не работать, и мы не
  // знаем, стоял человек или ехал.
  state.stopSince = null;
  state.lastStopEmit = null;
}

/** Точка трассы в том виде, в каком её ждёт API (координаты в E7 — M0.A §2.3). */
export function toApiPoint(fix: Fix, d: Decision) {
  return {
    tMs: Math.max(0, Math.round(fix.tMs)),
    latE7: Math.round(fix.lat * 1e7),
    lngE7: Math.round(fix.lng * 1e7),
    accDm: Math.min(65_535, Math.max(0, Math.round(fix.accuracyM * 10))),
    // 0xFFFF — «скорость неизвестна», а не «ноль»: браузер часто не даёт её вовсе.
    spdCms: fix.speedMs === null ? 65_535 : Math.min(65_534, Math.max(0, Math.round(fix.speedMs * 100))),
    flags: d.flags,
    stopS: Math.min(65_535, d.stopS),
  };
}
