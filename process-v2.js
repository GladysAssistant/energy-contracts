// -----------------------------------------------------------------------------
// process-v2.js writes contracts-v2.json, as process.js writes contracts.json
// (npm run build runs both): the catalogue in the template format of the Gladys
// energy contracts (docs/specs/energy-contracts.md of Gladys, section 9.4).
//
// Gladys downloads contracts-v2.json instead of contracts.json when a release
// carries it. The templates are built from the same v1 data with the very
// translation Gladys applies to contracts.json today (one template per contract
// key and subscribed power, older price ranges as dated rules), with one fix:
// the fixed components of the latest range start at that range, so a contract
// starting before it does not pay two subscriptions; where no older range
// applies (before the first price, gaps), dated copies of them apply, as the
// latest consumption rules do. What v2 adds:
//
// - a readable name and description per contract, from an optional
//   `template.json` next to its convert.js;
// - the template version: the start date of the latest price range;
// - outside France, the country and time zone, from template.json (`country`,
//   `timezone`);
// - variants that are not a subscribed power (e.g. a municipality): their names,
//   from template.json (`variant_names`);
// - prices the v1 rows cannot carry (days of the week): an optional
//   `consumption-v2.js` next to convert.js builds the consumption component of
//   each price range from its v1 rows, in place of the Gladys translation. Such
//   a contract is left out of contracts.json (`v2_only` in template.json).
//
// Without a template.json, a contract keeps the name Gladys gives it from v1:
// "<key> <power> kVA".
// -----------------------------------------------------------------------------

const fs = require("fs");
const path = require("path");
const { convertPriceRows } = require("./lib/gladys/convertPriceRows");

const LANGUAGES = ["en", "fr", "de", "es"];
const CURRENCY_MAP = {
  euro: "EUR",
  dollar: "USD",
  pound: "GBP",
  franc: "CHF",
  yen: "JPY",
};
const MAX_NAME_LENGTH = 64;
const DEFAULT_COUNTRY = "FR";
const DEFAULT_TIMEZONE = "Europe/Paris";
const TEMPLATE_FIELDS = ["name", "description", "country", "timezone", "v2_only", "variant_names"];
// Start of the span before the first known price (a `dates` condition needs a `from`).
const EARLIEST_DATE = "1970-01-01";
const MAX_DESCRIPTION_LENGTH = 512;

/** Same mapping as Gladys (migration.fromEnergyPrice.js, toIsoCurrency). */
function toIsoCurrency(currency) {
  const value = String(currency || "EUR").trim();
  const mapped = CURRENCY_MAP[value.toLowerCase()];
  if (mapped) {
    return mapped;
  }
  return /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : "EUR";
}

/** The local date `days` days after `date` (YYYY-MM-DD). */
function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The spans no older range covers, before the latest one: before the first
 * known price, and every gap between two ranges. The undated consumption rules
 * of the latest range price the energy there, so its fixed components must
 * apply there too.
 * @param {Array<object>} olderRanges - { start, end } of the older ranges.
 * @param {string} latestStart - Start of the latest range.
 * @returns {Array<object>} { from, to } inclusive.
 */
function uncoveredSpans(olderRanges, latestStart) {
  const spans = [];
  let cursor = EARLIEST_DATE;
  const sorted = [...olderRanges].sort((a, b) => (a.start < b.start ? -1 : 1));
  for (const range of sorted) {
    if (range.start > cursor) {
      spans.push({ from: cursor, to: addDays(range.start, -1) });
    }
    if (!range.end) {
      return spans; // open-ended: covers everything after it
    }
    const next = addDays(range.end, 1);
    if (next > cursor) {
      cursor = next;
    }
  }
  if (latestStart > cursor) {
    spans.push({ from: cursor, to: addDays(latestStart, -1) });
  }
  return spans;
}

/**
 * The gaps between the price ranges of each variant of a contract: a missing
 * price, or a wrong date, in the source files. Variants with the same gap are
 * grouped.
 * @param {object} variants - Variant (e.g. subscribed power) → v1 price rows.
 * @returns {Array<object>} { from, to, variants } with inclusive dates.
 */
function findPriceGaps(variants) {
  const gaps = new Map();
  for (const [variant, rows] of Object.entries(variants)) {
    const ranges = rows.map((row) => ({ start: row.start_date, end: row.end_date }));
    const latestStart = ranges.reduce((max, { start }) => (start > max ? start : max), "");
    for (const { from, to } of uncoveredSpans(ranges, latestStart)) {
      if (from === EARLIEST_DATE) continue; // before the first known price
      const gap = gaps.get(`${from} ${to}`) || { from, to, variants: [] };
      gap.variants.push(variant);
      gaps.set(`${from} ${to}`, gap);
    }
  }
  return [...gaps.values()].sort((a, b) => (a.from < b.from ? -1 : 1));
}

/**
 * The tariff of one contract key and one power: the latest price range gives
 * the undated rules and the fallback, the older ranges become rules and fixed
 * components scoped by a `dates` condition, placed first. Same algorithm as
 * Gladys v5.3.3 (template.catalogue.js, buildVariantTariff), except that the
 * fixed components of the latest range are dated from its start, with a
 * dated copy over every span no older range covers.
 * @param {Array<object>} rows - Price rows of the variant.
 * @param {Function} [buildConsumption] - The contract's consumption-v2.js: v1 rows
 * of one price range → its consumption component, in place of the Gladys one.
 * @returns {object} { tariff, inputs, calendars, contractType, latestStart }.
 */
function buildVariantTariff(rows, buildConsumption) {
  const ranges = Array.from(
    new Set(rows.map((r) => `${r.start_date}|${r.end_date || ""}`)),
  )
    .map((id) => ({
      id,
      start: id.split("|")[0],
      end: id.split("|")[1] || null,
    }))
    .sort((a, b) => (a.start < b.start ? 1 : -1));
  const energy = { key: "energy", kind: "consumption", rules: [] };
  const fixed = [];
  const currentFixed = [];
  const inputs = [];
  let calendars = [];
  let contractType;
  ranges.forEach((range, rangeIndex) => {
    const rangeRows = rows.filter(
      (r) => `${r.start_date}|${r.end_date || ""}` === range.id,
    );
    const converted = convertPriceRows(rangeRows);
    contractType = converted.contractType;
    calendars = converted.tariff.calendars || calendars;
    converted.inputs.forEach((input) => {
      if (!inputs.some((i) => i.key === input.key)) {
        inputs.push({
          ...input,
          label: {
            en: "Off-peak hours",
            fr: "Heures creuses",
            de: "Nebenzeiten",
            es: "Horas valle",
          },
        });
      }
    });
    const isCurrent = rangeIndex === 0;
    const dates = isCurrent
      ? null
      : { from: range.start, ...(range.end ? { to: range.end } : {}) };
    const components = converted.tariff.components.map((component) =>
      buildConsumption && component.kind === "consumption"
        ? buildConsumption(rangeRows)
        : component,
    );
    components.forEach((component) => {
      if (component.kind === "consumption") {
        const rules = component.rules.map((r) =>
          dates ? { ...r, when: { ...(r.when || {}), dates } } : r,
        );
        if (isCurrent) {
          energy.rules.push(...rules);
          energy.fallback = component.fallback;
        } else {
          // dated block first (first match wins), its fallback as a dated rule
          energy.rules.unshift(...rules, {
            ...component.fallback,
            when: { dates },
          });
        }
      } else if (isCurrent) {
        // From the start of the latest range only: before it, the dated
        // components of the older ranges apply, and the engine adds up every
        // fixed component that matches (Gladys v5.3.3 charges both there).
        fixed.push({ ...component, when: { dates: { from: range.start } } });
        currentFixed.push(component);
      } else {
        fixed.push({
          ...component,
          key: `${component.key}-${range.start}`,
          when: { dates },
        });
      }
    });
  });
  // Where no range applies (before the first price, gaps), the latest prices
  // apply, the energy as the subscription: one dated copy per span.
  const spans = uncoveredSpans(ranges.slice(1), ranges[0].start);
  const copies = spans.flatMap((dates) =>
    currentFixed.map((component) => ({
      ...component,
      key: `${component.key}-${dates.from}`,
      when: { dates },
    })),
  );
  fixed.splice(currentFixed.length, 0, ...copies);
  const tariff = { tariff_version: 1, components: [energy, ...fixed] };
  if (calendars.length > 0) {
    tariff.calendars = calendars;
  }
  return {
    tariff,
    inputs,
    calendars,
    contractType,
    latestStart: ranges[0].start,
  };
}

/** A multi-language text of template.json: `en` required, at most `max` characters. */
function checkText(value, field, file, max) {
  if (!value || typeof value !== "object" || typeof value.en !== "string") {
    throw new Error(`${file}: "${field}" needs at least an "en" text`);
  }
  for (const [lang, text] of Object.entries(value)) {
    if (!LANGUAGES.includes(lang)) {
      throw new Error(`${file}: "${field}.${lang}" is not one of ${LANGUAGES}`);
    }
    if (typeof text !== "string" || text.trim() === "" || text.length > max) {
      throw new Error(
        `${file}: "${field}.${lang}" must be a text of 1 to ${max} characters`,
      );
    }
  }
}

/** A valid IANA time zone, e.g. "Europe/Zurich". */
function isTimeZone(value) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch (error) {
    return false;
  }
}

/** The name of a variant in one language: the variant name, else its `en` text. */
const variantText = (names, lang) => names[lang] || names.en;

/**
 * Reads the template.json of a contract folder, if any:
 * `{ "name": { "en": …, "fr": … }, "description": { … } }`, outside France
 * `"country": "CH", "timezone": "Europe/Zurich"`, `"v2_only": true` for a
 * contract of contracts-v2.json only, and `"variant_names": { "<variant>":
 * { "en": … } }` for variants that are not a subscribed power.
 * The name must leave room for the subscribed power (" – 36 kVA") or the
 * variant name.
 */
function readMetadata(dir) {
  const file = path.join(dir, "template.json");
  const relative = path.relative(process.cwd(), file);
  // A consumption-v2.js prices what v1 rows cannot say (e.g. the days of the
  // week): without `"v2_only": true`, contracts.json would ship a wrong tariff.
  const v2OnlyRequired = fs.existsSync(path.join(dir, "consumption-v2.js"));
  if (!fs.existsSync(file)) {
    if (v2OnlyRequired) {
      throw new Error(`${relative}: missing, a contract with a consumption-v2.js needs "v2_only": true`);
    }
    return null;
  }
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (error) {
    throw new Error(`${relative}: ${error.message}`);
  }
  for (const field of Object.keys(metadata)) {
    if (!TEMPLATE_FIELDS.includes(field)) {
      throw new Error(`${relative}: unknown field "${field}"`);
    }
  }
  checkText(metadata.name, "name", relative, MAX_NAME_LENGTH - 9);
  if (metadata.description !== undefined) {
    checkText(
      metadata.description,
      "description",
      relative,
      MAX_DESCRIPTION_LENGTH,
    );
  }
  if (metadata.country !== undefined && !/^[A-Z]{2}$/.test(metadata.country)) {
    throw new Error(`${relative}: "country" must be a two-letter code, e.g. "CH"`);
  }
  if (metadata.timezone !== undefined && !(typeof metadata.timezone === "string" && isTimeZone(metadata.timezone))) {
    throw new Error(`${relative}: "timezone" must be a time zone, e.g. "Europe/Zurich"`);
  }
  if (metadata.v2_only !== undefined && typeof metadata.v2_only !== "boolean") {
    throw new Error(`${relative}: "v2_only" must be true or false`);
  }
  if (v2OnlyRequired && metadata.v2_only !== true) {
    throw new Error(`${relative}: a contract with a consumption-v2.js needs "v2_only": true`);
  }
  if (metadata.variant_names !== undefined) {
    const variants = metadata.variant_names;
    if (!variants || typeof variants !== "object" || Object.keys(variants).length === 0) {
      throw new Error(`${relative}: "variant_names" must map each variant to its name`);
    }
    for (const [variant, names] of Object.entries(variants)) {
      checkText(names, `variant_names.${variant}`, relative, MAX_NAME_LENGTH);
      for (const [lang, name] of Object.entries(metadata.name)) {
        const full = `${name} – ${variantText(names, lang)}`;
        if (full.length > MAX_NAME_LENGTH) {
          throw new Error(`${relative}: "${full}" is longer than ${MAX_NAME_LENGTH} characters`);
        }
      }
    }
  }
  return metadata;
}

/**
 * The consumption-v2.js of a contract folder, if any (see buildVariantTariff).
 */
function readConsumptionBuilder(dir) {
  const file = path.join(dir, "consumption-v2.js");
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const builder = require(file);
  if (typeof builder !== "function") {
    throw new Error(`${path.relative(process.cwd(), file)} must export a function`);
  }
  return builder;
}

/** The template name: "<name> – <power> kVA", or "<name> – <variant name>". */
const localize = (text, power, variantNames) =>
  Object.fromEntries(
    Object.entries(text).map(([lang, value]) => [
      lang,
      `${value} – ${variantNames ? variantText(variantNames, lang) : `${power} kVA`}`,
    ]),
  );

/** Variants in order: by power, or by key when they are not powers. */
const byVariant = (a, b) =>
  Number.isNaN(Number(a)) || Number.isNaN(Number(b))
    ? a.localeCompare(b)
    : Number(a) - Number(b);

/**
 * The v2 catalogue: `{ templates, calendars }`.
 * @param {object} catalogue - The v1 catalogue (contracts.json content).
 * @param {object} folders - Contract key -> folder of its convert.js.
 */
function buildCatalogueV2(catalogue, folders = {}) {
  const templates = [];
  for (const key of Object.keys(catalogue)) {
    const powers = catalogue[key];
    if (powers === null || typeof powers !== "object") {
      continue;
    }
    const metadata = folders[key] ? readMetadata(folders[key]) : null;
    const buildConsumption = folders[key]
      ? readConsumptionBuilder(folders[key])
      : undefined;
    const variantNames = metadata?.variant_names;
    const variants = Object.keys(powers)
      .filter((power) => Array.isArray(powers[power]) && powers[power].length)
      .sort(byVariant);
    if (variantNames) {
      const unnamed = variants.filter((v) => !variantNames[v]);
      const unknown = Object.keys(variantNames).filter((v) => !variants.includes(v));
      if (unnamed.length || unknown.length) {
        throw new Error(
          `${key}: template.json "variant_names" must name exactly the variants of convert.js` +
            (unnamed.length ? `; unnamed: ${unnamed.join(", ")}` : "") +
            (unknown.length ? `; unknown: ${unknown.join(", ")}` : ""),
        );
      }
    }
    variants.forEach((power) => {
      const rows = powers[power];
      const built = buildVariantTariff(rows, buildConsumption);
      const label = `${key} ${power} kVA`;
      templates.push({
        key,
        variant: power,
        name: metadata
          ? localize(metadata.name, power, variantNames?.[power])
          : { en: label, fr: label },
        ...(metadata?.description
          ? { description: metadata.description }
          : {}),
        country: metadata?.country || DEFAULT_COUNTRY,
        currency: toIsoCurrency(rows[0].currency),
        timezone: metadata?.timezone || DEFAULT_TIMEZONE,
        pricing_mode: "rules",
        version: built.latestStart,
        contract_type: built.contractType,
        subscribed_power: variantNames ? null : Number(power) || null,
        power_unit: variantNames ? null : "kVA",
        calendars: built.calendars,
        inputs: built.inputs,
        tariff: built.tariff,
      });
    });
  }
  return { templates, calendars: [] };
}

/**
 * Writes contracts-v2.json next to this file.
 * @param {object} catalogue - The v1 catalogue (contracts.json content).
 * @param {object} folders - Contract key -> folder of its convert.js.
 * @returns {object} { outputPath, count }.
 */
function writeContractsV2(catalogue, folders) {
  const outputPath = path.join(__dirname, "contracts-v2.json");
  const catalogueV2 = buildCatalogueV2(catalogue, folders);
  fs.writeFileSync(outputPath, JSON.stringify(catalogueV2, null, 2));
  return { outputPath, count: catalogueV2.templates.length };
}

module.exports = {
  writeContractsV2,
  buildCatalogueV2,
  buildVariantTariff,
  findPriceGaps,
  readMetadata,
  readConsumptionBuilder,
  toIsoCurrency,
  LANGUAGES,
};
