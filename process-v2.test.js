const fs = require("fs");
const os = require("os");
const path = require("path");
const { execSync } = require("child_process");
const { readMetadata, findPriceGaps } = require("./process-v2");

// -----------------------------------------------------------------------------
// Tests of process-v2.js and contracts-v2.json, as process.test.js tests
// process.js and contracts.json. `npm test` runs both.
// -----------------------------------------------------------------------------

/** The local date the day after `date` (YYYY-MM-DD). */
function nextDay(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * The engine adds up every fixed component whose conditions match, and the
 * undated consumption rules price every date: each fixed charge
 * (`subscription`, `subscription-<start>`, …) must apply on every date exactly
 * once, or the contract pays it twice, or not at all while its energy is priced.
 */
function checkFixedComponentsCoverEveryDateOnce(t, where) {
  const byCharge = {};
  for (const c of t.tariff.components.filter((c) => c.kind === "fixed")) {
    const charge = c.key.replace(/-\d{4}-\d{2}-\d{2}$/, "");
    const dates = (c.when && c.when.dates) || {};
    (byCharge[charge] = byCharge[charge] || []).push({
      key: c.key,
      from: dates.from || "0000-01-01",
      to: dates.to || null,
    });
  }
  for (const [charge, ranges] of Object.entries(byCharge)) {
    ranges.sort((a, b) => (a.from < b.from ? -1 : 1));
    if (ranges[0].from > "1970-01-01") {
      throw new Error(`${where}: no ${charge} before ${ranges[0].from}`);
    }
    for (let i = 1; i < ranges.length; i += 1) {
      const previous = ranges[i - 1];
      if (previous.to === null || previous.to >= ranges[i].from) {
        throw new Error(
          `${where}: "${previous.key}" and "${ranges[i].key}" both charge ${charge} on ${ranges[i].from}`,
        );
      }
      if (nextDay(previous.to) !== ranges[i].from) {
        throw new Error(`${where}: no ${charge} from ${nextDay(previous.to)} to the day before ${ranges[i].from}`);
      }
    }
    if (ranges[ranges.length - 1].to !== null) {
      throw new Error(`${where}: no ${charge} after ${ranges[ranges.length - 1].to}`);
    }
  }
}

/**
 * The contracts of contracts-v2.json only (`"v2_only": true` in template.json),
 * as process.js builds them: contract key -> { variant: rows }.
 */
function v2OnlyContracts(dir = path.join(__dirname, "contracts"), contracts = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      v2OnlyContracts(path.join(dir, entry.name), contracts);
    }
  }
  const metadata = readMetadata(dir);
  if (metadata?.v2_only) {
    const key = path.relative(path.join(__dirname, "contracts"), dir).replace(/[/\\]/g, "-");
    contracts[key] = require(path.join(dir, "convert.js"))();
  }
  return contracts;
}

/**
 * Checks contracts-v2.json (process-v2.js): one template per contract and power,
 * the keys of contracts.json and of the v2-only contracts, and the names of the
 * template.json files.
 * @param {Object} contractsData - The content of contracts.json
 */
function validateCatalogueV2(contractsData) {
  console.log("\n📋 Validating contracts-v2.json...");
  const v2Path = path.join(__dirname, "contracts-v2.json");
  if (!fs.existsSync(v2Path)) {
    throw new Error("contracts-v2.json file was not created");
  }
  const v2 = JSON.parse(fs.readFileSync(v2Path, "utf-8"));
  if (!Array.isArray(v2.templates) || !Array.isArray(v2.calendars)) {
    throw new Error("contracts-v2.json must contain templates and calendars arrays");
  }

  // The v2-only contracts are in contracts-v2.json, not in contracts.json.
  const v2Only = v2OnlyContracts();
  for (const key of Object.keys(v2Only)) {
    if (contractsData[key]) {
      throw new Error(`${key}: a v2_only contract must not be in contracts.json`);
    }
  }

  // One template per contract key and variant, nothing more.
  const expected = Object.entries({ ...contractsData, ...v2Only }).flatMap(([key, powers]) =>
    Object.keys(powers)
      .filter((power) => powers[power].length > 0)
      .map((power) => `${key} ${power}`),
  );
  const actual = v2.templates.map((t) => `${t.key} ${t.variant}`);
  if (JSON.stringify([...expected].sort()) !== JSON.stringify([...actual].sort())) {
    throw new Error("contracts-v2.json does not list one template per contract and power");
  }

  for (const t of v2.templates) {
    const where = `${t.key} ${t.variant} kVA`;
    for (const field of ["key", "variant", "name", "country", "currency", "timezone", "pricing_mode", "version", "tariff"]) {
      if (t[field] === undefined) {
        throw new Error(`${where}: missing "${field}" in contracts-v2.json`);
      }
    }
    if (typeof t.name.en !== "string" || Object.values(t.name).some((n) => n.length > 64)) {
      throw new Error(`${where}: the name needs an "en" text of 64 characters at most`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.version)) {
      throw new Error(`${where}: the version must be the date of the latest prices`);
    }
    if (t.tariff.tariff_version !== 1 || !Array.isArray(t.tariff.components)) {
      throw new Error(`${where}: invalid tariff`);
    }
    const energy = t.tariff.components.find((c) => c.kind === "consumption");
    if (!energy || !energy.fallback) {
      throw new Error(`${where}: the consumption component needs a fallback`);
    }
    checkFixedComponentsCoverEveryDateOnce(t, where);
  }

  // Every template.json gives its name to all the powers of its contract; the
  // names of other variants (variant_names) are checked in checkSilTemplates.
  const named = v2.templates.filter((t) => t.name.en !== `${t.key} ${t.variant} kVA`);
  for (const t of named.filter((t) => t.power_unit === "kVA")) {
    if (!t.name.en.endsWith(` – ${t.variant} kVA`)) {
      throw new Error(`${t.key}: the template.json name must end with the subscribed power`);
    }
  }
  const tempo6 = v2.templates.find(
    (t) => t.key === "electricite-de-strasbourg-tarif-bleu-tempo" && t.variant === "6",
  );
  if (!tempo6 || tempo6.name.fr !== "ÉS Tarif Bleu (réglementé) – Tempo – 6 kVA") {
    throw new Error("electricite-de-strasbourg-tarif-bleu-tempo: template.json name not applied");
  }

  console.log(
    `✅ contracts-v2.json: ${v2.templates.length} templates, ${named.length} with a template.json name`,
  );
  return v2;
}

/**
 * SIL (Switzerland): one variant per municipality, named by template.json, no
 * subscribed power, country and time zone of template.json, prices with the
 * Swissgrid items, and the DUO weekends of consumption-v2.js.
 */
function checkSilTemplates(v2) {
  console.log("\n📋 Checking the SIL templates...");
  const municipalities = ["epalinges", "lausanne", "le-mont-sur-lausanne", "prilly", "saint-sulpice"];
  for (const key of ["sil-nativa-simple-base", "sil-nativa-duo-peak-off-peak"]) {
    const variants = v2.templates.filter((t) => t.key === key).map((t) => t.variant);
    // Collonges (Valais) is left out: the SIL data has the taxes of Vaud only.
    if (JSON.stringify(variants) !== JSON.stringify(municipalities)) {
      throw new Error(`${key}: expected the variants ${municipalities}, got ${variants}`);
    }
  }
  const find = (key, variant) => v2.templates.find((x) => x.key === key && x.variant === variant);
  const simple = find("sil-nativa-simple-base", "lausanne");
  const duo = find("sil-nativa-duo-peak-off-peak", "epalinges");
  for (const t of v2.templates.filter((x) => x.key.startsWith("sil-"))) {
    if (t.country !== "CH" || t.timezone !== "Europe/Zurich" || t.currency !== "CHF") {
      throw new Error(`${t.key} ${t.variant}: expected CH, Europe/Zurich and CHF`);
    }
    if (t.subscribed_power !== null || t.power_unit !== null) {
      throw new Error(`${t.key} ${t.variant}: a municipality is not a subscribed power`);
    }
  }
  if (duo.name.fr !== "SIL nativa – Duo – Epalinges") {
    throw new Error(`${duo.key}: template.json variant name not applied, got "${duo.name.fr}"`);
  }
  // Lausanne SIMPLE 2026, from the SIL tariff sheet (ct/kWh excluding VAT):
  // energy, grid and Swissgrid items 22.71, Lausanne taxes 4.30, Vaud 0.624,
  // federal surcharge 2.3; with VAT 8.1%: 32.36 ct.
  const simple2026 = simple.tariff.components
    .find((c) => c.kind === "consumption")
    .rules.find((r) => r.when.dates && r.when.dates.from === "2026-01-01");
  if (!simple2026 || simple2026.price !== 0.3236) {
    throw new Error(`${simple.key} lausanne: expected 0.3236 CHF/kWh in 2026, got ${simple2026 && simple2026.price}`);
  }
  // One peak rule per price range, on working days only; off-peak everywhere else.
  const energy = duo.tariff.components.find((c) => c.kind === "consumption");
  const peaks = energy.rules.filter((r) => r.label === "peak");
  const workingDays = JSON.stringify(["mon", "tue", "wed", "thu", "fri"]);
  if (
    peaks.length !== 2 ||
    peaks.some(
      (r) =>
        JSON.stringify(r.when.weekdays) !== workingDays ||
        JSON.stringify(r.when.time) !== JSON.stringify([["08:00", "22:00"]]),
    )
  ) {
    throw new Error(`${duo.key}: the peak price must apply Monday to Friday 08:00-22:00`);
  }
  if (energy.fallback.label !== "off-peak" || energy.fallback.price >= peaks[peaks.length - 1].price) {
    throw new Error(`${duo.key}: the fallback must be the off-peak price`);
  }
  // The other providers keep the Gladys translation and the French defaults.
  const edf = v2.templates.find((t) => t.key === "edf-base" && t.variant === "6");
  if (!edf || edf.country !== "FR" || edf.power_unit !== "kVA" || edf.subscribed_power !== 6) {
    throw new Error("edf-base 6 kVA: expected FR, kVA and a subscribed power of 6");
  }
  console.log("✅ SIL: CH templates per municipality, Swissgrid items, DUO peak on working days only");
}

/**
 * A malformed template.json stops the build with an error naming the file.
 */
function checkMalformedTemplateJson() {
  console.log("\n📋 Checking the errors of a malformed template.json...");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "energy-contracts-"));
  try {
    fs.writeFileSync(path.join(dir, "template.json"), '{ "name": { "en": "x" }, }');
    let message = null;
    try {
      readMetadata(dir);
    } catch (error) {
      message = error.message;
    }
    if (message === null || !message.includes("template.json")) {
      throw new Error(`a malformed template.json must be named in the error, got: ${message}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log("✅ The error names the template.json file");
}

/**
 * A contract with a consumption-v2.js stops the build unless its template.json
 * says `"v2_only": true`: contracts.json would otherwise ship a wrong tariff.
 */
function checkConsumptionV2NeedsV2Only() {
  console.log("\n📋 Checking that a consumption-v2.js requires v2_only...");
  const name = '"name": { "en": "x" }';
  const cases = [
    ["no template.json", null, true],
    ["no v2_only", `{ ${name} }`, true],
    ["v2_only false", `{ ${name}, "v2_only": false }`, true],
    ["v2_only true", `{ ${name}, "v2_only": true }`, false],
  ];
  for (const [label, template, fails] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "energy-contracts-"));
    try {
      fs.writeFileSync(path.join(dir, "consumption-v2.js"), "module.exports = () => ({});");
      if (template !== null) {
        fs.writeFileSync(path.join(dir, "template.json"), template);
      }
      let message = null;
      try {
        readMetadata(dir);
      } catch (error) {
        message = error.message;
      }
      if (fails && (message === null || !message.includes("v2_only"))) {
        throw new Error(`consumption-v2.js with ${label}: expected a v2_only error, got: ${message}`);
      }
      if (!fails && message !== null) {
        throw new Error(`consumption-v2.js with ${label}: unexpected error: ${message}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log("✅ A consumption-v2.js without v2_only stops the build");
}

function checkPriceGaps() {
  console.log("\n📋 Checking the detection of periods without a price...");
  const row = (start_date, end_date) => ({ start_date, end_date });
  const complete = [row("2024-01-01", "2024-12-31"), row("2025-01-01", null)];
  const withGap = [row("2024-01-01", "2024-06-30"), row("2025-01-01", null)];
  const gaps = findPriceGaps({ 3: complete, 6: withGap, 9: [...withGap].reverse() });
  const expected = [{ from: "2024-07-01", to: "2024-12-31", variants: ["6", "9"] }];
  if (JSON.stringify(gaps) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected price gaps: ${JSON.stringify(gaps)}`);
  }
  console.log("✅ Periods without a price are found");
}

/**
 * Main test function
 */
function runTests() {
  console.log("🧪 Starting process-v2.test.js");
  console.log("=".repeat(50));

  try {
    // Step 1: Run the build (process.js writes contracts.json, then calls process-v2.js)
    console.log("📋 Step 1: Running process.js script...");
    execSync("node process.js", { stdio: "ignore" });
    console.log("✅ process.js executed successfully");

    // Step 2: contracts-v2.json against contracts.json
    const contractsPath = path.join(__dirname, "contracts.json");
    if (!fs.existsSync(contractsPath)) {
      throw new Error("contracts.json file was not created");
    }
    const contractsData = JSON.parse(fs.readFileSync(contractsPath, "utf-8"));
    const v2 = validateCatalogueV2(contractsData);
    checkSilTemplates(v2);

    // Step 3: template.json errors
    checkMalformedTemplateJson();
    checkConsumptionV2NeedsV2Only();
    checkPriceGaps();

    console.log("\n🎉 ALL TESTS PASSED!");
    console.log("=".repeat(50));
  } catch (error) {
    console.error("\n❌ TEST FAILED:");
    console.error(error.message);
    console.log("=".repeat(50));
    process.exit(1);
  }
}

// Run the tests
runTests();
