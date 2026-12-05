const { duoRows } = require("../sil");

/**
 * SIL nativa DUO: peak price Monday to Friday 08:00-22:00, off-peak price at
 * night and all weekend (see ../sil.js). The weekends are only in
 * contracts-v2.json (consumption-v2.js): in contracts.json, off-peak is
 * 22:00-08:00 every day.
 * @returns {Object} - { "80": [price rows] }, 80 for the meter below 80 A
 */
module.exports = function processNativaDuo() {
  return duoRows("nativa");
};
