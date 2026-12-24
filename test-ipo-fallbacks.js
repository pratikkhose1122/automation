const assert = require('assert');

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'dummy-anon-key';

const { parseDates, toISODate } = require('./scrape-ipo');
const { isMissingLogo, resolveDbRowForLogo } = require('./patch-logos');
const { buildPatchedRegistrarFields, resolveMatchedPublishedIpo } = require('./patch-allotment');
const {
    inferRegistrarFromUrl,
    inferRegistrarFromText,
    isCloudflareChallenge,
    isValidIpoLogoUrl,
    extractIpPremiumIdFromUrl,
    resolveIpAssetLogoUrl,
    parseFlexibleIsoDate,
    parseIpo360IndexHtml,
    parseIpo360DetailHtml,
    parseIpoJiIndexHtml,
    parseIpoJiDetailHtml,
    parseInvestorGainIndexHtml,
    parseInvestorGainDetailHtml,
    createFallbackSession,
    enrichIpoDetailsFromFallbacks,
    discoverIposFromFallbacks,
} = require('./ipo-detail-sources');

const FIXTURE_IPO360_INDEX = `
<table><tbody>
  <tr class="gmp-row" data-board="Mainboard" data-status="upcoming">
    <td>
      <img src="https://www.ipo360.in/files/companies/shriram.png" alt="Shriram Logo">
      <a class="company-name" href="https://www.ipo360.in/company/shriram-food-industry-limited-ipo" data-name="shriram food industry limited ipo">Shriram Food IPO</a>
    </td>
    <td>₹0 0.00%</td><td>₹57</td><td>₹0 0.00%</td><td>₹52 - ₹57</td><td>₹57</td><td>28 Dec - 30 Dec</td><td>4 Jan</td>
  </tr>
  <tr class="gmp-row" data-board="SME" data-status="upcoming">
    <td>
      <img src="https://www.ipo360.in/files/companies/conceptia.webp" alt="Conceptia Logo">
      <a class="company-name" href="https://www.ipo360.in/company/conceptia-technologies-limited-ipo" data-name="conceptia technologies limited ipo">Conceptia IPO</a>
    </td>
    <td>₹0 0.00%</td><td>₹81</td><td>₹0 0.00%</td><td>₹77 - ₹81</td><td>₹81</td><td>28 Dec - 30 Dec</td><td>4 Jan</td>
  </tr>
</tbody></table>`;

const FIXTURE_IPO360_DETAIL = `
<div>
  <h3>Category Reservation</h3>
  <div style="width: 50%;" title="QIB: 50%"></div>
  <div style="width: 15%;" title="NII: 15%"></div>
  <div style="width: 35%;" title="Retail: 35%"></div>
  <div>Registrar & Lead Managers Registrar MUFG Intime India Lead Managers Choice Capital</div>
  <div>Shriram Food IPO Size Total ₹150.43 Cr Fresh Issue ₹120.79 Cr Offer For Sale ₹29.64 Cr</div>
  <table>
    <tr><th>Category</th><th>Lots</th><th>Shares</th><th>Amount</th></tr>
    <tr><td>Retail (Min)</td><td>1</td><td>260</td><td>₹14,820</td></tr>
    <tr><td>S-HNI (Min)</td><td>14</td><td>3,640</td><td>₹2,07,480</td></tr>
    <tr><td>B-HNI (Min)</td><td>68</td><td>17,680</td><td>₹10,07,760</td></tr>
  </table>
  <h2>4. Key Business Strengths</h2>
  <ul>
    <li><strong>Strategic location:</strong> Nagpur proximity to major paddy belts.</li>
    <li><strong>Storage depth:</strong> 50,000 MT facility at Nagpur.</li>
  </ul>
  <h2>5. Key Risk Factors</h2>
  <ul>
    <li>High working capital reliance during seasonal procurement.</li>
  </ul>
  <div class="card">
    <h2>Key Risk Factors</h2>
    <p class="leading-relaxed">Volatile export rice pricing can impact margins across quarters.</p>
  </div>
</div>`;

const FIXTURE_IPOJI_DETAIL = `
<meta property="og:image" content="https://media.ipoji.com/ipo/images/shriram-food-ipo-logo.png">
<h2 id="ipo-about-heading">About Shriram Food Industry</h2>
<p id="aboutCompany" class="companyDesc">Incorporated in 2014, Shriram Food Industry Limited functions as a B2B exporter of specialty rice products across global markets.</p>
<div>Registrar MUFG Intime India Pvt.Ltd. Lead manager Choice Capital</div>
<div>The IPO comprises a fresh issue of ₹120.84 crore and an offer for sale of ₹29.64 crore.</div>
<table>
  <tr><th>Application</th><th>Lots</th><th>Shares</th><th>Amount</th></tr>
  <tr><td>Retail (min)</td><td>1</td><td>260</td><td>₹14,820</td></tr>
  <tr><td>sHNI(min)</td><td>14</td><td>3640</td><td>₹2,07,480</td></tr>
  <tr><td>bHNI(min)</td><td>68</td><td>17680</td><td>₹10,07,760</td></tr>
</table>`;

const FIXTURE_IG_DETAIL = `
<meta property="og:image" content="https://www.chittorgarh.net/images/ipo/conceptia-logo.png">
<table>
  <tr><td>IPO Listing At</td><td>NSE SME</td></tr>
  <tr><td>Fresh Issue</td><td>₹21.07 Cr</td></tr>
  <tr><td>Offer for Sale</td><td>₹0 Cr</td></tr>
  <tr><td>Face Value</td><td>₹ 10 Per Equity Share</td></tr>
  <tr><td>Registrar</td><td>Integrated Registry Management Services</td></tr>
  <tr><td>Allotment Date</td><td>31st Dec 2026</td></tr>
  <tr><td>Listing Date</td><td>4th Jan 2027</td></tr>
</table>`;

async function runTests() {
    console.log('=== 1. Date & Year-Rollover Tests ===');
    const decToJan = parseDates('Dec 28 – Dec 30 Opens in 4 days', {}, { ALLOTMENT: 'Dec 31', LISTING: 'Jan 4' });
    assert.strictEqual(decToJan.open, '2026-12-28T00:00:00.000Z');
    assert.strictEqual(decToJan.close, '2026-12-30T00:00:00.000Z');
    assert.strictEqual(decToJan.allotment, '2026-12-31T00:00:00.000Z');
    assert.strictEqual(decToJan.listing, '2027-01-04T00:00:00.000Z');
    assert.strictEqual(parseFlexibleIsoDate('31st Dec 2026'), '2026-12-31T00:00:00.000Z');
    assert.strictEqual(toISODate('TBA'), null);
    console.log('  PASS: Front-page allotment/listing fallback & Dec -> Jan year rollover');

    console.log('\n=== 2. Registrar Inference & Allotment Backfill Tests ===');
    assert.strictEqual(inferRegistrarFromUrl('https://in.mpms.mufg.com/Initial_Offer/public-issues.html')?.registrar, 'Link Intime');
    assert.strictEqual(inferRegistrarFromUrl('https://ipostatus.kfintech.com/')?.registrar, 'KFintech');
    assert.strictEqual(inferRegistrarFromUrl('https://ipo.bigshareonline.com/IPO_Status.html')?.registrar, 'Bigshare');
    assert.strictEqual(inferRegistrarFromUrl('https://www.skylinerta.com/ipo.php')?.registrar, 'Skyline Financial');
    assert.strictEqual(inferRegistrarFromUrl('https://www.ipopremium.in/bids/create?ipo_id=1498'), null);
    assert.strictEqual(inferRegistrarFromText('MUFG Intime India Pvt.Ltd.')?.registrarId, 'linkintime');
    assert.strictEqual(inferRegistrarFromText('Integrated Registry')?.registrar, 'Integrated Registry');

    const baseRow = {
        basic: { name: 'Ecofuel Systems Ltd NSE SME', registrar: null },
        details: {},
        meta: { status: 'CLOSED', published: true },
    };
    const { updatedData } = buildPatchedRegistrarFields(baseRow, 'https://www.skylinerta.com/ipo.php', '2026-12-24T18:00:00Z');
    assert.strictEqual(updatedData.basic.registrar, 'Skyline Financial');
    assert.strictEqual(updatedData.basic.registrarId, 'skyline');
    assert.strictEqual(updatedData.details.registrarDetails.allotmentLink, 'https://www.skylinerta.com/ipo.php');

    // Never clobber an existing verified SME registrar
    const preserved = buildPatchedRegistrarFields(
        { basic: { name: 'Demo', registrar: 'Bigshare', registrarId: 'bigshare' }, details: { registrarDetails: { name: 'Bigshare Services' } } },
        'https://ipostatus.kfintech.com/',
        '2026-12-24T18:00:00Z'
    );
    assert.strictEqual(preserved.updatedData.basic.registrar, 'Bigshare');
    assert.strictEqual(preserved.updatedData.details.registrarDetails.name, 'Bigshare Services');
    console.log('  PASS: All 8 registrar URL rules & non-destructive backfill');

    console.log('\n=== 3. HTML Detail Parsers & Logo Validation ===');
    assert.strictEqual(isCloudflareChallenge(403, '<html><title>Just a moment...</title></html>'), true);
    assert.strictEqual(isCloudflareChallenge(200, '<h1>Verify you are human</h1>'), true);
    assert.strictEqual(isCloudflareChallenge(200, '<h1>Shriram Food Industry IPO</h1>'), false);
    assert.strictEqual(isValidIpoLogoUrl('https://www.ipoji.com/public/assets/logos/ipoji.png'), false);
    assert.strictEqual(isValidIpoLogoUrl('https://assets.ipopremium.in/images/ipo/1498.png'), true);
    assert.strictEqual(extractIpPremiumIdFromUrl('https://www.ipopremium.in/view/ipo/1498/shriram-food-industry-ltd'), '1498');

    const idx360 = parseIpo360IndexHtml(FIXTURE_IPO360_INDEX);
    assert.strictEqual(idx360.length, 2);
    assert.strictEqual(idx360[0].dates.listing, '2027-01-04T00:00:00.000Z');

    const det360 = parseIpo360DetailHtml(FIXTURE_IPO360_DETAIL, idx360[0]);
    assert.strictEqual(det360.registrar.registrar, 'Link Intime');
    assert.strictEqual(det360.freshIssueCr, 120.79);
    assert.strictEqual(det360.ofsCr, 29.64);
    assert.strictEqual(det360.lotDistribution.retailMinShare, 260);
    assert.strictEqual(det360.lotDistribution.bHniMinAmt, 1007760);
    assert.strictEqual(det360.reservation.qib, 50);
    assert.strictEqual(det360.strengths.length, 2);
    assert.strictEqual(det360.risks.length, 1);

    const detJi = parseIpoJiDetailHtml(FIXTURE_IPOJI_DETAIL);
    assert.strictEqual(detJi.logoUrl, 'https://media.ipoji.com/ipo/images/shriram-food-ipo-logo.png');
    assert.match(detJi.about, /Incorporated in 2014/);
    assert.strictEqual(detJi.lotDistribution.sHniMinShare, 3640);

    const detIg = parseInvestorGainDetailHtml(FIXTURE_IG_DETAIL);
    assert.strictEqual(detIg.registrar.registrar, 'Integrated Registry');
    assert.strictEqual(detIg.dates.allotment, '2026-12-31T00:00:00.000Z');
    assert.strictEqual(detIg.dates.listing, '2027-01-04T00:00:00.000Z');
    console.log('  PASS: IPO360, IPOJi, InvestorGain detail parsers & Cloudflare challenge detection');

    console.log('\n=== 4. Mocked Multi-Source Cascade & Discovery Fallback ===');
    const mockFetch = async (url, init = {}) => {
        if (url === 'https://assets.ipopremium.in/images/ipo/1498.png' && init.method === 'HEAD') {
            return { ok: true, status: 200, headers: { get: () => 'image/png' } };
        }
        if (url === 'https://www.ipo360.in/gmp') {
            return { ok: true, status: 200, text: async () => FIXTURE_IPO360_INDEX };
        }
        if (url === 'https://www.ipo360.in/company/shriram-food-industry-limited-ipo') {
            return { ok: true, status: 200, text: async () => FIXTURE_IPO360_DETAIL };
        }
        if (url === 'https://www.ipoji.com/ipo/current-ipo') {
            return { ok: true, status: 200, text: async () => '<a href="/ipo/shriram-food-industry-ipo">Shriram Food Industry IPO</a>' };
        }
        if (url === 'https://www.ipoji.com/ipo/upcoming-ipo') {
            return { ok: true, status: 200, text: async () => '<a href="/ipo/conceptia-technologies-ipo">Conceptia Technologies IPO</a>' };
        }
        if (url === 'https://www.ipoji.com/ipo/shriram-food-industry-ipo') {
            return { ok: true, status: 200, text: async () => FIXTURE_IPOJI_DETAIL };
        }
        if (url === 'https://www.investorgain.com/report/live-ipo-gmp/331/all/') {
            const payload = `2e:["$","$L32",null,{"resultData":{"reportTableData":[{"Name":"Shriram <span>IPO</span>","~ipo_name":"Shriram Food Industry","~IPO_Category":"IPO","Price (₹)":"57","~Srt_Open":"2026-12-28","~Srt_Close":"2026-12-30","~Srt_BoA_Dt":"2026-12-31","~Str_Listing":"2027-01-04","~urlrewrite_folder_name":"/gmp/shriram-food-industry-ipo/1893/"}]}}]`;
            return { ok: true, status: 200, text: async () => `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>` };
        }
        return { ok: false, status: 404, headers: { get: () => 'text/html' }, text: async () => 'Not Found' };
    };

    const session = createFallbackSession({ fetchImpl: mockFetch });
    const enriched = await enrichIpoDetailsFromFallbacks(
        {
            companyName: 'Shriram Food Industry Ltd',
            boardGroup: 'mainboard',
            detailUrl: 'https://www.ipopremium.in/view/ipo/1498/shriram-food-industry-ltd',
            basic: { name: 'Shriram Food Industry Ltd' },
            details: { about: 'Stealth Scraped Data' },
            pricing: { maxPrice: 57, faceValue: 0 },
            issue: { totalIssueCr: 150.43, freshIssueCr: 0, ofsCr: 0 },
            dates: { open: '2026-12-28T00:00:00.000Z', close: '2026-12-30T00:00:00.000Z', allotment: null, listing: '2027-01-04T00:00:00.000Z' },
        },
        session
    );

    assert.strictEqual(enriched.basic.logoUrl, 'https://assets.ipopremium.in/images/ipo/1498.png');
    assert.strictEqual(enriched.basic.registrar, 'Link Intime');
    assert.strictEqual(enriched.issue.freshIssueCr, 120.79);
    assert.strictEqual(enriched.issue.ofsCr, 29.64);
    assert.strictEqual(enriched.details.lotDistribution.retailMinShare, 260);
    assert.strictEqual(enriched.reservation.breakdown.length, 3);
    assert.match(enriched.details.about, /Incorporated in 2014/);
    assert.strictEqual(enriched.dates.allotment, '2026-12-31T00:00:00.000Z');
    assert.deepStrictEqual(enriched.sourcesUsed, ['ipopremium-cdn', 'ipo360', 'ipoji', 'investorgain']);

    const cdnUrl = await resolveIpAssetLogoUrl('https://www.ipopremium.in/view/ipo/1498/shriram', mockFetch);
    assert.strictEqual(cdnUrl, 'https://assets.ipopremium.in/images/ipo/1498.png');

    // Emergency discovery test
    const discovered = await discoverIposFromFallbacks(createFallbackSession({ fetchImpl: mockFetch }));
    assert.strictEqual(discovered.length, 2);
    assert.strictEqual(discovered[0].COMPANY, 'shriram food industry limited Mainboard');
    assert.strictEqual(discovered[1].boardGroup, 'sme');

    // DB logo & allotment matching helpers
    const dbSample = [
        { id: 'shriram-food-industry-mainboard', data: { meta: { status: 'UPCOMING', published: true }, basic: { name: 'Shriram Food Industry Ltd Mainboard', logoUrl: null } } },
        { id: 'conceptia-technologies-nse-sme', data: { meta: { status: 'UPCOMING', published: true }, basic: { name: 'Conceptia Technologies Ltd. NSE SME', logoUrl: 'https://assets.ipopremium.in/images/ipo/1495.png' } } },
    ];
    assert.strictEqual(isMissingLogo(dbSample[0]), true);
    assert.strictEqual(isMissingLogo(dbSample[1]), false);
    assert.strictEqual(resolveDbRowForLogo(dbSample, 'Shriram Food Industry Ltd\nMainboard', '')?.id, 'shriram-food-industry-mainboard');
    assert.strictEqual(resolveMatchedPublishedIpo(dbSample, 'Conceptia Technologies Ltd.\nNSE SME')?.id, 'conceptia-technologies-nse-sme');

    console.log('  PASS: Full 4-tier cascading enrichment, placeholder about replacement, emergency discovery, and DB matchers');
    console.log('\nALL RESILIENT PIPELINE FALLBACK TESTS PASSED.');
}

runTests().catch((err) => {
    console.error('TEST FAILED:', err);
    process.exit(1);
});
