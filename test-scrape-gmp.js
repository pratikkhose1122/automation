const assert = require('assert');
const { parseGmp, buildCleanIpoIdentity } = require('./scrape-ipo');
const { isFuzzyMatch, cleanName } = require('./fuzzyMatch');

console.log('=== 1. GMP Parser Tests ===');

// 1. Live UNLISTED PRICE * format (Encube Ethicals: 828 at max 658 => +170 / +25.84%)
const encubeGmp = parseGmp({ 'UNLISTED PRICE *': '₹828\n+25.8%' }, 658);
assert.strictEqual(encubeGmp.hasExplicitValue, true);
assert.strictEqual(encubeGmp.value, 170);
assert.strictEqual(encubeGmp.percent, 25.84);
console.log('  PASS: Encube Ethicals UNLISTED PRICE ₹828 (max ₹658) => GMP ₹170 (25.84%)');

// 2. Fractional UNLISTED PRICE * (Swara Baby Products: 112.5 at max 111 => +1.5 / +1.35%)
const swaraGmp = parseGmp({ 'UNLISTED PRICE *': '₹112.5\n+1.4%' }, 111);
assert.strictEqual(swaraGmp.hasExplicitValue, true);
assert.strictEqual(swaraGmp.value, 1.5);
assert.strictEqual(swaraGmp.percent, 1.35);
console.log('  PASS: Swara Baby Products UNLISTED PRICE ₹112.5 (max ₹111) => GMP ₹1.5 (1.35%)');

// 3. Par listing (Integris Medtech: 475 at max 475 => 0)
const integrisGmp = parseGmp({ 'UNLISTED PRICE *': '₹475' }, 475);
assert.strictEqual(integrisGmp.hasExplicitValue, true);
assert.strictEqual(integrisGmp.value, 0);
assert.strictEqual(integrisGmp.percent, 0);
console.log('  PASS: Integris Medtech UNLISTED PRICE ₹475 (max ₹475) => GMP ₹0 (explicit)');

// 4. Discount / negative GMP under UNLISTED PRICE *
const discountGmp = parseGmp({ 'UNLISTED PRICE *': '₹90\n-10.0%' }, 100);
assert.strictEqual(discountGmp.hasExplicitValue, true);
assert.strictEqual(discountGmp.value, -10);
assert.strictEqual(discountGmp.percent, -10);
console.log('  PASS: Discount UNLISTED PRICE ₹90 (max ₹100) => GMP -₹10 (-10%)');

// 5. Missing / dash / TBA preserves old value cleanly (hasExplicitValue = false)
for (const dash of ['–', '-', '--', 'TBA', '']) {
    const r = parseGmp({ 'UNLISTED PRICE *': dash }, 150);
    assert.strictEqual(r.hasExplicitValue, false, `Expected hasExplicitValue=false for "${dash}"`);
    assert.strictEqual(r.value, 0);
}
console.log('  PASS: Dash/TBA entries mark hasExplicitValue=false');

// 6. Legacy GMP RUMORS * format (direct GMP delta)
const legacyGmp = parseGmp({ 'GMP RUMORS *': '₹170 (+25.8%)' }, 658);
assert.strictEqual(legacyGmp.hasExplicitValue, true);
assert.strictEqual(legacyGmp.value, 170);
assert.strictEqual(legacyGmp.percent, 25.8);
console.log('  PASS: Legacy GMP RUMORS * format ₹170 (+25.8%) => ₹170');

// 7. Future-proof header rename using semantic __gmpRaw + % self-verification
const renamedEst = parseGmp({ __gmpRaw: '₹204\n+13.3%', __gmpHeader: 'INDICATIVE VALUE *' }, 180);
assert.strictEqual(renamedEst.value, 24);
assert.strictEqual(renamedEst.percent, 13.33);
const renamedDirect = parseGmp({ __gmpRaw: '₹24 (+13.3%)', __gmpHeader: 'GREY MARKET PREMIUM' }, 180);
assert.strictEqual(renamedDirect.value, 24);
console.log('  PASS: Renamed column header self-verification via percentage check');

// 8. TBA maxPrice safety under UNLISTED PRICE *
const noMaxPrice = parseGmp({ 'UNLISTED PRICE *': '₹475' }, 0);
assert.strictEqual(noMaxPrice.hasExplicitValue, false);
console.log('  PASS: UNLISTED PRICE * with maxPrice=0 safely defers update');

console.log('\n=== 2. Tentative ID Normalization & Fuzzy Dedup Tests ===');

const encube1 = buildCleanIpoIdentity('Encube Ethicals Ltd. (Mainboard)\nTentative Date');
const encube2 = buildCleanIpoIdentity('Encube Ethicals Ltd. (Mainboard)\nTentative Date, Price & Lot');
const encube3 = buildCleanIpoIdentity('Encube Ethicals Ltd.\nMainboard');
assert.strictEqual(encube1.id, 'encube-ethicals-mainboard');
assert.strictEqual(encube2.id, 'encube-ethicals-mainboard');
assert.strictEqual(encube3.id, 'encube-ethicals-mainboard');
assert.strictEqual(
    isFuzzyMatch('Encube Ethicals Ltd. (Mainboard) Tentative Date', 'Encube Ethicals Ltd. (Mainboard) Tentative Date, Price & Lot'),
    true
);
assert.strictEqual(
    isFuzzyMatch('Foodlink F&B Holdings (India) Ltd Tentative Price & Lot', 'Foodlink F&B Holdings (India) Ltd'),
    true
);
assert.strictEqual(
    cleanName('Integris Medtech Ltd (MAINBOARD) Tentative Dates'),
    'integris medtech mainboard'
);
// Ensure distinct companies still do NOT falsely match
assert.strictEqual(isFuzzyMatch('A J Packaging Ltd.', 'Knack Packaging Ltd.'), false);
assert.strictEqual(isFuzzyMatch('Encube Ethicals Ltd.', 'Sun Ethicals Ltd.'), false);
console.log('  PASS: Tentative subtitle stripping produces stable IDs and prevents duplicates without breaking dedup guards');

console.log('\nALL SCRAPER GMP & DEDUP TESTS PASSED.');
