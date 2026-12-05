// -----------------------------------------------------------------------------
// Services Industriels de Lausanne (SIL): price rows of the nativa contracts,
// shared by the convert.js of each contract folder.
//
// Source: sil-tarifs-elec.json, the SIL tariffs from
// https://www.lausanne.ch/vie-pratique/energies-et-eau/services-industriels/particuliers/je-choisis-mon-offre/electricite.html?tab=tarifs
// in the format published for the Swiss regulator (ElCom), prices in CHF
// excluding VAT. To update them, replace that file. SIL splits the kWh price into
// energy, grid use and local taxes; the price of a row adds them up:
//
//   energy + grid + taxes of MUNICIPALITY and CANTON + federal grid surcharge,
//   then VAT.
//
// The subscription is the monthly fee of the low-voltage meter below 80 A.
// SIL contracts have no subscribed power: every contract has a single variant,
// METER_VARIANT ("80", for the 80 A meter).
// -----------------------------------------------------------------------------

const DATA = require("./sil-tarifs-elec.json");

// Local taxes differ between the municipalities SIL serves.
const MUNICIPALITY = "Epalinges";
const CANTON = "VD";
// "Supplément pour l'utilisation du réseau de transport national (art. 35 LEne)",
// set by the Confederation: not in the SIL data. CHF/kWh, excluding VAT.
const FEDERAL_GRID_SURCHARGE = 0.023;
const VAT_RATE = 0.081;
const METER_TARIFF = /^Tarif de mesure - Compteur BT\s*<\s*80A\b/;
const METER_VARIANT = "80";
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
function placeTaxes(list, matches, energyField, where) {
  return (list || [])
    .filter(matches)
    .flatMap((tax) => tax[energyField] || [])
    .map((entry) => {
      if (entry.priceUnit !== "CHF/kWh" || entry.from !== entry.to) {
        throw new Error(`SIL: unexpected ${where} tax ${JSON.stringify(entry)}`);
      }
      return entry.price;
    });
}

/** Local taxes of MUNICIPALITY and CANTON over a period, CHF/kWh excluding VAT. */
function regionalTaxes(start, end) {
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
        (m) => m.municipalityName === MUNICIPALITY,
        "municipalityEnergy",
        MUNICIPALITY,
      ),
      ...placeTaxes(fee.prices.cantonalTaxes, (c) => c.cantonName === CANTON, "cantonEnergy", CANTON),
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

/** CHF/kWh added to every band of a period: local taxes and federal surcharge. */
const taxesOf = (period) => regionalTaxes(period.start, period.end) + FEDERAL_GRID_SURCHARGE;

const subscriptionRow = (contract, period) =>
  row(contract, "subscription", period, withVat(meterFee(period.start, period.end)));

/** SIMPLE: one kWh price at all hours. */
function simpleRows(product) {
  const rows = periods(product, "SIMPLE").flatMap((period) => {
    const bands = Object.values(bandPrices(period));
    if (bands.length !== 1) {
      throw new Error(`SIL: ${product} SIMPLE should have one price, got ${bands.length}`);
    }
    return [row("base", "consumption", period, withVat(bands[0] + taxesOf(period))), subscriptionRow("base", period)];
  });
  return { [METER_VARIANT]: rows };
}

/**
 * DUO: peak price on PEAK_WEEKDAYS during PEAK_HOURS, off-peak price for the
 * other hours. The v1 rows can only carry hours, not days: their off-peak hours
 * are 22:00-08:00 every day. The weekends are in consumption-v2.js.
 */
function duoRows(product) {
  const days = PEAK_WEEKDAYS.join(",");
  const rows = periods(product, "DUO").flatMap((period) => {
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
    const taxes = taxesOf(period);
    return [
      row("peak-off-peak", "consumption", period, withVat(night + taxes), hourSlots(PEAK_HOURS[1], PEAK_HOURS[0])),
      row("peak-off-peak", "consumption", period, withVat(peak + taxes), hourSlots(PEAK_HOURS[0], PEAK_HOURS[1])),
      subscriptionRow("peak-off-peak", period),
    ];
  });
  return { [METER_VARIANT]: rows };
}

module.exports = {
  simpleRows,
  duoRows,
  hourSlots,
  PEAK_WEEKDAYS,
  PEAK_HOURS,
};
