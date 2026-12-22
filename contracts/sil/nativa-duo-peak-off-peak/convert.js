const { duoRows } = require("../sil");

/**
 * SIL nativa DUO: peak price Monday to Friday 08:00-22:00, off-peak price at
 * night and all weekend (see ../sil.js). The rows carry the hours, the
 * weekends are in consumption-v2.js: the contract is in contracts-v2.json only
 * (`v2_only` in template.json).
 * @returns {Object} - { "<municipality slug>": [price rows] }, e.g. "epalinges"
 */
module.exports = function processNativaDuo() {
  return duoRows("nativa");
};
