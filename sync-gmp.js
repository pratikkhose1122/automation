require('dotenv').config();
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const { createClient } = require('@supabase/supabase-js');
const { isFuzzyMatch } = require('./fuzzyMatch');

const SOURCE_URL = 'https://www.ipopremium.in/';

function cleanText(v) {
    if (v === null || v === undefined) return '';
    return String(v).trim();
}

function parsePriceFallback(rawPrice) {
    const raw = cleanText(rawPrice).replace(/₹|,/g, '').trim();
    if (!raw || /tba/i.test(raw)) return 0;
    const rangeMatch = raw.match(/(\d+(?:\.\d+)?)\s*(?:to|[–—\-])\s*(\d+(?:\.\d+)?)/i);
    if (rangeMatch) return parseFloat(rangeMatch[2]) || 0;
    const singleMatch = raw.match(/(\d+(?:\.\d+)?)/);
    return singleMatch ? (parseFloat(singleMatch[1]) || 0) : 0;
}

function findGmpFieldFromRow(rowObj) {
    if (!rowObj || typeof rowObj !== 'object') return { raw: null, header: '' };
    if (rowObj.__gmpRaw) {
        return { raw: rowObj.__gmpRaw, header: rowObj.__gmpHeader || '' };
    }
    for (const key of ['UNLISTED PRICE *', 'GMP RUMORS *', 'GMP']) {
        if (rowObj[key] !== undefined && rowObj[key] !== '') {
            return { raw: rowObj[key], header: key };
        }
    }
    for (const [k, v] of Object.entries(rowObj)) {
        if (/unlisted\s*price|est\.?\s*listing|gmp/i.test(k) && v !== undefined && v !== '') {
            return { raw: v, header: k };
        }
    }
    return { raw: null, header: '' };
}

function parseGmp(gmpInput, maxPrice, headerHint = '') {
    let raw = gmpInput;
    let header = headerHint;
    if (gmpInput && typeof gmpInput === 'object' && !Array.isArray(gmpInput)) {
        const found = findGmpFieldFromRow(gmpInput);
        raw = found.raw;
        header = found.header || headerHint;
    }
    if (!raw) return { value: 0, percent: 0, hasExplicitValue: false };

    const str = cleanText(raw).replace(/₹|,/g, '');
    if (/tba/i.test(str) || str === '-' || str === '–' || str === '--') {
        return { value: 0, percent: 0, hasExplicitValue: false };
    }

    const valMatch = str.match(/([+-]?\d+(?:\.\d+)?)/);
    if (!valMatch) return { value: 0, percent: 0, hasExplicitValue: false };

    const parsedNum = parseFloat(valMatch[1]);
    const pctMatch = str.match(/\(?([+-]?\d+(?:\.\d+)?)\s*%\)?/);
    const sitePct = pctMatch ? parseFloat(pctMatch[1]) : null;

    let isEstimatedListing = /unlisted|est\.?\s*listing/i.test(header) && !/\bgmp\b/i.test(header);
    if (maxPrice > 0 && sitePct !== null) {
        const asEstPct = ((parsedNum - maxPrice) / maxPrice) * 100;
        const asDirectPct = (parsedNum / maxPrice) * 100;
        if (Math.abs(asEstPct - sitePct) <= 1.5 && Math.abs(asDirectPct - sitePct) > 1.5) {
            isEstimatedListing = true;
        } else if (Math.abs(asDirectPct - sitePct) <= 1.5 && Math.abs(asEstPct - sitePct) > 1.5) {
            isEstimatedListing = false;
        }
    }

    if (isEstimatedListing) {
        if (maxPrice <= 0) {
            return { value: 0, percent: 0, hasExplicitValue: false };
        }
        const gmpVal = Number((parsedNum - maxPrice).toFixed(2));
        const gmpPct = Number(((gmpVal / maxPrice) * 100).toFixed(2));
        return { value: gmpVal, percent: gmpPct, hasExplicitValue: true };
    }

    const gmpPct = sitePct !== null
        ? sitePct
        : (parsedNum !== 0 && maxPrice > 0 ? parseFloat(((parsedNum / maxPrice) * 100).toFixed(2)) : 0);
    return { value: parsedNum, percent: gmpPct, hasExplicitValue: true };
}

function buildCleanIpoIdentity(rawCompanyCell) {
    const rawCompanyName = rawCompanyCell ? String(rawCompanyCell).replace(/\\n|\n/g, ' ').trim() : 'Unknown';
    const lowerRaw = rawCompanyName.toLowerCase();

    let exchangeSuffix = '-mainboard';
    if (lowerRaw.includes('sme')) {
        const ex = lowerRaw.includes('nse') ? 'nse' : 'bse';
        exchangeSuffix = `-${ex}-sme`;
    }

    const strippedStatus = rawCompanyName
        .replace(/(closing|closes|open)\s+today/gi, ' ')
        .replace(/\bpre[-\s]?apply\b/gi, ' ')
        .replace(/\bawaiting\s+allotment\b/gi, ' ')
        .replace(/\btentative\b(?:[\s,&-]+(?:\bdates?\b|\bprice\b|\blot\b))*/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const cleanSlug = strippedStatus.toLowerCase()
        .replace(/\bnew\b/gi, '')
        .replace(/ltd\.?/gi, '')
        .replace(/limited/gi, '')
        .replace(/mainboard/gi, '')
        .replace(/sme/gi, '')
        .replace(/bse/gi, '')
        .replace(/nse/gi, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .trim();

    const id = `${cleanSlug || 'unknown'}${exchangeSuffix}`;
    const companyName = strippedStatus.split('-')[0].trim() || rawCompanyName.split('-')[0].trim();
    return { id, companyName, rawCompanyName, lowerRaw };
}

function isListedOrHistorical(data) {
    const status = String(data?.meta?.status || '').toUpperCase();
    const listedPrice = Number(data?.listing?.listedPrice || 0);
    return status === 'LISTED' || listedPrice > 0;
}

function resolveExistingRow(allRows, id, companyName) {
    const exactRow = allRows.find(r => r.id === id);
    if (exactRow && exactRow.data) {
        return exactRow;
    }

    const candidates = allRows.filter(row => {
        if (!row?.data || isListedOrHistorical(row.data)) return false;
        const existingName = row.data?.basic?.name || row.data?.COMPANY || '';
        return existingName && isFuzzyMatch(companyName, existingName);
    });

    // Fail-safe: skip ambiguous fuzzy matches instead of risking a wrong IPO update.
    if (candidates.length === 1) {
        return candidates[0];
    }
    if (candidates.length > 1) {
        console.warn(`[GmpSync] Skipping ambiguous fuzzy match for "${companyName}" (${candidates.map(c => c.id).join(', ')})`);
    }
    return null;
}

function computeUpdatedGmpPayload(existingData, rawRow, nowIso) {
    const maxPrice = Number(existingData?.pricing?.maxPrice || 0) || parsePriceFallback(rawRow['PRICE']);
    const scrapedGmp = parseGmp(rawRow, maxPrice);

    if (!scrapedGmp.hasExplicitValue) {
        return null;
    }

    const prevValue = Number(existingData?.gmp?.value || 0);
    const prevPercent = Number(existingData?.gmp?.percent || 0);

    // Never touch rows where both scraped and existing GMP are 0.
    if (scrapedGmp.value === 0 && prevValue === 0) {
        return null;
    }

    // Skip unchanged rows to avoid unnecessary writes and Realtime churn.
    if (scrapedGmp.value === prevValue && scrapedGmp.percent === prevPercent) {
        return null;
    }

    const existingHistory = Array.isArray(existingData?.gmp?.history)
        ? existingData.gmp.history
        : (Array.isArray(existingData?.gmp_history) ? existingData.gmp_history : []);
    const newHistory = [...existingHistory];

    const latestEntry = newHistory.length > 0 ? newHistory[newHistory.length - 1] : null;
    const isHistoryDifferent = !latestEntry || Number(latestEntry.gmp) !== scrapedGmp.value;
    if (isHistoryDifferent && (scrapedGmp.value !== 0 || newHistory.length > 0)) {
        newHistory.push({
            gmp: scrapedGmp.value,
            price: maxPrice || 0,
            gainPercent: scrapedGmp.percent,
            estListingPrice: (maxPrice || 0) + scrapedGmp.value,
            date: nowIso,
        });
    }

    const gmp = {
        value: scrapedGmp.value,
        percent: scrapedGmp.percent,
        updated: nowIso,
        history: newHistory,
    };

    return { gmp, newHistory, prevValue, prevPercent, maxPrice };
}

async function scrapeFrontPageGmpRows() {
    console.log(`[GmpSync] Launching headless browser for ${SOURCE_URL} ...`);
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
        const page = await browser.newPage();
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36'
        );

        const extractTable = async () => {
            await page
                .waitForSelector('table tbody tr a[href*="/view/ipo/"], table tr td.hm-c-name', { timeout: 20000 })
                .catch(() => {});
            return page.evaluate(() => {
                const tables = Array.from(document.querySelectorAll('table'));
                if (tables.length === 0) return [];

                const rows = Array.from(tables[0].querySelectorAll('tr'));
                if (rows.length <= 1) return [];
                const headers = Array.from(rows[0].querySelectorAll('th, td')).map(h => h.innerText.trim());

                const data = [];
                for (let i = 1; i < rows.length; i++) {
                    const cells = Array.from(rows[i].querySelectorAll('td'));
                    if (cells.length === 0) continue;
                    const rowData = {};
                    headers.forEach((header, index) => {
                        const cellText = cells[index] ? cells[index].innerText.trim() : '';
                        rowData[header] = cellText;
                        if (
                            /unlisted\s*price|est\.?\s*listing|gmp/i.test(header) ||
                            (cells[index] && cells[index].classList.contains('hm-c-gmp'))
                        ) {
                            rowData.__gmpRaw = cellText;
                            rowData.__gmpHeader = header;
                        }
                    });

                    if (!rowData.__gmpRaw) {
                        const gmpCell = rows[i].querySelector('td.hm-c-gmp');
                        if (gmpCell) {
                            rowData.__gmpRaw = gmpCell.innerText.trim();
                        }
                    }

                    data.push(rowData);
                }
                return data;
            });
        };

        await page.goto(SOURCE_URL, { waitUntil: 'networkidle2', timeout: 45000 });
        let rows = await extractTable();

        if (rows.length === 0) {
            const title = await page.title().catch(() => '');
            console.warn(`[GmpSync] Front page returned 0 rows (title="${title}"). Retrying once...`);
            await new Promise(r => setTimeout(r, 3000));
            await page.goto(SOURCE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
            rows = await extractTable();
        }

        return rows;
    } finally {
        await browser.close();
    }
}

async function syncGmp() {
    const dryRun = String(process.env.DRY_RUN || '').toLowerCase() === 'true';
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseKey) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY');
    }

    const supabase = createClient(supabaseUrl, supabaseKey);

    console.log(`[GmpSync] Fetching existing IPO rows from Supabase (dryRun=${dryRun})...`);
    const { data: allRows, error: fetchErr } = await supabase.from('ipos').select('id, data');
    if (fetchErr) {
        throw new Error(`Failed to fetch Supabase IPO rows: ${fetchErr.message}`);
    }

    const scrapedRows = await scrapeFrontPageGmpRows();
    if (scrapedRows.length === 0) {
        throw new Error('Front page scrape returned 0 IPO rows');
    }

    console.log(`[GmpSync] Parsed ${scrapedRows.length} front-page row(s). Comparing against ${allRows.length} DB row(s)...`);

    const nowIso = new Date().toISOString();
    let updatedCount = 0;
    let skippedCount = 0;
    let unmatchedCount = 0;

    for (const rawRow of scrapedRows) {
        const { id, companyName } = buildCleanIpoIdentity(rawRow['COMPANY']);
        const matchedRow = resolveExistingRow(allRows, id, companyName);

        if (!matchedRow || !matchedRow.data) {
            unmatchedCount++;
            continue;
        }

        if (isListedOrHistorical(matchedRow.data)) {
            skippedCount++;
            continue;
        }

        const planned = computeUpdatedGmpPayload(matchedRow.data, rawRow, nowIso);
        if (!planned) {
            skippedCount++;
            continue;
        }

        if (dryRun) {
            console.log(
                `[GmpSync][DRY_RUN] Would update ${matchedRow.id}: ₹${planned.prevValue} (${planned.prevPercent}%) -> ₹${planned.gmp.value} (${planned.gmp.percent}%)`
            );
            updatedCount++;
            continue;
        }

        // Re-read just before writing so concurrent updates (subscription, registrar, admin) are preserved.
        const { data: freshRow, error: freshErr } = await supabase
            .from('ipos')
            .select('data')
            .eq('id', matchedRow.id)
            .maybeSingle();

        if (freshErr || !freshRow || !freshRow.data) {
            console.warn(`[GmpSync] Skipping ${matchedRow.id}: fresh read failed (${freshErr?.message || 'missing'})`);
            skippedCount++;
            continue;
        }

        if (isListedOrHistorical(freshRow.data)) {
            skippedCount++;
            continue;
        }

        const finalPayload = computeUpdatedGmpPayload(freshRow.data, rawRow, nowIso);
        if (!finalPayload) {
            skippedCount++;
            continue;
        }

        const updatedData = {
            ...freshRow.data,
            gmp: finalPayload.gmp,
            gmp_history: finalPayload.newHistory,
            updated_at: nowIso,
        };

        const { error: updateErr } = await supabase
            .from('ipos')
            .update({ data: updatedData, updated_at: nowIso })
            .eq('id', matchedRow.id);

        if (updateErr) {
            console.error(`[GmpSync] Failed to update ${matchedRow.id}: ${updateErr.message}`);
            continue;
        }

        console.log(
            `[GmpSync] Updated ${matchedRow.id}: ₹${finalPayload.prevValue} (${finalPayload.prevPercent}%) -> ₹${finalPayload.gmp.value} (${finalPayload.gmp.percent}%)`
        );
        updatedCount++;
    }

    console.log(`[GmpSync] Done. Updated=${updatedCount}, Unchanged/Skipped=${skippedCount}, Unmatched=${unmatchedCount}.`);
}

if (require.main === module) {
    syncGmp().catch(err => {
        console.error('[GmpSync] Fatal error:', err.message);
        process.exit(1);
    });
}

module.exports = {
    parseGmp,
    buildCleanIpoIdentity,
    findGmpFieldFromRow,
    computeUpdatedGmpPayload,
    resolveExistingRow,
    syncGmp,
};

