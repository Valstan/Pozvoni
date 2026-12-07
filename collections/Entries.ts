import type { CollectionConfig, Where } from "payload";
import { CATEGORY_LABELS } from "../lib/category-labels.ts";
import { CATEGORIES } from "../lib/sites.ts";

// Записи справочника «ПОЗВОНИ»: такси, магазины, мастера, бригады.
//
// Правило публикации — решение владельца 2026-08-29: наружу уходит ТОЛЬКО то, что
// супер-админ проверил руками. Всё, что приходит от посетителей или из сбора по
// открытым источникам, лежит черновиком до его решения. Неверный номер в
// справочнике — прямой вред, поэтому гейт живёт в access-правиле, а не в дисциплине.
//
// ⚠️ ЧТО ИМЕННО охраняет access-правило, а что — нет. `access.create/update/delete` работают
// на ПУТИ REST и админки: там правку делает персонал, и правило её допускает или не допускает.
// А локальный API Payload (тот, что зовёт роут `/api/suggest`) обходит access-правила по
// умолчанию — `overrideAccess = true`
// (`node_modules/payload/dist/collections/operations/local/create.js`), а правило вызывается
// только при `overrideAccess: false`
// (`node_modules/payload/dist/collections/operations/create.js`: `if (!overrideAccess) …`).
//
// Значит, «пишет только персонал» НЕ охраняет путь анонимного предложения: там запись
// создаётся анонимом, и охранять её публикацию может только статус черновика. Он ставится
// владельцем правила — `createSuggestedEntry`, `lib/entry-edits.ts` — и гейт
// `npm run check:authz` проверяет, что он там и что подменить его нельзя. Правка
// `access.create` эту дыру бы не закрыла (на этом пути она не исполняется), а на REST её бы
// сузила — то есть «починить» access-правилом здесь нельзя было.
export const Entries: CollectionConfig = {
  slug: "entries",
  labels: { singular: "Номер справочника", plural: "Справочник номеров" },
  admin: {
    useAsTitle: "name",
    defaultColumns: ["name", "category", "status", "updatedAt"],
    description:
      "Публикуются только записи со статусом «Опубликован». Черновики видны только здесь.",
  },
  access: {
    // Публичное чтение — только опубликованное. Query-constraint, а не фильтр в
    // коде страницы: правило действует и для REST, и для любого будущего кода.
    // Персонал видит всё; посетитель — опубликованное и свои карточки (спринт 8).
    read: ({ req }): boolean | Where =>
      req.user?.role === "superadmin"
        ? true
        : req.user
          ? { or: [{ status: { equals: "published" } }, { owner: { equals: req.user.id } }] }
          : { status: { equals: "published" } },
    // Пишет только персонал. Раньше здесь стояло «любой вошедший» — с появлением
    // посетителей (2026-09-02) это была бы дыра: сессия посетителя правила бы номера
    // через REST. Владелец карточки правит описание/часы/цены через /api/cabinet
    // (lib/market.ts сверяет owner_id), посетители предлагают через /api/suggest.
    create: ({ req }) => req.user?.role === "superadmin",
    update: ({ req }) => req.user?.role === "superadmin",
    delete: ({ req }) => req.user?.role === "superadmin",
  },
  fields: [
    { name: "name", type: "text", label: "Название", required: true },
    {
      name: "category",
      type: "select",
      label: "Категория",
      required: true,
      defaultValue: "taxi",
      // ⚠️ Опции — у владельцев, а не перечислением: подписи категорий живут в
      // `lib/category-labels.ts`, порядок — в `lib/sites.ts` (`CATEGORIES`).
      //
      // Раньше список опций был написан здесь руками — вторая копия правила. Правка
      // владельца до сюда бы НЕ дошла: подпись на витрине поменялась бы, а в админке у
      // категории осталась бы старая, — и разъезд был бы молчаливым (это просто строки,
      // ни типы, ни сборка его не видят).
      options: CATEGORIES.map((value) => ({ label: CATEGORY_LABELS[value], value })),
    },
    {
      name: "phones",
      type: "array",
      label: "Телефоны",
      minRows: 1,
      required: true,
      fields: [
        { name: "number", type: "text", label: "Номер", required: true },
        {
          name: "label",
          type: "text",
          label: "Подпись (приёмная, диспетчер…)",
          admin: { description: "Видна посетителям рядом с номером. Пусто — без подписи." },
        },
      ],
    },
    {
      name: "prices",
      type: "array",
      label: "Цены (справочные, не оферта)",
      fields: [
        { name: "label", type: "text", label: "За что", required: true },
        { name: "value", type: "text", label: "Цена", required: true },
      ],
    },
    { name: "note", type: "textarea", label: "Примечание (направления, часы работы)" },
    {
      name: "address",
      type: "text",
      label: "Адрес",
      admin: { description: "Малмыж, улица и дом. Правит персонал при проверке; владелец — в кабинете." },
    },
    // Карточка бизнеса (спринт 8): это правит сам владелец через кабинет.
    {
      name: "description",
      type: "textarea",
      label: "Описание от бизнеса",
      admin: { description: "Правит владелец в кабинете; персонал — при необходимости." },
    },
    { name: "hours", type: "text", label: "Часы работы" },
    {
      name: "owner",
      type: "relationship",
      relationTo: "users",
      label: "Владелец карточки",
      admin: {
        description:
          "Ставится после подтверждения звонком (заявка в /kabinet). Владелец правит описание, адрес, часы и цены сам.",
      },
    },
    {
      name: "status",
      type: "select",
      label: "Статус",
      required: true,
      defaultValue: "draft",
      options: [
        { label: "На проверке", value: "draft" },
        { label: "Опубликован", value: "published" },
        { label: "Отклонён", value: "rejected" },
      ],
      admin: {
        description: "«Опубликован» ставится только после проверки номера звонком или лично.",
      },
    },
    {
      name: "source",
      type: "text",
      label: "Откуда номер",
      admin: { description: "Для проверки: сайт-источник или «предложен посетителем»." },
    },
    {
      name: "verifiedAt",
      type: "date",
      label: "Проверено звонком (дата)",
      admin: {
        description:
          "Дата последней проверки номера звонком или лично. Показывает посетителям бейдж «проверено звонком · месяц». Пусто — бейджа нет.",
      },
    },
  ],
};
