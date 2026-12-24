require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { cleanName, isFuzzyMatch, GENERIC_INDUSTRY_WORDS } = require('./fuzzyMatch');
const { GMP_SOURCES, fetchGmpSource, parseMaxPriceText } = require('./gmp-sources');

const DAY_MS = 24 * 60 * 60 * 1000;
const EXTRA_STOPWORDS = new Set(['ipo', 'invit', 'reit', 'limited', 'ltd', 'india']);

function cleanText(v) {
    if (v === null || v === undefined) return '';
    return String(v).trim();
}

function parsePriceFallback(rawPrice) {
    return parseMaxPriceText(rawPrice);
}

function findGmpFieldFromRow(rowObj) {
    if (!rowObj || typeof rowObj !== 'object') return { raw: null, header: '', isDirectGmp: false };
    if (rowObj.noQuote === true) {
        return { raw: null, header: rowObj.isDirectGmp ? 'GMP' : '', isDirectGmp: Boolean(rowObj.isDirectGmp) };
    }
    if (rowObj.gmpRaw !== undefined) {
        return {
            raw: rowObj.gmpRaw,
            header: rowObj.isDirectGmp ? 'GMP' : (rowObj.__gmpHeader || ''),
            isDirectGmp: rowObj.isDirectGmp === true,
        };
    }
    if (rowObj.__gmpRaw) {
        return { raw: rowObj.__gmpRaw, header: rowObj.__gmpHeader || '', isDirectGmp: false };
    }
    for (const key of ['UNLISTED PRICE *', 'GMP RUMORS *', 'GMP']) {
        if (rowObj[key] !== undefined && rowObj[key] !== '') {
            return { raw: rowObj[key], header: key, isDirectGmp: key !== 'UNLISTED PRICE *' };
        }
    }
    for (const [k, v] of Object.entries(rowObj)) {
        if (/unlisted\s*price|est\.?\s*listing|gmp/i.test(k) && v !== undefined && v !== '') {
            return { raw: v, header: k, isDirectGmp: false };
        }
    }
    return { raw: null, header: '', isDirectGmp: false };
}

function normalizeNumberZero(num) {
    return num === 0 ? 0 : num;
}

function parseGmp(gmpInput, maxPrice, headerHint = '') {
    let raw = gmpInput;
    let header = headerHint;
    let isDirectGmp = false;
    let fallbackPctRaw = '';

    if (gmpInput && typeof gmpInput === 'object' && !Array.isArray(gmpInput)) {
        const found = findGmpFieldFromRow(gmpInput);
        raw = found.raw;
        header = found.header || headerHint;
        isDirectGmp = found.isDirectGmp;
        fallbackPctRaw = gmpInput.gmpPercentRaw || '';
    }
    if (raw === null || raw === undefined || raw === '') {
        return { value: 0, percent: 0, hasExplicitValue: false };
    }

    const str = cleanText(raw)
        .replace(/\u2212/g, '-')
        .replace(/₹|,/g, '')
        .trim();

    if (/^(?:-|–|—|--)$/.test(str) || /\b(tba|unavailable|no\s*quote|n\/a|not\s*available)\b/i.test(str)) {
        return { value: 0, percent: 0, hasExplicitValue: false };
    }

    const valMatch = str.match(/([+-]?\d+(?:\.\d+)?)/);
    if (!valMatch) return { value: 0, percent: 0, hasExplicitValue: false };

    const parsedNum = normalizeNumberZero(parseFloat(valMatch[1]));
    const pctSource = /%/.test(str) ? str : cleanText(fallbackPctRaw).replace(/\u2212/g, '-');
    const pctMatch = pctSource.match(/([+-]?\d+(?:\.\d+)?)\s*%/);
    const sitePct = pctMatch ? normalizeNumberZero(parseFloat(pctMatch[1])) : null;

    let isEstimatedListing = !isDirectGmp && /unlisted|est\.?\s*listing/i.test(header) && !/\bgmp\b/i.test(header);
    if (!isDirectGmp && maxPrice > 0 && sitePct !== null) {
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
        const gmpVal = normalizeNumberZero(Number((parsedNum - maxPrice).toFixed(2)));
        const gmpPct = normalizeNumberZero(Number(((gmpVal / maxPrice) * 100).toFixed(2)));
        return { value: gmpVal, percent: gmpPct, hasExplicitValue: true };
    }

    const gmpPct = parsedNum === 0
        ? 0
        : (sitePct !== null
            ? sitePct
            : (maxPrice > 0 ? normalizeNumberZero(parseFloat(((parsedNum / maxPrice) * 100).toFixed(2))) : 0));
    return { value: parsedNum, percent: gmpPct, hasExplicitValue: true };
}

function normalizeSegmentFromHint(boardHint, lowerRaw) {
    const combined = `${boardHint || ''} ${lowerRaw || ''}`.toLowerCase();
    if (combined.includes('sme')) {
        if (combined.includes('nse') && !combined.includes('bse')) return 'nse-sme';
        if (combined.includes('bse') && !combined.includes('nse')) return 'bse-sme';
        return 'sme';
    }
    if (combined.includes('mainboard') || /\bmb\b/.test(combined)) {
        return 'mainboard';
    }
    return '';
}

function buildCleanIpoIdentity(rawCompanyCell, boardHint = '') {
    const rawCompanyName = rawCompanyCell ? String(rawCompanyCell).replace(/\\n|\n/g, ' ').trim() : 'Unknown';
    const lowerRaw = rawCompanyName.toLowerCase();

    const seg = normalizeSegmentFromHint(boardHint, lowerRaw);
    let exchangeSuffix = '-mainboard';
    if (seg === 'nse-sme') exchangeSuffix = '-nse-sme';
    else if (seg === 'bse-sme' || seg === 'sme') exchangeSuffix = '-bse-sme';

    const strippedStatus = rawCompanyName
        .replace(/(closing|closes|open)\s+today/gi, ' ')
        .replace(/\bpre[-\s]?apply\b/gi, ' ')
        .replace(/\bawaiting\s+allotment\b/gi, ' ')
        .replace(/\btentative\b(?:[\s,&-]+(?:\bdates?\b|\bprice\b|\blot\b))*/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const cleanSlug = strippedStatus.toLowerCase()
        .replace(/\bnew\b/gi, '')
        .replace(/\bipo\b/gi, '')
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
    const boardGroup = seg ? (seg.includes('sme') ? 'sme' : 'mainboard') : '';
    return { id, companyName, rawCompanyName, lowerRaw, cleanSlug, boardGroup, seg };
}

function isListedOrHistorical(data) {
    const status = String(data?.meta?.status || '').toUpperCase();
    const listedPrice = Number(data?.listing?.listedPrice || 0);
    return status === 'LISTED' || listedPrice > 0;
}

function isPublishedRow(data) {
    const pub = data?.meta?.published;
    return pub === true || pub === 'true';
}

function getRowBoardGroup(row) {
    const id = String(row?.id || '').toLowerCase();
    if (id.endsWith('-sme')) return 'sme';
    if (id.endsWith('-mainboard')) return 'mainboard';

    const seg = `${row?.data?.basic?.segment || ''} ${row?.data?.basic?.name || ''}`.toLowerCase();
    if (/\bsme\b/.test(seg)) return 'sme';
    if (/\bmainboard\b/.test(seg)) return 'mainboard';
    return '';
}

function extractCollapsedDistinctive(name) {
    const cleaned = cleanName(String(name || '').replace(/\([^)]*\)/g, ' '));
    const tokens = cleaned
        .split(' ')
        .filter((w) => w && !GENERIC_INDUSTRY_WORDS.has(w) && !EXTRA_STOPWORDS.has(w));
    return tokens.join('');
}

/**
 * Matches GMP candidate names against DB rows while keeping fuzzyMatch.js untouched.
 * Falls back to exact collapsed-distinctive equality only for compound spacing variants
 * such as "Eco Fuel Systems" <-> "Ecofuel Systems".
 */
function isGmpCompanyMatch(candidateName, existingName) {
    if (isFuzzyMatch(candidateName, existingName)) return true;

    const joinedA = extractCollapsedDistinctive(candidateName);
    const joinedB = extractCollapsedDistinctive(existingName);
    return joinedA.length >= 4 && joinedA === joinedB;
}

function resolveExistingRow(allRows, identityOrId, legacyCompanyName = '') {
    const isIdentityObj = identityOrId && typeof identityOrId === 'object';
    const id = isIdentityObj ? identityOrId.id : identityOrId;
    const companyName = isIdentityObj ? identityOrId.companyName : legacyCompanyName;
    const cleanSlug = isIdentityObj ? identityOrId.cleanSlug : '';
    const boardGroup = isIdentityObj ? identityOrId.boardGroup : '';

    const exactRow = allRows.find((r) => r.id === id);
    if (exactRow && exactRow.data) {
        return exactRow;
    }

    // Check alternate SME exchange suffix (e.g., source says generic "SME" -> bse-sme while DB is nse-sme).
    if (boardGroup === 'sme' && cleanSlug) {
        const altMatches = allRows.filter(
            (r) => r?.data && !isListedOrHistorical(r.data) && (r.id === `${cleanSlug}-nse-sme` || r.id === `${cleanSlug}-bse-sme`)
        );
        if (altMatches.length === 1) {
            return altMatches[0];
        }
    }

    const candidates = allRows.filter((row) => {
        if (!row?.data || isListedOrHistorical(row.data)) return false;
        const rowGroup = getRowBoardGroup(row);
        if (boardGroup && rowGroup && boardGroup !== rowGroup) {
            return false;
        }
        const existingName = row.data?.basic?.name || row.data?.COMPANY || '';
        return Boolean(existingName) && isGmpCompanyMatch(companyName, existingName);
    });

    if (candidates.length === 1) {
        return candidates[0];
    }
    if (candidates.length > 1) {
        const publishedOnly = candidates.filter((c) => isPublishedRow(c.data));
        if (publishedOnly.length === 1) {
            return publishedOnly[0];
        }
        console.warn(`[GmpSync] Skipping ambiguous fuzzy match for "${companyName}" (${candidates.map((c) => c.id).join(', ')})`);
    }
    return null;
}

/**
 * Determines whether an active Supabase row belongs to the live current IPO window
 * (UPCOMING/OPEN/recent CLOSED within ~21 days) so legacy archival rows don't force
 * unnecessary fallback fetches on every cron run.
 */
function isCurrentWindowRow(row, nowMs = Date.now()) {
    const data = row?.data;
    if (!data || isListedOrHistorical(data) || !isPublishedRow(data)) {
        return false;
    }

    const dates = data.dates || {};
    const parsedDates = [dates.listing, dates.allotment, dates.close, dates.open]
        .map((v) => (v ? Date.parse(v) : NaN))
        .filter((ts) => Number.isFinite(ts));

    const minWindow = nowMs - 21 * DAY_MS;
    const maxWindow = nowMs + 60 * DAY_MS;

    if (parsedDates.length > 0) {
        return parsedDates.some((ts) => ts >= minWindow && ts <= maxWindow);
    }

    const status = String(data?.meta?.status || '').toUpperCase();
    if (status !== 'OPEN') return false;

    const lastTouch = Date.parse(data?.meta?.lastUpdated || data?.meta?.updatedAt || row.updated_at || '');
    return Number.isFinite(lastTouch) && lastTouch >= nowMs - 14 * DAY_MS;
}

function computeUpdatedGmpPayload(existingData, rawRow, nowIso) {
    const maxPrice = Number(existingData?.pricing?.maxPrice || 0)
        || Number(rawRow?.maxPrice || 0)
        || parsePriceFallback(rawRow?.priceRaw ?? rawRow?.['PRICE']);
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

/**
 * Queries GMP_SOURCES in priority order with lazy fallback: stops after Tier 1
 * if all current-window published IPOs have an explicit quote, and cascades down
 * the remaining sources whenever a site fails or an active IPO is missing/TBA.
 */
async function collectGmpUpdatesFromSources(allRows, options = {}) {
    const sources = options.sources || GMP_SOURCES;
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const fetchSourceFn = options.fetchSourceFn || fetchGmpSource;

    const currentWindowRows = allRows.filter((row) => isCurrentWindowRow(row, nowMs));
    const resolvedByDbId = new Map();
    const sourceResults = [];

    for (const sourceDef of sources) {
        const succeededCount = sourceResults.filter((s) => s.ok).length;
        const unresolvedCurrentCount = currentWindowRows.filter((row) => !resolvedByDbId.has(row.id)).length;

        if (succeededCount > 0 && unresolvedCurrentCount === 0) {
            break;
        }

        const result = await fetchSourceFn(sourceDef, {
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs,
            retries: options.retries,
            nowMs,
        });
        sourceResults.push(result);

        if (!result.ok) {
            console.warn(`[GmpSync] Source ${sourceDef.key} failed (${result.error}) in ${result.durationMs}ms; falling back.`);
            continue;
        }

        console.log(`[GmpSync] Source ${sourceDef.key} ok (${result.rows.length} rows, ${result.durationMs}ms).`);

        for (const candidateRow of result.rows) {
            const identity = buildCleanIpoIdentity(candidateRow.companyName, candidateRow.boardHint);
            const matchedRow = resolveExistingRow(allRows, identity);
            if (!matchedRow || !matchedRow.data || isListedOrHistorical(matchedRow.data)) {
                continue;
            }
            if (resolvedByDbId.has(matchedRow.id)) {
                continue;
            }

            const maxPrice = Number(matchedRow.data?.pricing?.maxPrice || 0)
                || Number(candidateRow.maxPrice || 0)
                || parsePriceFallback(candidateRow.priceRaw);
            const parsed = parseGmp(candidateRow, maxPrice);
            if (!parsed.hasExplicitValue) {
                continue;
            }

            resolvedByDbId.set(matchedRow.id, {
                matchedRow,
                rawRow: candidateRow,
                sourceKey: sourceDef.key,
                parsed,
            });
        }
    }

    const succeededSources = sourceResults.filter((s) => s.ok);
    if (succeededSources.length === 0) {
        const errSummary = sourceResults.map((s) => `${s.sourceKey}: ${s.error}`).join('; ');
        throw new Error(`All GMP sources failed (${errSummary})`);
    }

    return { resolvedByDbId, sourceResults, currentWindowCount: currentWindowRows.length };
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
    const { data: allRows, error: fetchErr } = await supabase.from('ipos').select('id, updated_at, data');
    if (fetchErr) {
        throw new Error(`Failed to fetch Supabase IPO rows: ${fetchErr.message}`);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const { resolvedByDbId, sourceResults, currentWindowCount } = await collectGmpUpdatesFromSources(allRows, { nowMs });

    console.log(
        `[GmpSync] Cascade resolved ${resolvedByDbId.size} active row(s) (currentWindow=${currentWindowCount}, sourcesTried=${sourceResults.length}).`
    );

    let updatedCount = 0;
    let skippedCount = 0;

    for (const { matchedRow, rawRow, sourceKey } of resolvedByDbId.values()) {
        const planned = computeUpdatedGmpPayload(matchedRow.data, rawRow, nowIso);
        if (!planned) {
            skippedCount++;
            continue;
        }

        if (dryRun) {
            console.log(
                `[GmpSync][DRY_RUN][${sourceKey}] Would update ${matchedRow.id}: ₹${planned.prevValue} (${planned.prevPercent}%) -> ₹${planned.gmp.value} (${planned.gmp.percent}%)`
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
            `[GmpSync][${sourceKey}] Updated ${matchedRow.id}: ₹${finalPayload.prevValue} (${finalPayload.prevPercent}%) -> ₹${finalPayload.gmp.value} (${finalPayload.gmp.percent}%)`
        );
        updatedCount++;
    }

    console.log(`[GmpSync] Done. Updated=${updatedCount}, Unchanged/Skipped=${skippedCount}.`);
}

if (require.main === module) {
    syncGmp().catch((err) => {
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
    isCurrentWindowRow,
    isGmpCompanyMatch,
    collectGmpUpdatesFromSources,
    syncGmp,
};
