const { simpleRows } = require("../sil");

/**
 * SIL nativa SIMPLE: one kWh price at all hours (see ../sil.js).
 * @returns {Object} - { "<municipality slug>": [price rows] }, e.g. "epalinges"
 */
module.exports = function processNativaSimple() {
  return simpleRows("nativa");
};
