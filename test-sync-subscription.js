const assert = require('assert');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'dummy-anon-key';

const {
    isEligibleSubscriptionRow,
    resolveMatchedSubscriptionRow,
    classifyCardTables,
    parseCardSubscriptionData,
    isAmountFrozenDay1,
    mergeSubscriptionData,
    hasMeaningfulSubChange,
    syncLiveSubscription,
} = require('./sync-live-subscription');

const {
    toIstDateStr,
    shiftIsoDay,
    computeAllotmentChances,
    parseInvestorGainSubIndexHtml,
    parseInvestorGainSubDetailHtml,
    parseIpoJiSubDetailHtml,
    parseIpo360SubStatusHtml,
    createSubscriptionSession,
    collectSubscriptionFallbackForRow,
} = require('./subscription-sources');

const FIXTURE_IG_INDEX = `
<table>
  <tr><th>Name</th><th>Total</th><th>QIB</th><th>SHNI</th><th>BHNI</th><th>NII</th><th>RII</th><th>IPO Size</th><th>IPO Price</th><th>Closing Date</th></tr>
  <tr>
    <td data-label="Name"><a href="/subscription/supreet-chemicals-ipo/1882/" title="Supreet Chemicals">Supreet Chemicals</a><span class="badge">IPO</span></td>
    <td data-label="Total"><b>45.24</b><br><small><b>24th Dec 17:55</b></small></td>
    <td data-label="QIB">29.01</td>
    <td data-label="SHNI">76.97</td>
    <td data-label="BHNI">149.90</td>
    <td data-label="NII">125.59</td>
    <td data-label="RII">20.07</td>
    <td data-label="IPO Size">₹400.00 Cr</td>
    <td data-label="IPO Price">142</td>
    <td data-label="Closing Date">24-12-2026</td>
  </tr>
  <tr>
    <td data-label="Name"><a href="/subscription/maharaja-polyfab-ipo/2417/" title="Maharaja Polyfab">Maharaja Polyfab</a><span class="badge">BSE SME</span></td>
    <td data-label="Total"><b>1.32</b><br><small><b>24th Dec 17:55</b></small></td>
    <td data-label="QIB">-</td>
    <td data-label="SHNI"></td>
    <td data-label="BHNI"></td>
    <td data-label="NII">0.80</td>
    <td data-label="RII">1.83</td>
    <td data-label="IPO Size">₹47.47 Cr</td>
    <td data-label="IPO Price">84</td>
    <td data-label="Closing Date">24-12-2026</td>
  </tr>
  <tr>
    <td data-label="Name"><a href="/subscription/upcoming-blank-ipo/9999/" title="Blank Dates Co">Blank Dates Co</a><span class="badge">IPO</span></td>
    <td data-label="Total"><b></b><br><small><b>24th Dec 17:55</b></small></td>
    <td data-label="QIB">-</td>
    <td data-label="SHNI">-</td>
    <td data-label="BHNI">-</td>
    <td data-label="NII">-</td>
    <td data-label="RII">-</td>
    <td data-label="IPO Size">₹100 Cr</td>
    <td data-label="IPO Price">100</td>
    <td data-label="Closing Date">29-12-2026</td>
  </tr>
</table>`;

const FIXTURE_IG_SUPREET_DETAIL = `
<html><body>
<script>self.__next_f.push([1,"36:T473,\\u003ctable\\u003e\\u003ctr\\u003e\\u003cth\\u003eInvestor Category\\u003c/th\\u003e\\u003cth\\u003eShares\\u003c/th\\u003e\\u003cth\\u003e% of Total Issue\\u003c/th\\u003e\\u003cth\\u003eMax Allottees\\u003c/th\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003ebNII \\u003e ₹10L\\u003c/td\\u003e\\u003ctd\\u003e28,16,902\\u003c/td\\u003e\\u003ctd\\u003e10%\\u003c/td\\u003e\\u003ctd\\u003e1,916\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003esNII\\u003c/td\\u003e\\u003ctd\\u003e14,08,450\\u003c/td\\u003e\\u003ctd\\u003e5%\\u003c/td\\u003e\\u003ctd\\u003e958\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eRetail\\u003c/td\\u003e\\u003ctd\\u003e98,59,154\\u003c/td\\u003e\\u003ctd\\u003e35%\\u003c/td\\u003e\\u003ctd\\u003e93,896\\u003c/td\\u003e\\u003c/tr\\u003e\\u003c/table\\u003e\\u003ctable\\u003e\\u003ctr\\u003e\\u003cth\\u003eDay\\u003c/th\\u003e\\u003cth\\u003eDate\\u003c/th\\u003e\\u003cth\\u003eQIB\\u003c/th\\u003e\\u003cth\\u003eNII\\u003c/th\\u003e\\u003cth\\u003eS-NII\\u003c/th\\u003e\\u003cth\\u003eB-NII\\u003c/th\\u003e\\u003cth\\u003eRII\\u003c/th\\u003e\\u003cth\\u003eTotal\\u003c/th\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eDay 1\\u003c/td\\u003e\\u003ctd\\u003e22nd Dec 2026\\u003c/td\\u003e\\u003ctd\\u003e1.42x\\u003c/td\\u003e\\u003ctd\\u003e0.68x\\u003c/td\\u003e\\u003ctd\\u003e0.43x\\u003c/td\\u003e\\u003ctd\\u003e0.80x\\u003c/td\\u003e\\u003ctd\\u003e0.51x\\u003c/td\\u003e\\u003ctd\\u003e0.80x\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eDay 2\\u003c/td\\u003e\\u003ctd\\u003e23rd Dec 2026\\u003c/td\\u003e\\u003ctd\\u003e2.03x\\u003c/td\\u003e\\u003ctd\\u003e4.65x\\u003c/td\\u003e\\u003ctd\\u003e2.86x\\u003c/td\\u003e\\u003ctd\\u003e5.55x\\u003c/td\\u003e\\u003ctd\\u003e2.03x\\u003c/td\\u003e\\u003ctd\\u003e2.59x\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eDay 3\\u003c/td\\u003e\\u003ctd\\u003e24th Dec 2026\\u003c/td\\u003e\\u003ctd\\u003e29.01x\\u003c/td\\u003e\\u003ctd\\u003e125.59x\\u003c/td\\u003e\\u003ctd\\u003e76.97x\\u003c/td\\u003e\\u003ctd\\u003e149.90x\\u003c/td\\u003e\\u003ctd\\u003e20.07x\\u003c/td\\u003e\\u003ctd\\u003e45.24x\\u003c/td\\u003e\\u003c/tr\\u003e\\u003c/table\\u003e\\u003ctable\\u003e\\u003ctr\\u003e\\u003cth\\u003eCategory\\u003c/th\\u003e\\u003cth\\u003eShares Offered\\u003c/th\\u003e\\u003cth\\u003eShares Bid\\u003c/th\\u003e\\u003cth\\u003eBid Amount (₹ Cr)\\u003c/th\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eQIB\\u003c/td\\u003e\\u003ctd\\u003e56,33,804\\u003c/td\\u003e\\u003ctd\\u003e16,34,60,850\\u003c/td\\u003e\\u003ctd\\u003e2,321.14\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eNII\\u003c/td\\u003e\\u003ctd\\u003e42,25,352\\u003c/td\\u003e\\u003ctd\\u003e53,06,69,055\\u003c/td\\u003e\\u003ctd\\u003e7,535.50\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003e-- Small NII\\u003c/td\\u003e\\u003ctd\\u003e14,08,450\\u003c/td\\u003e\\u003ctd\\u003e10,84,08,825\\u003c/td\\u003e\\u003ctd\\u003e1,539.41\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003e-- Big NII\\u003c/td\\u003e\\u003ctd\\u003e28,16,902\\u003c/td\\u003e\\u003ctd\\u003e42,22,60,230\\u003c/td\\u003e\\u003ctd\\u003e5,996.10\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eRII\\u003c/td\\u003e\\u003ctd\\u003e98,59,154\\u003c/td\\u003e\\u003ctd\\u003e19,78,66,095\\u003c/td\\u003e\\u003ctd\\u003e2,809.70\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eTotal\\u003c/td\\u003e\\u003ctd\\u003e1,97,18,310\\u003c/td\\u003e\\u003ctd\\u003e89,19,96,000\\u003c/td\\u003e\\u003ctd\\u003e12,666.34\\u003c/td\\u003e\\u003c/tr\\u003e\\u003c/table\\u003e"]);</script>
</body></html>`;

const FIXTURE_IPOJI_SUPREET = `
<table>
  <tr><th>Investor Category</th><th>Shares Offered</th><th>Maximum Allottees</th></tr>
  <tr><td>bHNI > ₹10L</td><td>28,16,902 (10%)</td><td>1,916</td></tr>
  <tr><td>sHNI < ₹10L</td><td>14,08,450 (5%)</td><td>958</td></tr>
  <tr><td>Retail</td><td>98,59,154 (35%)</td><td>93,897</td></tr>
</table>
<table>
  <tr><th colspan="2">As on</th><th>QIB</th><th>NII</th><th>bHNI</th><th>sHNI</th><th>Retail</th><th>Total</th></tr>
  <tr><td colspan="2">Shares Offered / Reserved</td><td>56,33,805</td><td>42,25,352</td><td>28,16,902</td><td>14,08,450</td><td>98,59,154</td><td>1,97,18,311</td></tr>
  <tr><td>Day 1</td><td>22-12-26 05:00 PM</td><td>1.42 x</td><td>0.68x</td><td>0.80x</td><td>0.43x</td><td>0.51 x</td><td>0.80 x</td></tr>
  <tr><td>Day 2</td><td>23-12-26 05:00 PM</td><td>2.03 x</td><td>4.65x</td><td>5.55x</td><td>2.86x</td><td>2.03 x</td><td>2.59 x</td></tr>
  <tr><td>Day 3</td><td>24-12-26 05:00 PM</td><td>29.01 x</td><td>125.59x</td><td>149.90x</td><td>76.97x</td><td>20.07 x</td><td>45.24 x</td></tr>
</table>
<table>
  <tr><th>Total No. of Applications</th><th>bHNI</th><th>sHNI</th><th>Retail</th></tr>
  <tr><td>17,66,887 (Approx)</td><td>30.52x</td><td>74.51x</td><td>17.34x</td></tr>
</table>`;

const FIXTURE_IPOJI_SME_BRACKETED = `
<table>
  <tr><th>Investor Category</th><th>Shares Offered</th><th>Maximum Allottees</th></tr>
  <tr><td>NII (HNI)</td><td>25,47,200</td><td>531</td></tr>
  <tr><td>Individual</td><td>25,60,000</td><td>800</td></tr>
</table>
<table>
  <tr><th colspan="2">As on</th><th>QIB / NII</th><th>Individual</th><th>Total</th></tr>
  <tr><td>Day 1</td><td>22-12-26</td><td>(0.33) x</td><td>0.40 x</td><td>0.36 x</td></tr>
</table>
<table>
  <tr><th>Total No. of Applications</th><th>bHNI</th><th>sHNI</th><th>Individual</th></tr>
  <tr><td>1,513</td><td>0x</td><td>0x</td><td>1.83x</td></tr>
</table>`;

async function runTests() {
    // 1. IST Date conversion tests (including admin 18:30Z UTC skew & null/undefined safety)
    assert.strictEqual(toIstDateStr(undefined), null, 'toIstDateStr(undefined) must return null, never today');
    assert.strictEqual(toIstDateStr(null), null);
    assert.strictEqual(toIstDateStr(''), null);
    assert.strictEqual(toIstDateStr('2026-12-27T18:30:00.000Z'), '2026-12-28');
    assert.strictEqual(toIstDateStr('2026-12-28T00:00:00.000Z'), '2026-12-28');
    assert.strictEqual(shiftIsoDay('2026-12-25', -1), '2026-12-24');

    // 2. Integer-crore byAmount table classification fix (Anjali Labtech offered="220" bug)
    const classifiedAnjali = classifyCardTables([
        [
            ['CATEGORY', 'OFFERED', 'APPLIED', 'TIMES'],
            ['QIBs', '4081634', '973595997', '238.53'],
            ['HNIs', '3061224', '390043458', '127.41'],
            ['Retail', '7142856', '189487647', '26.53'],
            ['Total', '14285714', '1553127102', '108.72'],
        ],
        [
            ['CATEGORY', 'RESERVED', 'APPLIED', 'TIMES'],
            ['Individual', '264550', '5573692', '21.07'],
            ['HNIs 2-10L', '2699', '292426', '108.35'],
            ['HNIs 10L+', '5399', '143453', '26.57'],
        ],
        [
            ['CATEGORY', 'OFFERED', 'APPLIED', 'TIMES'],
            ['QIBs', '220', '52476.60', '238.53'],
            ['HNIs', '165', '21022.65', '127.41'],
            ['Retail', '385', '10213.55', '26.53'],
            ['Total', '770', '83712.80', '108.72'],
        ],
    ]);
    assert(classifiedAnjali.sharesTable, 'sharesTable should be classified');
    assert(classifiedAnjali.appsTable, 'appsTable should be classified');
    assert(classifiedAnjali.amountTable, 'amountTable with integer OFFERED="220" must NOT be dropped');
    assert.strictEqual(classifiedAnjali.amountTable[1][1], '220');

    // Pure integer byAmount + byShares ordering robustness
    const classifiedAllInt = classifyCardTables([
        [
            ['CATEGORY', 'OFFERED', 'APPLIED', 'TIMES'],
            ['HNIs', '165', '1650', '10'],
            ['Total', '770', '7700', '10'],
        ],
        [
            ['CATEGORY', 'OFFERED', 'APPLIED', 'TIMES'],
            ['HNIs', '3061224', '30612240', '10'],
            ['Total', '14285714', '142857140', '10'],
        ],
    ]);
    assert.strictEqual(classifiedAllInt.sharesTable[1][1], '3061224');
    assert.strictEqual(classifiedAllInt.amountTable[1][1], '165');

    // 3. sNII/bNII never overwrites flatHni + byApplications label parsing
    const parsedSubOrder = parseCardSubscriptionData({
        sharesTable: [
            ['CATEGORY', 'OFFERED', 'APPLIED', 'TIMES'],
            ['QIB', '5633804', '163460850', '29.01'],
            ['NII', '4225352', '530669055', '125.59'],
            ['bNII', '2816902', '422260230', '149.90'],
            ['sNII', '1408450', '108408825', '76.97'],
            ['Retail', '9859154', '197866935', '20.07'],
            ['Total', '19718310', '891996840', '45.24'],
        ],
        appsTable: [
            ['CATEGORY', 'RESERVED', 'APPLIED', 'TIMES'],
            ['Retail', '93897', '1628603', '17.34'],
            ['< 10L (sNII)', '958', '71378', '74.51'],
            ['> 10L (bNII)', '1916', '58472', '30.52'],
        ],
        amountTable: classifiedAnjali.amountTable,
    });
    assert.strictEqual(parsedSubOrder.summary.hni, 125.59, 'sNII/bNII must not overwrite NII total');
    assert.strictEqual(parsedSubOrder.byApplications.smallHni.reserved, 958);
    assert.strictEqual(parsedSubOrder.byApplications.bigHni.reserved, 1916);

    // 4. Frozen Day-1 byAmount detector
    assert.strictEqual(
        isAmountFrozenDay1({ rows: [{ category: 'Total', offered: 770, appliedOrDemand: 2407.64, times: 3.13 }] }, 108.72),
        true
    );
    assert.strictEqual(
        isAmountFrozenDay1({ rows: [{ category: 'Total', offered: 61.57, appliedOrDemand: 243.05, times: 3.95 }] }, 3.95),
        false
    );

    // 5. Eligibility & Matching guards
    const mockRows = [
        { id: 'oswal-cables-mainboard', data: { meta: { status: 'UPCOMING', published: true }, basic: { name: 'Oswal Cables Ltd', category: 'Mainboard' }, dates: { open: '2026-12-27T18:30:00.000Z', close: '2026-12-29T18:30:00.000Z' } } },
        { id: 'dhoot-stale-open', data: { meta: { status: 'OPEN', published: true }, basic: { name: 'Dhoot Transmission Limited', category: 'Mainboard' }, dates: { open: '2026-08-09T18:30:00Z', close: '2026-08-11T18:30:00Z' } } },
        { id: 'supreet-chemicals-mainboard', data: { meta: { status: 'OPEN', published: true }, basic: { name: 'Supreet Chemicals Ltd', category: 'Mainboard' }, dates: { open: '2026-12-22T00:00:00.000Z', close: '2026-12-24T00:00:00.000Z' } } },
        { id: 'ecofuel-systems-nse-sme', data: { meta: { status: 'CLOSED', published: true }, basic: { name: 'Ecofuel Systems Ltd', category: 'SME', exchange: 'NSE SME' }, dates: { open: '2026-12-21T00:00:00.000Z', close: '2026-12-23T00:00:00.000Z' } } },
    ];
    assert.strictEqual(isEligibleSubscriptionRow(mockRows[0], { todayIst: '2026-12-27', backfillDays: 1 }), false, 'Oswal blocked on Dec 27');
    assert.strictEqual(isEligibleSubscriptionRow(mockRows[0], { todayIst: '2026-12-28', backfillDays: 1 }), true, 'Oswal eligible on Dec 28 IST even when UTC is 27T18:30Z');
    assert.strictEqual(isEligibleSubscriptionRow({ id: 'legacy-closed', data: { meta: { status: 'CLOSED', published: true }, dates: {} } }, { todayIst: '2026-12-25', backfillDays: 7 }), false, 'Undated historical CLOSED row must be excluded');
    assert.strictEqual(isEligibleSubscriptionRow({ id: 'legacy-open', data: { meta: { status: 'OPEN', published: true }, dates: {} } }, { todayIst: '2026-12-25', backfillDays: 7 }), false, 'Undated historical OPEN row must be excluded');
    assert.strictEqual(isEligibleSubscriptionRow(mockRows[1], { todayIst: '2026-12-24', backfillDays: 1 }), false, 'Ancient August OPEN row ignored');
    assert.strictEqual(resolveMatchedSubscriptionRow('Dhoot Transmission', 'mainboard', mockRows.filter((r) => isEligibleSubscriptionRow(r, { todayIst: '2026-12-24', backfillDays: 1 }))), null);
    assert.strictEqual(resolveMatchedSubscriptionRow('Eco Fuel Systems NSE SME', 'nse-sme', mockRows)?.id, 'ecofuel-systems-nse-sme');

    // 6. InvestorGain + IPO Ji + IPO360 parsers
    const igIdx = parseInvestorGainSubIndexHtml(FIXTURE_IG_INDEX);
    assert.strictEqual(igIdx.length, 3);
    assert.strictEqual(igIdx[0].summary.total, 45.24);
    assert.strictEqual(igIdx[1].boardHint, 'bse-sme');
    assert.strictEqual(igIdx[2].summary.total, 0, 'Timestamp 24 must NOT leak into empty Total cell');

    const igDetail = parseInvestorGainSubDetailHtml(FIXTURE_IG_SUPREET_DETAIL, igIdx[0]);
    assert.strictEqual(igDetail.dayWise.length, 6);
    assert.strictEqual(igDetail.dayWise.find((r) => r.category === 'Total')['DAY 3'], 45.24);
    assert.strictEqual(igDetail.byAmount.rows[0].offered, 80);
    assert.strictEqual(igDetail.byAmount.rows[0].appliedOrDemand, 2321.14);
    assert.strictEqual(igDetail.maxAllottees.retail, 93896);

    // InvIT table without explicit Total row must synthesize Total cleanly
    const igNoTotalHtml = `<script>self.__next_f.push([1,"\\u003ctable\\u003e\\u003ctr\\u003e\\u003cth\\u003eCategory\\u003c/th\\u003e\\u003cth\\u003eShares Offered\\u003c/th\\u003e\\u003cth\\u003eShares Bid\\u003c/th\\u003e\\u003cth\\u003eBid Amount (₹ Cr)\\u003c/th\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eQIB\\u003c/td\\u003e\\u003ctd\\u003e1,56,24,997\\u003c/td\\u003e\\u003ctd\\u003e2,64,19,191\\u003c/td\\u003e\\u003ctd\\u003e383.08\\u003c/td\\u003e\\u003c/tr\\u003e\\u003ctr\\u003e\\u003ctd\\u003eNII\\u003c/td\\u003e\\u003ctd\\u003e1,30,20,848\\u003c/td\\u003e\\u003ctd\\u003e1,05,16,712\\u003c/td\\u003e\\u003ctd\\u003e152.49\\u003c/td\\u003e\\u003c/tr\\u003e\\u003c/table\\u003e"]);</script>`;
    const igNoTotalParsed = parseInvestorGainSubDetailHtml(igNoTotalHtml, { maxPrice: 145 });
    const synthTot = igNoTotalParsed.byAmount.rows.find((r) => r.category === 'Total');
    assert(synthTot && synthTot.times > 1.2 && synthTot.offered > 400, 'Missing Total row in amount table must be synthesized');

    // Existing byAmount lacking Total row upgrades cleanly when fallback has synthesized Total
    const upgradedAmount = mergeSubscriptionData(
        { total: 1.3, byAmount: { rows: [{ category: 'HNIs', offered: 188.8, appliedOrDemand: 152.49, times: 0.81 }] } },
        null,
        { summary: { total: 1.3 }, byAmount: igNoTotalParsed.byAmount }
    );
    assert.strictEqual(upgradedAmount.byAmount.rows.length, 3);
    assert.strictEqual(upgradedAmount.byAmount.rows.find((r) => r.category === 'Total').times, 1.29);

    const jiDetail = parseIpoJiSubDetailHtml(FIXTURE_IPOJI_SUPREET);
    assert.strictEqual(jiDetail.dayWise.find((r) => r.category === 'Retail')['DAY 3'], 20.07);
    assert.strictEqual(jiDetail.byApplications.retail.reserved, 93897);
    assert.strictEqual(jiDetail.byApplications.retail.times, 17.34);

    const jiSmeBracketed = parseIpoJiSubDetailHtml(FIXTURE_IPOJI_SME_BRACKETED);
    assert.strictEqual(jiSmeBracketed.dayWise, null, 'Bracketed SME QIB/NII row must be skipped in favor of InvestorGain');
    assert.strictEqual(jiSmeBracketed.byApplications.retail.reserved, 800);
    assert.strictEqual(jiSmeBracketed.byApplications.retail.applied, Math.round(800 * 1.83));

    assert.strictEqual(parseIpo360SubStatusHtml('<table><tr><th>Company</th><th>Total Sub</th></tr><tr><td>No active IPO subscriptions found.</td><td></td></tr></table>').length, 0);

    // 7. End-to-end mocked failover cascade: ipopremium Cloudflare blocked -> InvestorGain + IPO Ji
    const mockFetch = async (url) => {
        if (url.includes('investorgain.com/report/ipo-subscription-live')) {
            return { ok: true, status: 200, text: async () => FIXTURE_IG_INDEX };
        }
        if (url.includes('investorgain.com/subscription/supreet-chemicals-ipo')) {
            return { ok: true, status: 200, text: async () => FIXTURE_IG_SUPREET_DETAIL };
        }
        if (url.includes('ipoji.com/ipo/current-ipo')) {
            return { ok: true, status: 200, text: async () => '<a href="/ipo/supreet-chemicals-ipo">Supreet Chemicals IPO</a>' };
        }
        if (url.includes('ipoji.com/ipo/supreet-chemicals-ipo')) {
            return { ok: true, status: 200, text: async () => FIXTURE_IPOJI_SUPREET };
        }
        return { ok: false, status: 404, text: async () => 'Not found' };
    };

    const fbSession = createSubscriptionSession({ fetchImpl: mockFetch });
    const fbSupreet = await collectSubscriptionFallbackForRow(
        { id: 'supreet-chemicals-mainboard', data: { basic: { name: 'Supreet Chemicals Ltd', category: 'Mainboard' }, pricing: { maxPrice: 142 } } },
        fbSession
    );
    assert(fbSupreet.sourcesUsed.includes('investorgain'));
    assert(fbSupreet.sourcesUsed.includes('ipoji'));
    assert.strictEqual(fbSupreet.byAmount.rows.length, 6);
    assert.strictEqual(fbSupreet.dayWise.length, 6);
    assert.strictEqual(fbSupreet.byApplications.retail.times, 17.34);

    // Merge repair test: existing had frozen Day-1 byAmount + no dayWise; fallback fixes both
    const repaired = mergeSubscriptionData(
        {
            retail: 26.53,
            hni: 127.41,
            qib: 238.53,
            total: 108.72,
            byShares: { rows: [{ category: 'Total', offered: 14285714, appliedOrDemand: 1553127102, times: 108.72 }] },
            byAmount: { rows: [{ category: 'Total', offered: 770, appliedOrDemand: 2407.64, times: 3.13 }] },
        },
        null,
        fbSupreet
    );
    assert.strictEqual(repaired.total, 108.72, 'Must keep higher existing shares total');
    assert.strictEqual(repaired.byAmount.rows.find((r) => r.category === 'Total').times, 45.24, 'Frozen Day-1 byAmount replaced');
    assert(repaired.dayWise.length > 0, 'dayWise populated');
    assert.strictEqual(computeAllotmentChances(repaired.byApplications).retail.text, '1 out of 17');

    // Mocked Supabase sync test verifying idempotent no-op + failover write
    const upserted = [];
    const fakeSupabase = {
        from: () => ({
            select: async () => ({
                data: [
                    {
                        id: 'supreet-chemicals-mainboard',
                        data: {
                            basic: { name: 'Supreet Chemicals Ltd', category: 'Mainboard' },
                            pricing: { maxPrice: 142 },
                            dates: { open: '2026-12-22T00:00:00.000Z', close: '2026-12-24T00:00:00.000Z' },
                            meta: { status: 'OPEN', published: true },
                            subscription: { retail: 0, hni: 0, qib: 0, total: 0 },
                        },
                    },
                ],
                error: null,
            }),
            upsert: async (payload) => {
                upserted.push(payload);
                return { error: null };
            },
        }),
    };

    await syncLiveSubscription({
        todayIst: '2026-12-24',
        supabaseClient: fakeSupabase,
        scrapePrimaryFn: async () => ({ cloudflareBlocked: true, cards: [] }),
        fallbackSession: createSubscriptionSession({ fetchImpl: mockFetch }),
    });
    assert.strictEqual(upserted.length, 1);
    assert.strictEqual(upserted[0].data.subscription.total, 45.24);
    assert.strictEqual(upserted[0].data.subscription.dayWise.length, 6);
    assert.strictEqual(hasMeaningfulSubChange(upserted[0].data.subscription, { ...upserted[0].data.subscription, lastUpdated: '2099-01-01' }), false);

    console.log('ALL RESILIENT SUBSCRIPTION PIPELINE TESTS PASSED.');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
