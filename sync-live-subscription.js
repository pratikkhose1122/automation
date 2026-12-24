require('dotenv').config();
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());
const { createClient } = require('@supabase/supabase-js');
const { cleanName, isFuzzyMatch, GENERIC_INDUSTRY_WORDS } = require('./fuzzyMatch');
const { inferBoardHint } = require('./gmp-sources');
const { isCloudflareChallenge } = require('./ipo-detail-sources');
const {
    toIstDateStr,
    shiftIsoDay,
    parseCleanNum,
    parseCleanInt,
    computeAllotmentChances,
    createSubscriptionSession,
    collectSubscriptionFallbackForRow,
} = require('./subscription-sources');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://jhoyxtwvkbjbqkdypqcu.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

function getSupabaseClient() {
    if (!SUPABASE_KEY) {
        throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY / SUPABASE_ANON_KEY');
    }
    return createClient(SUPABASE_URL, SUPABASE_KEY);
}

/**
 * Determines whether a Supabase IPO row is eligible for live subscription updates
 * (or recent-closed self-healing when backfillDays > 1).
 */
function isEligibleSubscriptionRow(row, options = {}) {
    const todayIst = options.todayIst || toIstDateStr(new Date());
    const backfillDays = Number.isFinite(Number(options.backfillDays)) ? Number(options.backfillDays) : 1;
    const d = row?.data || {};
    const meta = d.meta || {};

    const isPublished = meta.published === true || meta.published === 'true';
    if (!isPublished) return false;

    const status = String(meta.status || '').toUpperCase();
    const listedPrice = Number(d.listing?.listedPrice || 0);
    if (status === 'LISTED' || listedPrice > 0) return false;

    const openDayIst = toIstDateStr(d.dates?.open);
    const closeDayIst = toIstDateStr(d.dates?.close);

    // STRICT UPCOMING GUARD (IST calendar day):
    if (openDayIst && openDayIst > todayIst) return false;
    if (status === 'UPCOMING' && (!openDayIst || openDayIst > todayIst)) return false;

    const minCloseDay = shiftIsoDay(todayIst, -backfillDays);
    if (closeDayIst) {
        return closeDayIst >= minCloseDay;
    }

    // Undated close rows: only allow recently opened OPEN rows (ignore stale historical OPEN rows)
    const minOpenDay = shiftIsoDay(todayIst, -14);
    return status === 'OPEN' && Boolean(openDayIst && openDayIst >= minOpenDay);
}

function extractCollapsedDistinctive(name) {
    return cleanName(String(name || '').replace(/\([^)]*\)/g, ' '))
        .split(' ')
        .filter((w) => w && !GENERIC_INDUSTRY_WORDS.has(w) && !['ipo', 'invit', 'reit'].includes(w))
        .join('');
}

function getRowBoardInfo(row) {
    const d = row?.data || {};
    const raw = `${d.basic?.category || ''} ${d.basic?.exchange || ''} ${row?.id || ''}`.toLowerCase();
    const boardGroup = raw.includes('sme') ? 'sme' : 'mainboard';
    const boardHint = inferBoardHint(raw) || boardGroup;
    return { boardGroup, boardHint };
}

/**
 * Resolves a scraped subscription card against the eligible IPO list using
 * exact clean match, fuzzy distinctive match, and collapsed compound fallback
 * while enforcing SME vs Mainboard separation.
 */
function resolveMatchedSubscriptionRow(rawName, boardHint, eligibleRows) {
    if (!rawName || !Array.isArray(eligibleRows) || eligibleRows.length === 0) return null;

    const cleanTarget = cleanName(rawName);
    const inferredHint = boardHint || inferBoardHint(rawName);
    const targetGroup = inferredHint && inferredHint.includes('sme') ? 'sme' : (inferredHint === 'mainboard' ? 'mainboard' : '');

    const filterByBoard = (rows) => {
        if (!targetGroup) return rows;
        const compatible = rows.filter((r) => getRowBoardInfo(r).boardGroup === targetGroup);
        return compatible.length > 0 ? compatible : rows;
    };

    const pickBestBoardHit = (hits) => {
        if (hits.length <= 1) return hits[0] || null;
        if (inferredHint === 'nse-sme' || inferredHint === 'bse-sme') {
            const exactEx = hits.find((r) => getRowBoardInfo(r).boardHint === inferredHint);
            if (exactEx) return exactEx;
        }
        return hits[0];
    };

    const pool = filterByBoard(eligibleRows);

    // 1. Exact cleaned name match
    const exactMatches = pool.filter((r) => {
        const rowName = r.data?.basic?.name || r.data?.COMPANY || '';
        const cleanRowName = cleanName(rowName);
        return cleanTarget && cleanRowName && cleanTarget === cleanRowName;
    });
    if (exactMatches.length > 0) return pickBestBoardHit(exactMatches);

    // 2. Fuzzy match
    const fuzzyMatches = pool.filter((r) => {
        const rowName = r.data?.basic?.name || r.data?.COMPANY || '';
        return rowName && isFuzzyMatch(rawName, rowName);
    });
    if (fuzzyMatches.length > 0) return pickBestBoardHit(fuzzyMatches);

    // 3. Collapsed distinctive token fallback (e.g. "Eco Fuel" <-> "Ecofuel")
    const joinedTarget = extractCollapsedDistinctive(rawName);
    if (joinedTarget.length >= 4) {
        const collapsedMatches = pool.filter((r) => {
            const rowName = r.data?.basic?.name || r.data?.COMPANY || '';
            return extractCollapsedDistinctive(rowName) === joinedTarget;
        });
        if (collapsedMatches.length > 0) return pickBestBoardHit(collapsedMatches);
    }

    return null;
}

/**
 * Classifies a card's tables cleanly into sharesTable, appsTable, and amountTable.
 * Inspects headers, institutional sub-rows (FII/DII/MF), and ALL row decimals/magnitudes
 * so integer QIB Offered Crores (e.g. "220") never cause amountTable to be dropped.
 */
function classifyCardTables(rawTables) {
    let sharesTable = null;
    let appsTable = null;
    let amountTable = null;
    const offeredAppliedCandidates = [];

    for (const trs of (rawTables || [])) {
        if (!Array.isArray(trs) || trs.length < 2) continue;
        const hRow = trs[0].map((c) => String(c || '').toUpperCase().trim());

        if (
            hRow.some((h) => h.includes('RESERVED')) &&
            hRow.some((h) => h.includes('APPLIED') || h.includes('APPLICATIONS'))
        ) {
            appsTable = trs;
            continue;
        }

        const hasOfferedOrDemand = hRow.some((h) => h.includes('OFFERED') || h.includes('DEMAND'));
        const hasTimes = hRow.some((h) => h.includes('TIMES'));
        if (!hasOfferedOrDemand && !hasTimes) continue;

        if (hRow.some((h) => h.includes('DEMAND') || h.includes('(CR)') || h.includes('CRORE') || h.includes('AMOUNT'))) {
            amountTable = trs;
            continue;
        }

        if (hRow.some((h) => h.includes('OFFERED')) && hasTimes) {
            const bodyRows = trs.slice(1);
            const hasInstitutionalSubRow = bodyRows.some((r) =>
                /\b(fii|fpi|dii|dfi|mutual\s*funds?|banks?|others?)\b/i.test(String(r[0] || ''))
            );
            const hasDecimalMagnitudeBelow50k = bodyRows.some((r) => {
                for (const cellIdx of [1, 2]) {
                    const cellStr = String(r[cellIdx] || '').replace(/₹|,/g, '').trim();
                    if (cellStr.includes('.')) {
                        const v = parseFloat(cellStr);
                        if (Number.isFinite(v) && v < 50000) return true;
                    }
                }
                return false;
            });

            if (hasInstitutionalSubRow || hasDecimalMagnitudeBelow50k) {
                amountTable = trs;
            } else {
                const maxCol1 = bodyRows.reduce((mx, r) => Math.max(mx, parseCleanNum(r[1])), 0);
                offeredAppliedCandidates.push({ trs, maxCol1 });
            }
        }
    }

    if (offeredAppliedCandidates.length > 0) {
        // Larger-magnitude offered values are shares (lakhs/crores of shares); smaller are crores amount
        offeredAppliedCandidates.sort((a, b) => b.maxCol1 - a.maxCol1);
        sharesTable = offeredAppliedCandidates[0].trs;
        if (!amountTable && offeredAppliedCandidates.length > 1) {
            const second = offeredAppliedCandidates[1];
            if (second.maxCol1 < 50000) {
                amountTable = second.trs;
            }
        }
    }

    return { sharesTable, appsTable, amountTable };
}

/**
 * Parses classified card tables into normalized flat subscription fields and detailed sub-tables.
 */
function parseCardSubscriptionData(card) {
    const sharesTable = card?.sharesTable || null;
    const appsTable = card?.appsTable || null;
    const amountTable = card?.amountTable || null;

    let flatRetail = 0;
    let flatHni = 0;
    let flatQib = 0;
    let flatTotal = 0;
    let flatEmployee = null;
    let flatShareholder = null;
    let byShares = null;

    if (sharesTable && sharesTable.length > 1) {
        const rows = [];
        for (let r = 1; r < sharesTable.length; r++) {
            const cells = sharesTable[r];
            if (!cells || cells.length < 4) continue;
            const cat = String(cells[0] || '').trim();
            const offered = parseCleanNum(cells[1]);
            const appliedOrDemand = parseCleanNum(cells[2]);
            const times = parseCleanNum(cells[3]);
            const catLower = cat.toLowerCase();

            // Match sub-tiers (sNII/bNII/2+/10+) BEFORE parent HNI/NII so sub-rows never clobber flatHni
            const isHniSubTier = /(?:^|\b)(?:s[-\s]?nii|b[-\s]?nii|s[-\s]?hni|b[-\s]?hni|small\s*hni|big\s*hni)(?:\b|$)|10\+|2\+|2-10|3-10/i.test(catLower);

            if (catLower.includes('qib')) {
                flatQib = times;
            } else if (!isHniSubTier && (catLower === 'hnis' || catLower === 'hni' || catLower === 'nii' || /^nii\b/.test(catLower) || /^hni\b/.test(catLower))) {
                flatHni = times;
            } else if (catLower.includes('retail') || catLower.includes('individual') || catLower === 'rii') {
                flatRetail = times;
            } else if (catLower.includes('total')) {
                flatTotal = times;
            } else if (catLower.includes('employee')) {
                flatEmployee = times;
            } else if (catLower.includes('shareholder')) {
                flatShareholder = times;
            }

            rows.push({ category: cat, offered, appliedOrDemand, times });
        }
        if (rows.length > 0) byShares = { rows };
    }

    let byApplications = null;
    if (appsTable && appsTable.length > 1) {
        const appData = {};
        for (let r = 1; r < appsTable.length; r++) {
            const cells = appsTable[r];
            if (!cells || cells.length < 4) continue;
            const catLower = String(cells[0] || '').toLowerCase();
            const reserved = parseCleanInt(cells[1]);
            const applied = parseCleanInt(cells[2]);
            const times = parseCleanNum(cells[3]);

            if (reserved <= 0 && applied <= 0 && times <= 0) continue;

            if (catLower.includes('10l+') || catLower.includes('>10') || catLower.includes('> 10') || catLower.includes('bhni') || catLower.includes('b-hni') || catLower.includes('bnii') || catLower.includes('b-nii') || catLower.includes('big hni')) {
                appData.bigHni = { reserved, applied, times };
            } else if (catLower.includes('2-10l') || catLower.includes('3-10l') || catLower.includes('<10') || catLower.includes('< 10') || catLower.includes('shni') || catLower.includes('s-hni') || catLower.includes('snii') || catLower.includes('s-nii') || catLower.includes('small hni') || catLower.includes('2+')) {
                appData.smallHni = { reserved, applied, times };
            } else if (catLower.includes('individual') || catLower.includes('retail')) {
                appData.retail = { reserved, applied, times };
            } else if (catLower.includes('employee') && (reserved > 0 || applied > 0)) {
                appData.employee = { reserved, applied, times };
            } else if (catLower.includes('shareholder') && (reserved > 0 || applied > 0)) {
                appData.shareholder = { reserved, applied, times };
            }
        }
        if (Object.keys(appData).length > 0) byApplications = appData;
    }

    let byAmount = null;
    if (amountTable && amountTable.length > 1) {
        const rows = [];
        for (let r = 1; r < amountTable.length; r++) {
            const cells = amountTable[r];
            if (!cells || cells.length < 4) continue;
            rows.push({
                category: String(cells[0] || '').trim(),
                offered: parseCleanNum(cells[1]),
                appliedOrDemand: parseCleanNum(cells[2]),
                times: parseCleanNum(cells[3]),
            });
        }
        if (rows.length > 0) byAmount = { rows };
    }

    return {
        summary: {
            retail: flatRetail,
            hni: flatHni,
            qib: flatQib,
            total: flatTotal,
            employee: flatEmployee,
            shareholder: flatShareholder,
        },
        byShares,
        byApplications,
        byAmount,
    };
}

/**
 * Detects stale Day-1 frozen `byAmount` payloads (e.g. `Total = 3.13x` while `Total = 108.72x` in `byShares`)
 * so they can be repaired cleanly without leaving mismatched Amount tab numbers.
 */
function isAmountFrozenDay1(byAmount, referenceTotal) {
    if (!byAmount || !Array.isArray(byAmount.rows) || byAmount.rows.length === 0) return false;
    const ref = Number(referenceTotal) || 0;
    if (ref <= 0) return false;

    const totalRow = byAmount.rows.find((r) => String(r.category || '').toLowerCase().includes('total'));
    if (!totalRow) return false;
    const amtTotal = Number(totalRow.times) || 0;
    if (amtTotal <= 0) return true;
    if (ref >= 5 && amtTotal < ref * 0.5) return true;
    if (Math.abs(amtTotal - ref) / ref > 0.35 && Math.abs(amtTotal - ref) >= 1.0) return true;
    return false;
}

function pickHigherPositive(existingVal, candidateVal) {
    const e = Number(existingVal) || 0;
    const c = Number(candidateVal) || 0;
    return c > 0 ? Math.max(c, e) : e;
}

/**
 * Merges existing Supabase subscription state with Tier-1 primary data (`ipopremium.in`)
 * and Tier-2/3/4 plain-HTTP fallback/enrichment (`InvestorGain -> IPO Ji -> IPO360`).
 */
function mergeSubscriptionData(existingSubInput, primarySub, fallbackSub, options = {}) {
    const nowIso = options.nowIso || new Date().toISOString();
    const existingSub = existingSubInput && typeof existingSubInput === 'object' ? { ...existingSubInput } : {};

    const primarySum = primarySub?.summary || {};
    const fallbackSum = fallbackSub?.summary || {};

    const refTotal = primarySum.total || existingSub.total || fallbackSum.total || 0;

    // Repair frozen Day-1 `byAmount` in existing or broken primary payloads
    const cleanExistingAmount = isAmountFrozenDay1(existingSub.byAmount, refTotal) ? null : (existingSub.byAmount || null);
    const cleanPrimaryAmount = isAmountFrozenDay1(primarySub?.byAmount, primarySum.total || refTotal) ? null : (primarySub?.byAmount || null);

    let retail = existingSub.retail || 0;
    let hni = existingSub.hni || 0;
    let qib = existingSub.qib || 0;
    let total = existingSub.total || 0;
    let employee = existingSub.employee ?? null;
    let shareholder = existingSub.shareholder ?? null;

    if (primarySub) {
        retail = primarySum.retail || retail;
        hni = primarySum.hni || hni;
        qib = primarySum.qib || qib;
        total = primarySum.total || total;
        if (primarySum.employee !== null && primarySum.employee !== undefined) employee = primarySum.employee;
        if (primarySum.shareholder !== null && primarySum.shareholder !== undefined) shareholder = primarySum.shareholder;
    } else if (fallbackSub) {
        // Fallback summary updates existing when DB has 0 or when fallback reflects newer/higher progress
        const existingIncomplete = total <= 0 || !existingSub.byShares?.rows?.length;
        if (existingIncomplete || (fallbackSum.total > total)) {
            retail = fallbackSum.retail > 0 ? Math.max(fallbackSum.retail, retail) : retail;
            hni = fallbackSum.hni > 0 ? Math.max(fallbackSum.hni, hni) : hni;
            qib = fallbackSum.qib > 0 ? Math.max(fallbackSum.qib, qib) : qib;
            total = fallbackSum.total > 0 ? Math.max(fallbackSum.total, total) : total;
        } else {
            retail = pickHigherPositive(retail, fallbackSum.retail);
            hni = pickHigherPositive(hni, fallbackSum.hni);
            qib = pickHigherPositive(qib, fallbackSum.qib);
            total = pickHigherPositive(total, fallbackSum.total);
        }
        if (employee === null && fallbackSum.employee > 0) employee = fallbackSum.employee;
        if (shareholder === null && fallbackSum.shareholder > 0) shareholder = fallbackSum.shareholder;
    }

    const hasTotalRow = (amt) => Boolean(amt?.rows?.some((r) => String(r.category || '').toLowerCase() === 'total'));
    const byShares = primarySub?.byShares || cleanOrPreferShares(existingSub.byShares, fallbackSub?.byShares, total);
    const byAmount =
        cleanPrimaryAmount ||
        (cleanExistingAmount && (hasTotalRow(cleanExistingAmount) || !hasTotalRow(fallbackSub?.byAmount))
            ? cleanExistingAmount
            : null) ||
        fallbackSub?.byAmount ||
        cleanExistingAmount ||
        null;
    const byApplications = primarySub?.byApplications || existingSub.byApplications || fallbackSub?.byApplications || null;
    const dayWise = fallbackSub?.dayWise || existingSub.dayWise || null;

    const allotmentChances = computeAllotmentChances(byApplications) || existingSub.allotmentChances || null;

    return {
        ...existingSub,
        retail,
        hni,
        qib,
        total,
        ...(employee !== null ? { employee } : {}),
        ...(shareholder !== null ? { shareholder } : {}),
        ...(byShares ? { byShares } : {}),
        ...(byApplications ? { byApplications } : {}),
        byAmount: byAmount || undefined,
        ...(dayWise ? { dayWise } : {}),
        ...(allotmentChances ? { allotmentChances } : {}),
        lastUpdated: nowIso,
        source: existingSub.source || 'NSE / BSE',
    };
}

function cleanOrPreferShares(existingByShares, fallbackByShares, latestTotal) {
    if (!existingByShares?.rows?.length) return fallbackByShares || null;
    if (!fallbackByShares?.rows?.length) return existingByShares;
    const exTotal = existingByShares.rows.find((r) => String(r.category || '').toLowerCase().includes('total'))?.times || 0;
    const fbTotal = fallbackByShares.rows.find((r) => String(r.category || '').toLowerCase().includes('total'))?.times || 0;
    if (fbTotal > exTotal || (latestTotal > exTotal && Math.abs(fbTotal - latestTotal) < 0.5)) {
        return fallbackByShares;
    }
    return existingByShares;
}

function canonicalizeJson(val) {
    if (Array.isArray(val)) return val.map(canonicalizeJson);
    if (val && typeof val === 'object') {
        const sorted = {};
        for (const k of Object.keys(val).sort()) {
            if (val[k] !== undefined) sorted[k] = canonicalizeJson(val[k]);
        }
        return sorted;
    }
    return val;
}

function stripVolatileSubFields(sub) {
    if (!sub || typeof sub !== 'object') return {};
    const { lastUpdated, ...rest } = sub;
    return canonicalizeJson(rest);
}

function hasMeaningfulSubChange(existingSub, nextSub) {
    return JSON.stringify(stripVolatileSubFields(existingSub)) !== JSON.stringify(stripVolatileSubFields(nextSub));
}

async function scrapeSubscriptionPage() {
    console.log('[LiveSub] Launching browser to scrape https://www.ipopremium.in/view/subscription ...');
    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36');
        await page.goto('https://www.ipopremium.in/view/subscription', { waitUntil: 'networkidle2', timeout: 35000 });

        const metaCheck = await page.evaluate(() => ({
            title: document.title || '',
            h1: document.querySelector('h1')?.innerText?.trim() || '',
        }));
        const challengeHtml = `<title>${metaCheck.title}</title><h1>${metaCheck.h1}</h1>`;
        if (isCloudflareChallenge(200, challengeHtml) || /verify you are human|just a moment/i.test(`${metaCheck.title} ${metaCheck.h1}`)) {
            console.warn('[LiveSub] ipopremium.in/view/subscription hit Cloudflare challenge — failing over cleanly to plain-HTTP sources.');
            return { cloudflareBlocked: true, cards: [] };
        }

        const rawCards = await page.evaluate(() => {
            const headings = Array.from(document.querySelectorAll('h4, h3')).filter((h) => h.innerText.trim());
            const results = [];

            for (const h of headings) {
                const rawName = h.innerText.trim();
                let parent = h.parentElement;
                while (parent && parent.querySelectorAll('table').length < 2 && parent !== document.body) {
                    parent = parent.parentElement;
                }
                if (!parent || parent === document.body) continue;

                const tables = Array.from(parent.querySelectorAll('table')).map((t) =>
                    Array.from(t.querySelectorAll('tr')).map((r) =>
                        Array.from(r.querySelectorAll('th, td')).map((c) => c.innerText.trim())
                    )
                );

                results.push({ rawName, rawTables: tables });
            }
            return results;
        });

        const cards = rawCards.map((c) => ({
            rawName: c.rawName,
            ...classifyCardTables(c.rawTables),
        }));

        return { cloudflareBlocked: false, cards };
    } finally {
        await browser.close();
    }
}

async function syncLiveSubscription(options = {}) {
    const cliArgs = new Set(process.argv.slice(2));
    const backfillRecent = Boolean(options.backfillRecent || cliArgs.has('--backfill-recent'));
    const backfillDays = Number.isFinite(Number(options.backfillDays))
        ? Number(options.backfillDays)
        : (backfillRecent ? 7 : (Number(process.env.BACKFILL_DAYS) || 1));
    const fastHttpOnly = Boolean(
        options.fastHttpOnly ||
        cliArgs.has('--http-only') ||
        String(process.env.FAST_HTTP_ONLY || '').toLowerCase() === 'true'
    );
    const dryRun = Boolean(options.dryRun || String(process.env.DRY_RUN || '').toLowerCase() === 'true');
    const supabase = options.supabaseClient || getSupabaseClient();
    const todayIst = options.todayIst || toIstDateStr(new Date());

    console.log(`[LiveSub] Starting real-time subscription synchronization (todayIst=${todayIst}, backfillDays=${backfillDays}, dryRun=${dryRun}, fastHttpOnly=${fastHttpOnly})...`);

    // 1. Fetch existing records FIRST so we don't waste time booting Chromium when 0 IPOs are active
    const { data: allRows, error: fetchErr } = await supabase.from('ipos').select('id, data');
    if (fetchErr) {
        console.error('[LiveSub] Failed to fetch Supabase rows:', fetchErr);
        return;
    }

    const eligibleRows = (allRows || []).filter((row) =>
        isEligibleSubscriptionRow(row, { todayIst, backfillDays })
    );
    console.log(`[LiveSub] Fetched ${allRows?.length || 0} rows; ${eligibleRows.length} eligible IPO(s) in current window.`);

    if (eligibleRows.length === 0) {
        console.log('[LiveSub] No eligible active/recent IPOs in window. Exiting cleanly without launching browser.');
        return;
    }

    // 2. Tier-1 primary scrape: ipopremium.in (with Cloudflare circuit breaker)
    let cards = [];
    if (!fastHttpOnly) {
        try {
            const pageResult = await (options.scrapePrimaryFn || scrapeSubscriptionPage)();
            cards = Array.isArray(pageResult?.cards) ? pageResult.cards : [];
            console.log(`[LiveSub] Scraped ${cards.length} IPO card(s) from ipopremium dashboard (cfBlocked=${Boolean(pageResult?.cloudflareBlocked)}).`);
        } catch (err) {
            console.warn(`[LiveSub] Primary ipopremium scrape failed (${err.message}); continuing with plain-HTTP fallback sources.`);
        }
    }

    // Map primary cards onto eligible Supabase rows
    const primaryByRowId = new Map();
    for (const card of cards) {
        const matchedRow = resolveMatchedSubscriptionRow(card.rawName, inferBoardHint(card.rawName), eligibleRows);
        if (!matchedRow) {
            console.log(`[LiveSub] Skipping card "${card.rawName}" (no eligible non-upcoming/non-listed match in current window).`);
            continue;
        }
        primaryByRowId.set(matchedRow.id, parseCardSubscriptionData(card));
    }

    // 3. Tier-2/3/4 plain-HTTP fallback + dayWise & frozen-byAmount enrichment across all eligible rows
    const session = options.fallbackSession || createSubscriptionSession();
    const nowIso = new Date().toISOString();
    let updatedCount = 0;
    let skippedCount = 0;

    for (const row of eligibleRows) {
        const ipoData = row.data || {};
        const matchedName = ipoData.basic?.name || row.id;
        const primarySub = primaryByRowId.get(row.id) || null;

        let fallbackSub = null;
        try {
            fallbackSub = await collectSubscriptionFallbackForRow(row, session);
        } catch (fbErr) {
            console.warn(`[LiveSub] Fallback warning for "${matchedName}": ${fbErr.message}`);
        }

        if (!primarySub && (!fallbackSub || fallbackSub.sourcesUsed.length === 0)) {
            skippedCount++;
            continue;
        }

        const mergedSub = mergeSubscriptionData(ipoData.subscription, primarySub, fallbackSub, { nowIso });
        if (mergedSub.byAmount === undefined) delete mergedSub.byAmount;

        if (!hasMeaningfulSubChange(ipoData.subscription, mergedSub)) {
            skippedCount++;
            continue;
        }

        const updatedData = {
            ...ipoData,
            subscription: mergedSub,
            updated_at: nowIso,
        };

        const srcSummary = [
            primarySub ? 'ipopremium' : null,
            ...(fallbackSub?.sourcesUsed || []),
        ].filter(Boolean).join('+');

        if (dryRun) {
            console.log(
                `[LiveSub][DRY_RUN] Would sync "${matchedName}" (${row.id}) via [${srcSummary}] -> Total=${mergedSub.total}x, Retail=${mergedSub.retail}x, HNI=${mergedSub.hni}x, QIB=${mergedSub.qib}x, byAmount=${mergedSub.byAmount?.rows?.length || 0} rows, dayWise=${mergedSub.dayWise?.length || 0} cats, apps=${mergedSub.byApplications ? 'yes' : 'no'}`
            );
            updatedCount++;
            continue;
        }

        const { error: upsertErr } = await supabase
            .from('ipos')
            .upsert({
                id: row.id,
                data: updatedData,
                updated_at: nowIso,
            });

        if (upsertErr) {
            console.error(`[LiveSub] Error upserting ${matchedName}:`, upsertErr);
        } else {
            updatedCount++;
            console.log(
                `[LiveSub] Synced "${matchedName}" [${srcSummary}] -> Total=${mergedSub.total}x, Retail=${mergedSub.retail}x, HNI=${mergedSub.hni}x, QIB=${mergedSub.qib}x, dayWise=${mergedSub.dayWise?.length || 0} cats`
            );
        }
    }

    console.log(`[LiveSub] Done. Updated=${updatedCount}, Unchanged/Skipped=${skippedCount}.`);
}

if (require.main === module) {
    syncLiveSubscription();
}

module.exports = {
    syncLiveSubscription,
    isEligibleSubscriptionRow,
    resolveMatchedSubscriptionRow,
    classifyCardTables,
    parseCardSubscriptionData,
    isAmountFrozenDay1,
    mergeSubscriptionData,
    hasMeaningfulSubChange,
};
