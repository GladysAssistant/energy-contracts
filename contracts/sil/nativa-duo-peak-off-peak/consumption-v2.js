const { hourSlotsToTimeIntervals, rowPrice } = require("../../../lib/gladys/convertPriceRows");
const { PEAK_WEEKDAYS, PEAK_HOURS, hourSlots } = require("../sil");

/**
 * The consumption component of contracts-v2.json for one price range: the peak
 * price applies on working days only, the off-peak price at night and all
 * weekend. The v1 rows cannot say so (see process-v2.js).
 * @param {Array<object>} rows - The v1 rows of one price range.
 * @returns {object} The consumption component of the tariff.
 */
module.exports = function consumption(rows) {
  const peakSlots = hourSlots(PEAK_HOURS[0], PEAK_HOURS[1]);
  const consumptionRows = rows.filter((r) => r.price_type === "consumption");
  const peak = consumptionRows.find((r) => r.hour_slots === peakSlots);
  const offPeak = consumptionRows.find((r) => r !== peak);
  if (!peak || !offPeak || consumptionRows.length !== 2) {
    throw new Error("SIL DUO: expected one peak and one off-peak row per price range");
  }
  return {
    key: "energy",
    kind: "consumption",
    rules: [
      {
        label: "peak",
        when: { weekdays: PEAK_WEEKDAYS, time: hourSlotsToTimeIntervals(peak.hour_slots) },
        price: rowPrice(peak),
      },
    ],
    fallback: { label: "off-peak", price: rowPrice(offPeak) },
  };
};
