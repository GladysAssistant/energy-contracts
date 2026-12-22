// -----------------------------------------------------------------------------
// Services Industriels de Lausanne (SIL): price rows of the nativa contracts,
// shared by the convert.js of each contract folder.
//
// Source: sil-tarifs-elec.json, the SIL tariffs from
// https://www.lausanne.ch/vie-pratique/energies-et-eau/services-industriels/particuliers/je-choisis-mon-offre/electricite.html?tab=tarifs
// in the format published for the Swiss regulator (ElCom), prices in CHF
// excluding VAT. To update them, replace that file and, for a new year, add its
// Swissgrid items to SWISSGRID. SIL splits the kWh price into energy, grid use
// and taxes; the price of a row adds them up:
//
//   energy + grid + Swissgrid items + taxes of the municipality and of CANTON
//   + federal grid surcharge, then VAT.
//
// The local taxes differ between the municipalities SIL serves: every contract
// has one variant per municipality, keyed by its slug ("le-mont-sur-lausanne"),
// named in the template.json of the contract (`variant_names`).
// The subscription is the monthly fee of the low-voltage meter below 80 A.
// -----------------------------------------------------------------------------

const DATA = require("./sil-tarifs-elec.json");

const CANTON = "VD";
// Municipalities of the SIL data left out, and why.
const EXCLUDED_MUNICIPALITIES = {
  // Municipality 6211, in Valais: the data has the taxes of Vaud only.
  Collonges: "not in Vaud",
};
// "Supplément pour l'utilisation du réseau de transport national (art. 35 LEne)",
// set by the Confederation: not in the SIL data. CHF/kWh, excluding VAT.
const FEDERAL_GRID_SURCHARGE = 0.023;
// Items charged by Swissgrid, on the SIL tariff sheets ("Tarifs de l'électricité
// <year>", PDF on the page above) but not in the SIL data: system services,
// electricity reserve and solidarity costs. CHF/kWh excluding VAT, per year.
const SWISSGRID = {
  2026: { systemServices: 0.0027, electricityReserve: 0.0041, solidarityCosts: 0.0005 },
  2027: { systemServices: 0.0019, electricityReserve: 0.0017, solidarityCosts: 0.0019 },
};
const VAT_RATE = 0.081;
const METER_TARIFF = /^Tarif de mesure - Compteur BT\s*<\s*80A\b/;
const CUSTOMER_TYPE = "Particuliers";
const PRICE_SCALE = 10000;

// DUO: peak hours on working days, off-peak at night and all weekend.
const PEAK_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri"];
const PEAK_HOURS = ["08:00", "22:00"];
const SIL_WEEKDAYS = { Mo: "mon", Tu: "tue", We: "wed", Th: "thu", Fr: "fri", Sa: "sat", Su: "sun" };

/** CHF excluding VAT → row price: including VAT, × 10000, integer. */
function withVat(chf) {
  return Math.round(chf * (1 + VAT_RATE) * PRICE_SCALE);
}

/** "nativaplus- Energie - DUO - 2026" → { product: "nativaplus", part: "energie", option: "DUO" }. */
function parseName(name) {
  const [product, part, option] = name.split("-").map((s) => s.trim());
  return {
    product: (product || "").toLowerCase(),
    part: (part || "").toLowerCase(),
    option: (option || "").toUpperCase(),
  };
}

const covers = (tariff, start, end) => tariff.startDate <= start && tariff.endDate >= end;

/** Prices of a tax list for one place, each a whole-day price in CHF/kWh. */
function placeTaxes(list, matches, baseField, energyField, where) {
  const taxes = (list || []).filter(matches);
  if (taxes.some((tax) => tax[baseField] && tax[baseField].price !== 0)) {
    throw new Error(`SIL: ${where} has a monthly tax, not added to the subscription`);
  }
  return taxes
    .flatMap((tax) => tax[energyField] || [])
    .map((entry) => {
      if (entry.priceUnit !== "CHF/kWh" || entry.from !== entry.to) {
        throw new Error(`SIL: unexpected ${where} tax ${JSON.stringify(entry)}`);
      }
      return entry.price;
    });
}

/** The municipalities SIL serves, from its local taxes, less EXCLUDED_MUNICIPALITIES. */
function municipalities() {
  const names = new Set(
    DATA.tariffs
      .filter((t) => t.tariffType === "regional_fees")
      .flatMap((t) => (t.prices.municipalityTaxes || []).map((m) => m.municipalityName)),
  );
  return [...names].filter((name) => !EXCLUDED_MUNICIPALITIES[name]).sort();
}

/** "Saint-Sulpice (VD)" → "saint-sulpice", "Le Mont-sur-Lausanne" → "le-mont-sur-lausanne". */
function slug(municipality) {
  return municipality
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\(.*?\)/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Local taxes of a municipality and of CANTON over a period, CHF/kWh excluding VAT. */
function regionalTaxes(municipality, start, end) {
  let total = 0;
  for (const fee of DATA.tariffs.filter((t) => t.tariffType === "regional_fees")) {
    if (!covers(fee, start, end)) {
      if (fee.startDate <= end && fee.endDate >= start) {
        throw new Error(`SIL: "${fee.tariffName}" covers part of ${start} → ${end} only`);
      }
      continue;
    }
    const prices = [
      ...placeTaxes(
        fee.prices.municipalityTaxes,
        (m) => m.municipalityName === municipality,
        "municipalityBase",
        "municipalityEnergy",
        municipality,
      ),
      ...placeTaxes(fee.prices.cantonalTaxes, (c) => c.cantonName === CANTON, "cantonBase", "cantonEnergy", CANTON),
    ];
    total += prices.reduce((a, b) => a + b, 0);
  }
  return total;
}

/** Monthly fee of the meter below 80 A over a period, CHF excluding VAT. */
function meterFee(start, end) {
  const meter = DATA.tariffs.find(
    (t) =>
      t.tariffType === "metering" &&
      t.customerType === CUSTOMER_TYPE &&
      METER_TARIFF.test(t.tariffName) &&
      covers(t, start, end),
  );
  if (!meter || meter.prices.base.priceUnit !== "CHF/M") {
    throw new Error(`SIL: no monthly meter fee below 80 A for ${start} → ${end}`);
  }
  return meter.prices.base.price;
}

/**
 * The price periods of a product option, e.g. nativa DUO: its energy tariff and
 * the grid tariff of the same dates.
 * @returns {Array<object>} { start, end, energy, grid } (SIL energy entries).
 */
function periods(product, option) {
  const find = (part) =>
    DATA.tariffs.filter((t) => {
      const name = parseName(t.tariffName);
      return t.customerType === CUSTOMER_TYPE && name.product === product && name.part === part && name.option === option;
    });
  const energies = find("energie");
  const grids = find("utilisation du réseau");
  if (energies.length === 0) {
    throw new Error(`SIL: no ${product} ${option} tariff`);
  }
  return energies
    .map((energy) => {
      const grid = grids.find((g) => g.startDate === energy.startDate && g.endDate === energy.endDate);
      if (!grid) {
        throw new Error(`SIL: no grid tariff for "${energy.tariffName}"`);
      }
      return { start: energy.startDate, end: energy.endDate, energy: energy.prices.energy, grid: grid.prices.energy };
    })
    .sort((a, b) => (a.start < b.start ? -1 : 1));
}

/** Energy + grid per time band: "mon,tue,…|08:00|22:00" → CHF/kWh. */
function bandPrices(period) {
  const bands = {};
  for (const entry of [...period.energy, ...period.grid]) {
    if (entry.priceUnit !== "CHF/kWh") {
      throw new Error(`SIL: unexpected energy price ${JSON.stringify(entry)}`);
    }
    // The bands ignore the months: seasonal prices would be added together.
    // An entry without months applies all year.
    if (entry.months && new Set(entry.months).size !== 12) {
      throw new Error(`SIL: seasonal energy price not supported ${JSON.stringify(entry)}`);
    }
    const days = (entry.weekdays || []).map((d) => SIL_WEEKDAYS[d]).join(",");
    const band = `${days}|${entry.from}|${entry.to}`;
    bands[band] = (bands[band] || 0) + entry.price;
  }
  return bands;
}

/** Half-hour slot labels from `from` to `to` (crossing midnight), "08:00,08:30,…". */
function hourSlots(from, to) {
  const toMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const slots = [];
  for (let m = toMinutes(from); m !== toMinutes(to); m = (m + 30) % 1440) {
    slots.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  }
  return slots.join(",");
}

const row = (contract, priceType, period, price, slots = null) => ({
  contract,
  price_type: priceType,
  currency: "franc",
  start_date: period.start,
  end_date: period.end,
  price,
  hour_slots: slots,
  day_type: null,
});

/** Swissgrid items of a period within one year, CHF/kWh excluding VAT. */
function swissgridItems(period) {
  const year = period.start.slice(0, 4);
  if (period.end.slice(0, 4) !== year) {
    throw new Error(`SIL: ${period.start} → ${period.end} spans several years of Swissgrid items`);
  }
  if (!SWISSGRID[year]) {
    throw new Error(`SIL: no Swissgrid items for ${year}, add them to SWISSGRID from the SIL tariff sheet`);
  }
  return Object.values(SWISSGRID[year]).reduce((a, b) => a + b, 0);
}

/**
 * CHF/kWh added to every band of a period in a municipality: Swissgrid items,
 * local taxes and federal surcharge.
 */
const taxesOf = (period, municipality) =>
  swissgridItems(period) + regionalTaxes(municipality, period.start, period.end) + FEDERAL_GRID_SURCHARGE;

/** The rows of every municipality: { slug: rows of rowsOf(municipality) }. */
function byMunicipality(rowsOf) {
  return Object.fromEntries(municipalities().map((municipality) => [slug(municipality), rowsOf(municipality)]));
}

const subscriptionRow = (contract, period) =>
  row(contract, "subscription", period, withVat(meterFee(period.start, period.end)));

/** SIMPLE: one kWh price at all hours. */
function simpleRows(product) {
  const prices = periods(product, "SIMPLE").map((period) => {
    const bands = Object.values(bandPrices(period));
    if (bands.length !== 1) {
      throw new Error(`SIL: ${product} SIMPLE should have one price, got ${bands.length}`);
    }
    return { period, price: bands[0] };
  });
  return byMunicipality((municipality) =>
    prices.flatMap(({ period, price }) => [
      row("base", "consumption", period, withVat(price + taxesOf(period, municipality))),
      subscriptionRow("base", period),
    ]),
  );
}

/**
 * DUO: peak price on PEAK_WEEKDAYS during PEAK_HOURS, off-peak price for the
 * other hours. The rows carry the hours (peak 08:00-22:00, off-peak
 * 22:00-08:00); consumption-v2.js adds the days: off-peak all weekend.
 */
function duoRows(product) {
  const days = PEAK_WEEKDAYS.join(",");
  const prices = periods(product, "DUO").map((period) => {
    const bands = bandPrices(period);
    const peak = bands[`${days}|${PEAK_HOURS[0]}|${PEAK_HOURS[1]}`];
    const night = bands[`${days}|${PEAK_HOURS[1]}|${PEAK_HOURS[0]}`];
    const weekend = bands["sat,sun|00:00|23:59"];
    if (Object.keys(bands).length !== 3 || peak === undefined || night === undefined || weekend === undefined) {
      throw new Error(`SIL: unexpected ${product} DUO time bands ${Object.keys(bands).join(" / ")}`);
    }
    if (Math.abs(night - weekend) > 1e-9) {
      throw new Error(`SIL: ${product} DUO night and weekend prices differ (${night}, ${weekend})`);
    }
    return { period, peak, offPeak: night };
  });
  return byMunicipality((municipality) =>
    prices.flatMap(({ period, peak, offPeak }) => {
      const taxes = taxesOf(period, municipality);
      return [
        row("peak-off-peak", "consumption", period, withVat(offPeak + taxes), hourSlots(PEAK_HOURS[1], PEAK_HOURS[0])),
        row("peak-off-peak", "consumption", period, withVat(peak + taxes), hourSlots(PEAK_HOURS[0], PEAK_HOURS[1])),
        subscriptionRow("peak-off-peak", period),
      ];
    }),
  );
}

module.exports = {
  municipalities,
  slug,
  simpleRows,
  duoRows,
  hourSlots,
  PEAK_WEEKDAYS,
  PEAK_HOURS,
};
