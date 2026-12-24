const assert = require('assert');
const {
    parseIpo360Html,
    parseIpoMasterHtml,
    parseIpoWizHtml,
    parseGmpTodayHtml,
    parseInvestorGainHtml,
    fetchGmpSource,
    GMP_SOURCES,
} = require('./gmp-sources');
const {
    parseGmp,
    buildCleanIpoIdentity,
    resolveExistingRow,
    isCurrentWindowRow,
    isGmpCompanyMatch,
    computeUpdatedGmpPayload,
    collectGmpUpdatesFromSources,
} = require('./sync-gmp');

const FIXTURE_IPO360 = `
<table>
  <thead>
    <tr>
      <th>Company</th><th>GMP</th><th>Est. List</th><th>GMP</th><th>Price</th><th>Est. Listing</th>
    </tr>
  </thead>
  <tbody>
    <tr class="gmp-row" data-board="SME" data-status="upcoming">
      <td><a class="company-name" data-name="conceptia technologies limited ipo">Conceptia IPO</a></td>
      <td>₹0 0.00%</td><td>₹81</td><td>₹0 0.00%</td><td>₹77 - ₹81</td><td>₹81</td>
    </tr>
    <tr class="gmp-row" data-board="Mainboard" data-status="open">
      <td><a class="company-name" data-name="supreet chemicals limited ipo">Supreet Chemicals IPO</a></td>
      <td>₹7 4.93%</td><td>₹149</td><td>₹7 4.93%</td><td>₹134 - ₹142</td><td>₹149</td>
    </tr>
    <tr class="gmp-row" data-board="SME" data-status="closed">
      <td><a class="company-name" data-name="eco fuel systems (india) limited ipo">Eco Fuel Systems IPO</a></td>
      <td>₹12 11.11%</td><td>₹120</td><td>₹12 11.11%</td><td>₹102 - ₹108</td><td>₹120</td>
    </tr>
    <tr class="gmp-row" data-board="Mainboard" data-status="upcoming">
      <td><a class="company-name" data-name="oswal cables limited ipo">Oswal Cables IPO</a></td>
      <td>₹1.75 1.65%</td><td>₹107.75</td><td>₹1.75 1.65%</td><td>₹100 - ₹106</td><td>₹107.75</td>
    </tr>
    <tr><td colspan="6">No IPO found matching your search.</td></tr>
  </tbody>
</table>`;

const FIXTURE_IPOMASTER = `
<table>
  <tr><th>IPO</th><th>GMP</th><th>GMP %</th><th>Est. listing</th><th>Price</th></tr>
  <tr><th><a href="/ipo/transline">Transline Technologies IPO</a><span><span>Mainboard</span> BSE,NSE</span></th><td>₹18</td><td>+6.79%</td><td>₹283</td><td>₹265</td></tr>
  <tr><th><a href="/ipo/discount">Discount Test IPO</a><span><span>Mainboard</span> NSE</span></th><td>−₹10</td><td>−5.00%</td><td>₹190</td><td>₹200</td></tr>
  <tr><th><a href="/ipo/conceptia">Conceptia Technologies IPO</a><span><span>SME</span> NSE</span></th><td>₹0</td><td>0.00%</td><td>₹81</td><td>₹81</td></tr>
  <tr><th><a href="/ipo/tba">Pending IPO</a><span><span>SME</span> BSE</span></th><td>—</td><td>—</td><td>—</td><td>₹50</td></tr>
</table>`;

const FIXTURE_IPOWIZ = `
<table>
  <tr><th>IPO</th><th>Rating</th><th>GMP</th><th>Issue price</th></tr>
  <tr><th><a href="/1">Transline Technologies</a><span>Mainboard</span></th><td></td><td>₹18 +6.8%</td><td>₹265</td></tr>
  <tr><th><a href="/2">Supreet Chemicals</a><span>Mainboard</span></th><td></td><td>₹5 +3.5%</td><td>₹142</td></tr>
  <tr><th><a href="/3">Maharaja Polyfab</a><span>BSE SME</span></th><td></td><td>₹0 0.0%</td><td>₹84</td></tr>
</table>`;

const FIXTURE_GMPTODAY = `
<meta name="gmp-built" content="2026-12-24T20:00:00+05:30">
<a class="row" data-group="sme" data-name="Conceptia Technologies" data-med="20" data-est="24.69">
  <span class="c-price">₹81</span><span class="c-gmp num">₹20</span>
</a>
<a class="row" data-group="mainboard" data-name="Oswal Cables Limited" data-med="0">
  <span class="c-price">₹106</span><span class="c-gmp num c-none">No quote</span>
</a>
<a class="row" data-group="mainboard" data-name="Sagar Defence Engineering" data-med="0.55" data-est="0.56">
  <span class="c-price">₹98</span><span class="c-gmp num">▼0.4₹0.55</span>
</a>`;

function makeInvestorGainFixture(rows) {
    const payload = `2e:["$","$L32",null,{"resultData":{"msg":1,"reportTableData":${JSON.stringify(rows)}}}]`;
    return `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`;
}

const FIXTURE_INVESTORGAIN = makeInvestorGainFixture([
    { Name: 'Conceptia <span>NSE SME</span>', '~ipo_name': 'Conceptia Technologies', '~IPO_Category': 'SME', 'Price (₹)': '81', '~max_gmp1': '50', '~gmp_percent_calc': '0.00' },
    { Name: 'Transline <span>IPO</span>', '~ipo_name': 'Transline Technologies', '~IPO_Category': 'IPO', 'Price (₹)': '265', '~max_gmp1': '18', '~gmp_percent_calc': '5.28' },
    { Name: 'Supreet <span>IPO</span>', '~ipo_name': 'Supreet Chemicals', '~IPO_Category': 'IPO', 'Price (₹)': '142', '~max_gmp1': '15', '~gmp_percent_calc': '4.93' },
    { Name: 'Sagar <span>IPO</span>', '~ipo_name': 'Sagar Defence Engineering', '~IPO_Category': 'IPO', 'Price (₹)': '98', '~max_gmp1': '27', '~gmp_percent_calc': '0.46' },
]);

async function runTests() {
    console.log('=== 1. HTML/JSON Source Adapter Tests ===');

    const rows360 = parseIpo360Html(FIXTURE_IPO360);
    assert.strictEqual(rows360.length, 4);
    assert.strictEqual(rows360[0].companyName, 'conceptia technologies limited ipo');
    assert.strictEqual(rows360[0].boardHint, 'sme');
    assert.strictEqual(rows360[3].gmpRaw, '₹1.75 1.65%');
    console.log('  PASS: IPO360 parser extracts data-name, boardHint, and desktop GMP/price');

    const rowsMaster = parseIpoMasterHtml(FIXTURE_IPOMASTER);
    assert.strictEqual(rowsMaster.length, 4);
    assert.strictEqual(rowsMaster[1].gmpRaw, '-₹10 -5.00%');
    assert.strictEqual(rowsMaster[2].boardHint, 'nse-sme');
    assert.strictEqual(rowsMaster[3].noQuote, true);
    console.log('  PASS: IPOMaster parser extracts negative Unicode GMP, NSE SME badge, and em-dash noQuote');

    const rowsWiz = parseIpoWizHtml(FIXTURE_IPOWIZ);
    assert.strictEqual(rowsWiz.length, 3);
    assert.strictEqual(rowsWiz[2].boardHint, 'bse-sme');
    console.log('  PASS: IPOwiz parser handles <th scope="row"> layout');

    const freshNowMs = Date.parse('2026-12-24T23:00:00+05:30');
    const rowsGmpToday = parseGmpTodayHtml(FIXTURE_GMPTODAY, freshNowMs);
    assert.strictEqual(rowsGmpToday.length, 3);
    assert.strictEqual(rowsGmpToday[1].noQuote, true, 'Oswal c-none No quote must be flagged unquoted even if data-med=0');
    assert.strictEqual(rowsGmpToday[2].gmpRaw, '0.55 (0.56%)');
    assert.throws(
        () => parseGmpTodayHtml(FIXTURE_GMPTODAY, Date.parse('2026-12-29T00:00:00+05:30')),
        /stale/i
    );
    console.log('  PASS: GMPToday parser enforces freshness window and honors c-none No quote guard');

    const rowsIG = parseInvestorGainHtml(FIXTURE_INVESTORGAIN);
    assert.strictEqual(rowsIG.length, 4);
    const translineIG = parseGmp(rowsIG[1], 265);
    assert.strictEqual(translineIG.value, 14, 'Should recover live ₹14 from 5.28% of ₹265 instead of peak ₹18');
    const sagarIG = parseGmp(rowsIG[3], 98);
    assert.strictEqual(sagarIG.value, 0.45, 'Should recover live ₹0.45 from 0.46% of ₹98 instead of peak ₹27');
    console.log('  PASS: InvestorGain SSR parser derives current GMP accurately from ~gmp_percent_calc');

    // Structure-drop guard: table without GMP column must fail loudly so cascade triggers fallback
    assert.throws(
        () => parseIpo360Html('<table><tr><th>Company</th><th>Price</th></tr><tr><td>X</td><td>100</td></tr></table>'),
        /header missing/i
    );
    assert.throws(
        () => parseIpoMasterHtml('<table><tr><th>IPO</th><th>GMP</th><th>Price</th></tr><tr><th><a>A</a></th><td>—</td><td>₹100</td></tr><tr><th><a>B</a></th><td>—</td><td>₹200</td></tr><tr><th><a>C</a></th><td>—</td><td>₹300</td></tr></table>'),
        /0 explicit numeric/i
    );
    console.log('  PASS: Structure-drop and regulatory blank-GMP validators fail fast');

    console.log('\n=== 2. GMP Parser & Edge Cases ===');
    assert.deepStrictEqual(parseGmp({ gmpRaw: '-₹10 -5.00%', isDirectGmp: true }, 200), {
        value: -10,
        percent: -5,
        hasExplicitValue: true,
    });
    assert.deepStrictEqual(parseGmp({ gmpRaw: '−₹0', isDirectGmp: true }, 100), {
        value: 0,
        percent: 0,
        hasExplicitValue: true,
    });
    for (const missing of ['—', 'Unavailable', 'No quote', 'TBA', 'N/A', '–']) {
        assert.strictEqual(parseGmp(missing, 100).hasExplicitValue, false, `Expected unquoted for "${missing}"`);
    }
    assert.strictEqual(parseGmp({ 'UNLISTED PRICE *': '₹828\n+25.8%' }, 658).value, 170);
    console.log('  PASS: Negative Unicode minus, zero normalization, unquoted tokens, and legacy format');

    console.log('\n=== 3. Entity Matching & Current-Window Filtering ===');
    const mockDbRows = [
        {
            id: 'conceptia-technologies-nse-sme',
            updated_at: '2026-12-24T11:00:00Z',
            data: {
                meta: { status: 'UPCOMING', published: true },
                dates: { open: '2026-12-28T00:00:00Z', close: '2026-12-30T00:00:00Z' },
                basic: { name: 'Conceptia Technologies Ltd. NSE SME', segment: 'SME' },
                pricing: { maxPrice: 81 },
                gmp: { value: 0, percent: 0, history: [] },
            },
        },
        {
            id: 'ecofuel-systems-nse-sme',
            updated_at: '2026-12-24T11:00:00Z',
            data: {
                meta: { status: 'CLOSED', published: true },
                dates: { open: '2026-12-21T00:00:00Z', close: '2026-12-23T00:00:00Z', listing: '2026-12-29T00:00:00Z' },
                basic: { name: 'Ecofuel Systems Ltd NSE SME', segment: 'SME' },
                pricing: { maxPrice: 108 },
                gmp: { value: 10, percent: 9.26, history: [] },
            },
        },
        {
            id: 'supreet-chemicals-mainboard',
            updated_at: '2026-12-24T11:00:00Z',
            data: {
                meta: { status: 'OPEN', published: true },
                dates: { open: '2026-12-22T00:00:00Z', close: '2026-12-24T00:00:00Z', listing: '2026-12-30T00:00:00Z' },
                basic: { name: 'Supreet Chemicals Ltd Mainboard', segment: 'Mainboard' },
                pricing: { maxPrice: 142 },
                gmp: { value: 13, percent: 9.15, history: [] },
            },
        },
        {
            id: 'old-closed-archive-2026',
            updated_at: '2026-11-01T00:00:00Z',
            data: {
                meta: { status: 'CLOSED', published: true },
                dates: {},
                basic: { name: 'Qualiance International', segment: 'Mainboard' },
                pricing: { maxPrice: 0 },
                gmp: { value: 0, percent: 0, history: [] },
            },
        },
        {
            id: 'stale-aug-open-row',
            updated_at: '2026-09-28T00:00:00Z',
            data: {
                meta: { status: 'OPEN', published: true },
                dates: { open: '2026-08-09T00:00:00Z', close: '2026-08-11T00:00:00Z' },
                basic: { name: 'Dhoot Transmission Limited', segment: 'Mainboard' },
                pricing: { maxPrice: 871 },
                gmp: { value: 255, percent: 29.28, history: [] },
            },
        },
    ];

    assert.strictEqual(isCurrentWindowRow(mockDbRows[0], freshNowMs), true);
    assert.strictEqual(isCurrentWindowRow(mockDbRows[1], freshNowMs), true);
    assert.strictEqual(isCurrentWindowRow(mockDbRows[3], freshNowMs), false, 'Archival row without dates must not force fallbacks');
    assert.strictEqual(isCurrentWindowRow(mockDbRows[4], freshNowMs), false, 'Stale Aug row must not force fallbacks');

    const ecoIdentity = buildCleanIpoIdentity('eco fuel systems (india) limited ipo', 'sme');
    assert.strictEqual(resolveExistingRow(mockDbRows, ecoIdentity)?.id, 'ecofuel-systems-nse-sme');

    const conceptiaIdentity = buildCleanIpoIdentity('conceptia technologies limited ipo', 'sme');
    assert.strictEqual(resolveExistingRow(mockDbRows, conceptiaIdentity)?.id, 'conceptia-technologies-nse-sme');

    // Mainboard candidate must NOT match an SME DB row
    const smeConflictIdentity = buildCleanIpoIdentity('conceptia technologies limited ipo', 'mainboard');
    assert.strictEqual(resolveExistingRow(mockDbRows, smeConflictIdentity), null);

    // Distinct companies must still never false-match
    assert.strictEqual(isGmpCompanyMatch('A J Packaging Ltd.', 'Knack Packaging Ltd.'), false);
    assert.strictEqual(isGmpCompanyMatch('Eco Fuel Systems (India)', 'Ecofuel Systems Ltd NSE SME'), true);
    console.log('  PASS: Compound spacing match, SME exchange resolution, board conflict guard, and current-window check');

    console.log('\n=== 4. Cascade Failover & Lazy Stop Tests ===');

    // Case A: Tier 1 covers all current-window IPOs -> stops after 1 fetch
    const triedA = [];
    const resA = await collectGmpUpdatesFromSources(mockDbRows, {
        nowMs: freshNowMs,
        fetchSourceFn: async (src) => {
            triedA.push(src.key);
            if (src.key === 'ipo360') {
                return { ok: true, sourceKey: 'ipo360', durationMs: 50, rows: rows360 };
            }
            throw new Error('Should not have fetched fallback when Tier 1 covered all active IPOs');
        },
    });
    assert.deepStrictEqual(triedA, ['ipo360']);
    assert.strictEqual(resA.resolvedByDbId.get('supreet-chemicals-mainboard').parsed.value, 7);
    assert.strictEqual(resA.resolvedByDbId.get('ecofuel-systems-nse-sme').parsed.value, 12);
    console.log('  PASS: Cascade stops after Tier 1 when all current-window IPOs are resolved');

    // Case B: Tier 1 fails (Cloudflare / layout drop), Tier 2 covers Conceptia & Supreet (5 vs 13) -> Tier 3/4 fill remaining Ecofuel
    const triedB = [];
    const resB = await collectGmpUpdatesFromSources(mockDbRows, {
        nowMs: freshNowMs,
        fetchSourceFn: async (src) => {
            triedB.push(src.key);
            if (src.key === 'ipo360') return { ok: false, sourceKey: 'ipo360', durationMs: 120, error: 'HTTP 403 Cloudflare challenge', rows: [] };
            if (src.key === 'ipomaster') return { ok: true, sourceKey: 'ipomaster', durationMs: 150, rows: rowsMaster };
            if (src.key === 'ipowiz') return { ok: true, sourceKey: 'ipowiz', durationMs: 140, rows: rowsWiz };
            if (src.key === 'gmptoday') {
                return {
                    ok: true,
                    sourceKey: 'gmptoday',
                    durationMs: 100,
                    rows: [
                        ...rowsGmpToday,
                        { source: 'gmptoday', companyName: 'Eco Fuel Systems (India)', boardHint: 'sme', priceRaw: '₹108', maxPrice: 108, gmpRaw: '12 (11.11%)', gmpPercentRaw: '11.11%', isDirectGmp: true, noQuote: false },
                    ],
                };
            }
            return { ok: false, sourceKey: src.key, durationMs: 10, error: 'unreachable', rows: [] };
        },
    });
    assert.deepStrictEqual(triedB, ['ipo360', 'ipomaster', 'ipowiz', 'gmptoday']);
    assert.strictEqual(resB.resolvedByDbId.get('conceptia-technologies-nse-sme').sourceKey, 'ipomaster');
    assert.strictEqual(resB.resolvedByDbId.get('supreet-chemicals-mainboard').sourceKey, 'ipowiz');
    assert.strictEqual(resB.resolvedByDbId.get('ecofuel-systems-nse-sme').sourceKey, 'gmptoday');
    console.log('  PASS: Partial & failed Tier fallback merges missing IPOs without overwriting higher Tiers');

    // Case C: All 5 sources fail -> throws fatal summary
    await assert.rejects(
        () => collectGmpUpdatesFromSources(mockDbRows, {
            nowMs: freshNowMs,
            fetchSourceFn: async (src) => ({ ok: false, sourceKey: src.key, durationMs: 10, error: '503 Service Unavailable', rows: [] }),
        }),
        /All GMP sources failed/
    );
    console.log('  PASS: All-sources-failed case fails explicitly');

    // Case D: fetchGmpSource retries once on 502 and stops immediately on Cloudflare 403
    let retryCalls = 0;
    const retryRes = await fetchGmpSource(GMP_SOURCES[0], {
        retries: 1,
        fetchImpl: async () => {
            retryCalls++;
            if (retryCalls === 1) return { status: 502, ok: false, text: async () => 'Bad Gateway' };
            return { status: 200, ok: true, text: async () => FIXTURE_IPO360 };
        },
    });
    assert.strictEqual(retryCalls, 2);
    assert.strictEqual(retryRes.ok, true);

    let cfCalls = 0;
    const cfRes = await fetchGmpSource(GMP_SOURCES[0], {
        retries: 2,
        fetchImpl: async () => {
            cfCalls++;
            return { status: 403, ok: false, text: async () => '<title>Just a moment...</title>' };
        },
    });
    assert.strictEqual(cfCalls, 1, 'Cloudflare challenge must not be retried');
    assert.strictEqual(cfRes.ok, false);
    assert.match(cfRes.error, /Cloudflare/i);
    console.log('  PASS: Transient 502 retry & immediate Cloudflare abort');

    // Case E: History append format check
    const upd = computeUpdatedGmpPayload(mockDbRows[2].data, rows360[1], '2026-12-24T17:45:00.000Z');
    assert.strictEqual(upd.gmp.value, 7);
    assert.strictEqual(upd.gmp.percent, 4.93);
    assert.strictEqual(upd.newHistory.length, 1);
    assert.strictEqual(upd.newHistory[0].estListingPrice, 149);
    console.log('  PASS: computeUpdatedGmpPayload builds exact Supabase history schema');

    console.log('\nALL MULTI-SOURCE SYNC-GMP TESTS PASSED.');
}

runTests().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
