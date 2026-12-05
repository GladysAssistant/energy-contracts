const { simpleRows } = require("../sil");

/**
 * SIL nativa SIMPLE: one kWh price at all hours (see ../sil.js).
 * @returns {Object} - { "80": [price rows] }, 80 for the meter below 80 A
 */
module.exports = function processNativaSimple() {
  return simpleRows("nativa");
};
