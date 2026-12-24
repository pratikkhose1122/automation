/**
 * subscription-sources.js — Ordered plain-HTTP fallback & enrichment adapters
 * for Indian IPO live bidding subscription, day-wise trends, and allotment chances.
 *
 * Sources (zero Puppeteer / Chromium, zero CAPTCHA bypass):
 *   1. InvestorGain (/report/ipo-subscription-live/333/all/ + /subscription/<slug>/<id>/)
 *      — live multiples (Total, QIB, NII, sNII, bNII, RII), dayWise trend,
 *        Shares Offered/Bid/Amount (₹ Cr), Max Allottees.
 *   2. IPO Ji (/ipo/current-ipo + /ipo/<slug>)
 *      — dayWise trend, Shares Offered, Max Allottees & Approx Applications multiples.
 *   3. IPO360 (/subscription-status)
 *      — summary live subscription multiples (Total, QIB, NII, bHNI, sHNI, Retail).
 */

const { cleanName, isFuzzyMatch } = require('./fuzzyMatch');
const {
    decodeHtmlEntities,
    stripHtml,
    parseMaxPriceText,
    inferBoardHint,
} = require('./gmp-sources');
const {
    fetchTextClean,
    matchIndexEntry,
    parseIpoJiIndexHtml,
} = require('./ipo-detail-sources');

const DEFAULT_TIMEOUT_MS = 10000;
const INVESTORGAIN_SUB_INDEX_URL = 'https://www.investorgain.com/report/ipo-subscription-live/333/all/';
const IPOJI_CURRENT_URL = 'https://www.ipoji.com/ipo/current-ipo';
const IPO360_SUB_STATUS_URL = 'https://www.ipo360.in/subscription-status';

function toIstDateStr(dateInput) {
    if (dateInput === null || dateInput === undefined || dateInput === '') return null;
    const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(dt.getTime())) return null;
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: 'Asia/Kolkata',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).formatToParts(dt);
        const map = {};
        for (const p of parts) map[p.type] = p.value;
        if (!map.year || !map.month || !map.day) return null;
        return `${map.year}-${map.month}-${map.day}`;
    } catch {
        return dt.toISOString().slice(0, 10);
    }
}

function shiftIsoDay(dayStr, deltaDays) {
    if (!dayStr || !/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) return null;
    const baseMs = Date.parse(`${dayStr}T00:00:00.000Z`);
    if (!Number.isFinite(baseMs)) return null;
    return new Date(baseMs + deltaDays * 86400000).toISOString().slice(0, 10);
}

function parseCleanNum(val) {
    if (val === null || val === undefined) return 0;
    const cleaned = decodeHtmlEntities(String(val))
        .replace(/[₹,\s]/g, '')
        .replace(/x$/i, '')
        .trim();
    if (!cleaned || /^(?:-|–|—|--|tba|n\/?a)$/i.test(cleaned)) return 0;
    const match = cleaned.match(/([+-]?\d+(?:\.\d+)?)/);
    return match ? (parseFloat(match[1]) || 0) : 0;
}

function parseCleanInt(val) {
    if (val === null || val === undefined) return 0;
    const cleaned = decodeHtmlEntities(String(val)).replace(/[^\d]/g, '').trim();
    return cleaned ? (parseInt(cleaned, 10) || 0) : 0;
}

function computeAllotmentChances(byApplications) {
    if (!byApplications || typeof byApplications !== 'object') return null;

    const formatChance = (times) => {
        if (!times || times <= 0) {
            return { text: 'N/A', ratio: 0, percent: 0, isGuaranteed: false };
        }
        if (times <= 1.0) {
            return { text: '100% Guaranteed', ratio: 1, percent: 100, isGuaranteed: true };
        }
        const ratio = Math.round(times);
        const percent = Number(((1 / times) * 100).toFixed(2));
        return {
            text: `1 out of ${ratio}`,
            ratio,
            percent,
            isGuaranteed: false,
        };
    };

    return {
        retail: formatChance(
            byApplications.retail?.times ||
            (byApplications.retail?.reserved ? byApplications.retail.applied / byApplications.retail.reserved : 0)
        ),
        smallHni: formatChance(
            byApplications.smallHni?.times ||
            (byApplications.smallHni?.reserved ? byApplications.smallHni.applied / byApplications.smallHni.reserved : 0)
        ),
        bigHni: formatChance(
            byApplications.bigHni?.times ||
            (byApplications.bigHni?.reserved ? byApplications.bigHni.applied / byApplications.bigHni.reserved : 0)
        ),
    };
}

function extractTables(html) {
    return String(html || '').match(/<table\b[\s\S]*?<\/table>/gi) || [];
}

function extractTableRows(tableHtml) {
    const trMatches = String(tableHtml || '').match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
    return trMatches.map((trHtml) => {
        const cellMatches = trHtml.match(/<t[hd]\b[\s\S]*?<\/t[hd]>/gi) || [];
        return {
            trHtml,
            cellHtmls: cellMatches,
            cells: cellMatches.map(stripHtml),
        };
    });
}

function normalizeBoardGroup(boardHint, textHint = '') {
    if (boardHint === 'nse-sme' || boardHint === 'bse-sme' || boardHint === 'sme') return 'sme';
    if (boardHint === 'mainboard') return 'mainboard';
    return /\bsme\b/i.test(textHint) ? 'sme' : 'mainboard';
}

function canonicalSubCategoryLabel(rawCat) {
    const lower = String(rawCat || '').replace(/^[-\s•]+/, '').toLowerCase().trim();
    if (!lower) return rawCat;
    if (lower.includes('qib')) return 'QIBs';
    if (lower.includes('small nii') || lower.includes('s-nii') || lower.includes('snii') || lower.includes('shni') || lower.includes('2+')) return 'sHNI';
    if (lower.includes('big nii') || lower.includes('b-nii') || lower.includes('bnii') || lower.includes('bhni') || lower.includes('10+')) return 'bHNI';
    if (lower === 'nii' || lower === 'hni' || lower === 'hnis' || lower.startsWith('nii ') || lower.includes('nii (')) return 'HNIs';
    if (lower === 'rii' || lower.includes('retail') || lower.includes('individual')) return 'Retail';
    if (lower.includes('employee')) return 'Employees';
    if (lower.includes('shareholder')) return 'Shareholders';
    if (lower.includes('total')) return 'Total';
    return String(rawCat || '').replace(/^[-\s•]+/, '').trim();
}

function canonicalDayWiseLabel(headerCell) {
    const upper = String(headerCell || '').toUpperCase().trim();
    if (!upper) return '';
    if (upper === 'QIB' || upper === 'QIBS') return 'QIB';
    if (upper === 'S-NII' || upper === 'SNII' || upper === 'SHNI' || upper === 'S-HNI') return 'sNII';
    if (upper === 'B-NII' || upper === 'BNII' || upper === 'BHNI' || upper === 'B-HNI') return 'bNII';
    if (upper === 'NII' || upper === 'HNI' || upper === 'HNIS' || upper === 'QIB / NII') return 'NII';
    if (upper === 'RII' || upper === 'RETAIL' || upper === 'INDIVIDUAL' || upper === 'RETAIL/IND') return 'Retail';
    if (upper === 'EMPLOYEE' || upper === 'EMPLOYEES') return 'Employees';
    if (upper === 'SHAREHOLDER' || upper === 'SHAREHOLDERS') return 'Shareholders';
    if (upper === 'TOTAL') return 'Total';
    return String(headerCell || '').trim();
}

function convertDayRowsToSeries(dayEntries, categoryCols) {
    if (!Array.isArray(dayEntries) || dayEntries.length === 0 || !Array.isArray(categoryCols) || categoryCols.length === 0) {
        return null;
    }
    const dayKeys = [];
    for (const d of dayEntries) {
        if (!dayKeys.includes(d.dayLabel)) dayKeys.push(d.dayLabel);
    }

    const series = [];
    for (const cat of categoryCols) {
        const label = canonicalDayWiseLabel(cat);
        if (!label) continue;
        const entry = { category: label };
        let hasAnyNonZero = false;
        for (const dayKey of dayKeys) {
            const matchedDay = dayEntries.find((d) => d.dayLabel === dayKey);
            const val = matchedDay && Number.isFinite(matchedDay.values[cat]) ? matchedDay.values[cat] : 0;
            entry[dayKey] = val;
            if (val > 0) hasAnyNonZero = true;
        }
        if (hasAnyNonZero || label === 'QIB' || label === 'NII' || label === 'Retail' || label === 'Total') {
            series.push(entry);
        }
    }
    return series.length > 0 ? series : null;
}

/**
 * Decodes Next.js App Router streamed `self.__next_f.push([1,"..."])` payloads
 * so pre-rendered HTML tables inside flight chunks can be parsed identically to SSR HTML.
 */
function decodeNextFlightHtml(html) {
    const raw = String(html || '');
    const rx = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
    const chunks = [];
    let match;
    while ((match = rx.exec(raw)) !== null) {
        chunks.push(match[1]);
    }
    if (chunks.length === 0) return raw;
    const decoded = chunks
        .join('\n')
        .replace(/\\u003c/gi, '<')
        .replace(/\\u003e/gi, '>')
        .replace(/\\u0026/gi, '&')
        .replace(/\\u0027/gi, "'")
        .replace(/\\r/g, ' ')
        .replace(/\\n/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    return `${raw}\n${decoded}`;
}

// ============================================================
// Adapter 1: InvestorGain (report/333 + /subscription/<slug>/<id>/)
// ============================================================

function parseInvestorGainSubIndexHtml(html) {
    const entries = [];
    for (const tableHtml of extractTables(html)) {
        const rows = extractTableRows(tableHtml);
        if (rows.length < 2) continue;

        for (const row of rows) {
            if (!row.cellHtmls.some((c) => /data-label\s*=\s*["']Name["']/i.test(c))) continue;

            const byLabel = {};
            const htmlByLabel = {};
            for (const cHtml of row.cellHtmls) {
                const lblMatch = cHtml.match(/\bdata-label\s*=\s*["']([^"']+)["']/i);
                if (!lblMatch) continue;
                const key = lblMatch[1].trim().toLowerCase();
                htmlByLabel[key] = cHtml;
                // Remove embedded update-timestamp <small> tag before reading primary number
                const withoutSmall = cHtml.replace(/<small\b[\s\S]*?<\/small>/gi, ' ');
                byLabel[key] = stripHtml(withoutSmall);
            }

            const nameHtml = htmlByLabel.name || '';
            const hrefMatch = nameHtml.match(/\bhref\s*=\s*["'](\/subscription\/[^"']+\/\d+\/?)["']/i);
            const anchorTitleMatch = nameHtml.match(/\btitle\s*=\s*["']([^"']+)["']/i);
            const anchorTextMatch = nameHtml.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
            const companyName = decodeHtmlEntities(
                (anchorTitleMatch?.[1] || (anchorTextMatch ? stripHtml(anchorTextMatch[1]) : byLabel.name || ''))
            ).trim();
            if (!companyName) continue;

            const rawBadgeText = stripHtml(nameHtml);
            const boardHint = inferBoardHint(rawBadgeText);
            const boardGroup = normalizeBoardGroup(boardHint, rawBadgeText);
            const priceVal = parseMaxPriceText(byLabel['ipo price'] || '');
            const total = parseCleanNum(byLabel.total);
            const qib = parseCleanNum(byLabel.qib);
            const sHni = parseCleanNum(byLabel.shni);
            const bHni = parseCleanNum(byLabel.bhni);
            const hni = parseCleanNum(byLabel.nii);
            const retail = parseCleanNum(byLabel.rii);

            entries.push({
                source: 'investorgain',
                companyName,
                detailUrl: hrefMatch ? `https://www.investorgain.com${hrefMatch[1]}` : null,
                boardHint,
                boardGroup,
                maxPrice: priceVal,
                closeRaw: byLabel['closing date'] || '',
                summary: { total, qib, hni, retail, sHni, bHni },
            });
        }
        if (entries.length > 0) break;
    }
    return entries;
}

const SUB_TIER_CATEGORIES = new Set(['sHNI', 'bHNI', 'FII', 'FI', 'IC', 'MF', 'OTH', 'FIIs', 'DIIs', 'Mutual funds', 'Others']);

function synthesizeTotalRowIfMissing(rows, isAmount = false) {
    if (!Array.isArray(rows) || rows.length < 2) return rows;
    if (rows.some((r) => String(r.category || '').toLowerCase() === 'total')) return rows;

    const topRows = rows.filter((r) => !SUB_TIER_CATEGORIES.has(r.category));
    if (topRows.length === 0) return rows;

    const totalOffered = Number(topRows.reduce((s, r) => s + (Number(r.offered) || 0), 0).toFixed(isAmount ? 2 : 0));
    const totalApplied = Number(topRows.reduce((s, r) => s + (Number(r.appliedOrDemand) || 0), 0).toFixed(isAmount ? 2 : 0));
    if (totalOffered <= 0) return rows;

    const totalTimes = Number((totalApplied / totalOffered).toFixed(2));
    return [
        ...rows,
        {
            category: 'Total',
            offered: totalOffered,
            appliedOrDemand: totalApplied,
            times: totalTimes,
        },
    ];
}

function parseInvestorGainSubDetailHtml(html, indexEntry = {}) {
    const combinedHtml = decodeNextFlightHtml(html);
    const tables = extractTables(combinedHtml);
    const maxPrice = Number(indexEntry.maxPrice) > 0 ? Number(indexEntry.maxPrice) : 0;

    let dayWise = null;
    let byShares = null;
    let byAmount = null;
    const maxAllottees = {};

    for (const tableHtml of tables) {
        const rows = extractTableRows(tableHtml);
        if (rows.length < 2) continue;
        const headers = rows[0].cells.map((c) => c.trim());
        const upperHeaders = headers.map((h) => h.toUpperCase());

        // 1. Day-wise table: Day | Date | QIB | NII | S-NII | B-NII | RII | Total
        if (
            upperHeaders.includes('DAY') &&
            upperHeaders.includes('TOTAL') &&
            (upperHeaders.includes('RII') || upperHeaders.includes('NII') || upperHeaders.includes('QIB'))
        ) {
            const skipCols = new Set(['DAY', 'DATE', 'AS ON', 'BID DATE']);
            const catHeaders = headers.filter((h, idx) => !skipCols.has(upperHeaders[idx]) && h.length > 0);
            const catIndices = catHeaders.map((h) => headers.indexOf(h));

            const dayEntries = [];
            for (let r = 1; r < rows.length; r++) {
                const cells = rows[r].cells;
                if (cells.length < headers.length) continue;
                const dayMatch = String(cells[0] || '').match(/day\s*(\d+)/i);
                if (!dayMatch) continue;
                const dayLabel = `DAY ${dayMatch[1]}`;
                const values = {};
                catHeaders.forEach((catName, idx) => {
                    const colIdx = catIndices[idx];
                    values[catName] = parseCleanNum(cells[colIdx]);
                });
                dayEntries.push({ dayLabel, values });
            }
            const parsedSeries = convertDayRowsToSeries(dayEntries, catHeaders);
            if (parsedSeries && (!dayWise || parsedSeries.length >= dayWise.length)) {
                dayWise = parsedSeries;
            }
            continue;
        }

        // 2. Category Shares & Bid Amount table: Category | Shares Offered | Shares Bid | Bid Amount (₹ Cr)
        if (
            upperHeaders.some((h) => h.includes('CATEGORY')) &&
            upperHeaders.some((h) => h.includes('SHARES OFFERED')) &&
            upperHeaders.some((h) => h.includes('SHARES BID'))
        ) {
            const catIdx = upperHeaders.findIndex((h) => h.includes('CATEGORY'));
            const offIdx = upperHeaders.findIndex((h) => h.includes('SHARES OFFERED'));
            const bidIdx = upperHeaders.findIndex((h) => h.includes('SHARES BID'));
            const amtIdx = upperHeaders.findIndex((h) => h.includes('BID AMOUNT'));

            const shareRows = [];
            const amtRows = [];

            for (let r = 1; r < rows.length; r++) {
                const cells = rows[r].cells;
                if (cells.length <= Math.max(catIdx, offIdx, bidIdx)) continue;
                const cat = canonicalSubCategoryLabel(cells[catIdx]);
                if (!cat) continue;

                const sharesOffered = parseCleanNum(cells[offIdx]);
                const sharesBid = parseCleanNum(cells[bidIdx]);
                const bidAmtCr = amtIdx !== -1 && cells[amtIdx] ? parseCleanNum(cells[amtIdx]) : 0;

                const times = sharesOffered > 0
                    ? Number((sharesBid / sharesOffered).toFixed(2))
                    : 0;

                shareRows.push({
                    category: cat,
                    offered: sharesOffered,
                    appliedOrDemand: sharesBid,
                    times,
                });

                if (amtIdx !== -1 && (bidAmtCr > 0 || sharesOffered > 0)) {
                    let offeredCr = maxPrice > 0 && sharesOffered > 0
                        ? Number(((sharesOffered * maxPrice) / 1e7).toFixed(2))
                        : 0;
                    if (offeredCr === 0 && times > 0 && bidAmtCr > 0) {
                        offeredCr = Number((bidAmtCr / times).toFixed(2));
                    }
                    amtRows.push({
                        category: cat,
                        offered: offeredCr,
                        appliedOrDemand: bidAmtCr,
                        times,
                    });
                }
            }

            // Reorder NII rows so canonical HNIs comes before bHNI/sHNI if needed (matches UI firstWhere expectation)
            if (shareRows.length > 0 && !byShares) {
                byShares = { rows: synthesizeTotalRowIfMissing(shareRows, false) };
            }
            if (amtRows.length > 0 && amtRows.some((r) => r.appliedOrDemand > 0) && !byAmount) {
                byAmount = { rows: synthesizeTotalRowIfMissing(amtRows, true) };
            }
            continue;
        }

        // 3. Max Allottees reservation table
        if (upperHeaders.some((h) => h.includes('INVESTOR CATEGORY')) && upperHeaders.some((h) => h.includes('MAX ALLOTTEES'))) {
            const catIdx = upperHeaders.findIndex((h) => h.includes('INVESTOR CATEGORY'));
            const maxIdx = upperHeaders.findIndex((h) => h.includes('MAX ALLOTTEES'));
            for (let r = 1; r < rows.length; r++) {
                const cells = rows[r].cells;
                if (cells.length <= Math.max(catIdx, maxIdx)) continue;
                const lowerCat = cells[catIdx].toLowerCase();
                const reserved = parseCleanInt(cells[maxIdx]);
                if (reserved <= 0) continue;
                if (lowerCat.includes('bhni') || lowerCat.includes('10l')) {
                    maxAllottees.bigHni = reserved;
                } else if (lowerCat.includes('shni')) {
                    maxAllottees.smallHni = reserved;
                } else if (lowerCat.includes('retail') || lowerCat.includes('individual')) {
                    maxAllottees.retail = reserved;
                }
            }
        }
    }

    const summary = { ...(indexEntry.summary || {}) };
    if (byShares?.rows?.length) {
        const find = (k) => byShares.rows.find((r) => r.category === k);
        if (!summary.qib && find('QIBs')?.times > 0) summary.qib = find('QIBs').times;
        if (!summary.hni && find('HNIs')?.times > 0) summary.hni = find('HNIs').times;
        if (!summary.retail && find('Retail')?.times > 0) summary.retail = find('Retail').times;
        if (!summary.total && find('Total')?.times > 0) summary.total = find('Total').times;
        if (find('Employees')?.times > 0) summary.employee = find('Employees').times;
        if (find('Shareholders')?.times > 0) summary.shareholder = find('Shareholders').times;
    }

    return {
        source: 'investorgain',
        summary,
        byShares,
        byAmount,
        dayWise,
        maxAllottees,
    };
}

// ============================================================
// Adapter 2: IPO Ji (/ipo/current-ipo + /ipo/<slug>)
// ============================================================

function parseIpoJiSubDetailHtml(html) {
    const tables = extractTables(html);
    let dayWise = null;
    const maxAllottees = {};
    const sharesOffered = {};
    let appMultiples = null;

    for (const tableHtml of tables) {
        const rows = extractTableRows(tableHtml);
        if (rows.length < 2) continue;
        const headers = rows[0].cells.map((c) => c.trim());
        const upperHeaders = headers.map((h) => h.toUpperCase());

        // 1. Reservation + Maximum Allottees table
        if (upperHeaders.some((h) => h.includes('INVESTOR CATEGORY')) && upperHeaders.some((h) => h.includes('MAXIMUM ALLOTTEES'))) {
            const catIdx = upperHeaders.findIndex((h) => h.includes('INVESTOR CATEGORY'));
            const maxIdx = upperHeaders.findIndex((h) => h.includes('MAXIMUM ALLOTTEES'));
            for (let r = 1; r < rows.length; r++) {
                const cells = rows[r].cells;
                if (cells.length <= Math.max(catIdx, maxIdx)) continue;
                const lowerCat = cells[catIdx].toLowerCase();
                const reserved = parseCleanInt(cells[maxIdx]);
                if (reserved <= 0) continue;
                if (lowerCat.includes('bhni') || lowerCat.includes('10l')) {
                    maxAllottees.bigHni = reserved;
                } else if (lowerCat.includes('shni')) {
                    maxAllottees.smallHni = reserved;
                } else if (lowerCat.includes('retail') || lowerCat.includes('individual')) {
                    maxAllottees.retail = reserved;
                }
            }
            continue;
        }

        // 2. Day-wise table: As on | QIB | NII | bHNI | sHNI | Retail | Total
        if (upperHeaders.some((h) => h.includes('AS ON')) && upperHeaders.includes('TOTAL')) {
            // Skip merged first header ("As on"); category columns align from the right end of each data row
            const catHeaders = headers.slice(1).filter(Boolean);
            const dayEntries = [];
            let hasBracketedCombinedNii = false;

            for (let r = 1; r < rows.length; r++) {
                const cells = rows[r].cells;
                if (cells.length < catHeaders.length) continue;
                const labelText = cells.slice(0, Math.max(1, cells.length - catHeaders.length)).join(' ');
                const valueCells = cells.slice(-catHeaders.length);

                if (/shares\s+offered/i.test(labelText)) {
                    catHeaders.forEach((catName, idx) => {
                        sharesOffered[canonicalDayWiseLabel(catName)] = parseCleanInt(valueCells[idx]);
                    });
                    continue;
                }

                const dayMatch = labelText.match(/day\s*(\d+)/i);
                if (!dayMatch) continue;
                const dayLabel = `DAY ${dayMatch[1]}`;
                const values = {};
                catHeaders.forEach((catName, idx) => {
                    const cellStr = String(valueCells[idx] || '');
                    if (/^\s*\(\s*[\d.]+\s*\)/.test(cellStr)) {
                        hasBracketedCombinedNii = true;
                    }
                    values[catName] = parseCleanNum(cellStr);
                });
                dayEntries.push({ dayLabel, values });
            }

            if (dayEntries.length > 0 && !hasBracketedCombinedNii) {
                dayWise = convertDayRowsToSeries(dayEntries, catHeaders);
            }
            continue;
        }

        // 3. Application multiples table: Total No. of Applications | bHNI | sHNI | Individual
        if (upperHeaders.some((h) => h.includes('TOTAL NO. OF APPLICATIONS'))) {
            const multi = {};
            const dataCells = rows[1]?.cells || [];
            if (dataCells.length >= headers.length) {
                for (let i = 1; i < headers.length; i++) {
                    const hLower = headers[i].toLowerCase();
                    const times = parseCleanNum(dataCells[i]);
                    if (times <= 0) continue;
                    if (hLower.includes('bhni')) multi.bigHni = times;
                    else if (hLower.includes('shni')) multi.smallHni = times;
                    else if (hLower.includes('retail') || hLower.includes('individual')) multi.retail = times;
                }
            }
            if (Object.keys(multi).length > 0) appMultiples = multi;
        }
    }

    let byApplications = null;
    if (appMultiples) {
        const built = {};
        for (const key of ['retail', 'smallHni', 'bigHni']) {
            const reserved = maxAllottees[key] || 0;
            const times = appMultiples[key] || 0;
            if (reserved > 0 && times > 0) {
                built[key] = {
                    reserved,
                    applied: Math.round(reserved * times),
                    times,
                };
            }
        }
        if (Object.keys(built).length > 0) byApplications = built;
    }

    let summary = null;
    if (dayWise && dayWise.length > 0) {
        const lastDayKey = Object.keys(dayWise[0]).filter((k) => /^DAY\s+\d+$/i.test(k)).slice(-1)[0];
        if (lastDayKey) {
            const getCat = (c) => dayWise.find((r) => r.category === c)?.[lastDayKey] || 0;
            summary = {
                qib: getCat('QIB'),
                hni: getCat('NII'),
                retail: getCat('Retail'),
                total: getCat('Total'),
            };
        }
    }

    return {
        source: 'ipoji',
        summary,
        dayWise,
        maxAllottees,
        byApplications,
    };
}

// ============================================================
// Adapter 3: IPO360 (/subscription-status)
// ============================================================

function parseIpo360SubStatusHtml(html) {
    const entries = [];
    for (const tableHtml of extractTables(html)) {
        const rows = extractTableRows(tableHtml);
        if (rows.length < 2) continue;
        const headers = rows[0].cells.map((c) => c.toUpperCase());
        const compIdx = headers.findIndex((h) => h.includes('COMPANY'));
        const totIdx = headers.findIndex((h) => h.includes('TOTAL'));
        const qibIdx = headers.findIndex((h) => h.includes('QIB'));
        const niiIdx = headers.findIndex((h) => h === 'NII' || h.includes('NII'));
        const retailIdx = headers.findIndex((h) => h.includes('RETAIL'));

        if (compIdx === -1 || totIdx === -1) continue;

        for (let r = 1; r < rows.length; r++) {
            const cells = rows[r].cells;
            if (cells.length <= Math.max(compIdx, totIdx)) continue;
            const companyName = cells[compIdx];
            if (!companyName || /no active ipo subscriptions/i.test(companyName)) continue;

            const anchorHref = rows[r].cellHtmls[compIdx]?.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1] || '';
            const total = parseCleanNum(cells[totIdx]);
            const qib = qibIdx !== -1 ? parseCleanNum(cells[qibIdx]) : 0;
            const hni = niiIdx !== -1 ? parseCleanNum(cells[niiIdx]) : 0;
            const retail = retailIdx !== -1 ? parseCleanNum(cells[retailIdx]) : 0;

            entries.push({
                source: 'ipo360',
                companyName,
                detailUrl: anchorHref.startsWith('http') ? anchorHref : (anchorHref ? `https://www.ipo360.in${anchorHref}` : null),
                boardGroup: /\bsme\b/i.test(companyName) ? 'sme' : '',
                summary: { total, qib, hni, retail },
            });
        }
        if (entries.length > 0) break;
    }
    return entries;
}

// ============================================================
// Cached Session Coordinator
// ============================================================

function createSubscriptionSession(options = {}) {
    return {
        fetchImpl: options.fetchImpl || global.fetch,
        timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS,
        indices: {
            investorgain: null,
            ipoji: null,
            ipo360: null,
        },
        details: new Map(),
    };
}

async function getInvestorGainSubIndex(session) {
    if (session.indices.investorgain) return session.indices.investorgain;
    try {
        const html = await fetchTextClean(INVESTORGAIN_SUB_INDEX_URL, {
            fetchImpl: session.fetchImpl,
            timeoutMs: session.timeoutMs,
            retries: 1,
        });
        session.indices.investorgain = parseInvestorGainSubIndexHtml(html);
    } catch (err) {
        console.warn(`[SubSources] InvestorGain index failed: ${err.message}`);
        session.indices.investorgain = [];
    }
    return session.indices.investorgain;
}

async function getIpoJiSubIndex(session) {
    if (session.indices.ipoji) return session.indices.ipoji;
    try {
        const html = await fetchTextClean(IPOJI_CURRENT_URL, {
            fetchImpl: session.fetchImpl,
            timeoutMs: session.timeoutMs,
            retries: 1,
        });
        session.indices.ipoji = parseIpoJiIndexHtml(html);
    } catch (err) {
        console.warn(`[SubSources] IPO Ji index failed: ${err.message}`);
        session.indices.ipoji = [];
    }
    return session.indices.ipoji;
}

async function getIpo360SubIndex(session) {
    if (session.indices.ipo360) return session.indices.ipo360;
    try {
        const html = await fetchTextClean(IPO360_SUB_STATUS_URL, {
            fetchImpl: session.fetchImpl,
            timeoutMs: session.timeoutMs,
            retries: 1,
        });
        session.indices.ipo360 = parseIpo360SubStatusHtml(html);
    } catch (err) {
        console.warn(`[SubSources] IPO360 index failed: ${err.message}`);
        session.indices.ipo360 = [];
    }
    return session.indices.ipo360;
}

async function getCachedParsedDetail(session, url, parserFn) {
    if (!url) return null;
    if (session.details.has(url)) return session.details.get(url);
    try {
        const html = await fetchTextClean(url, {
            fetchImpl: session.fetchImpl,
            timeoutMs: session.timeoutMs,
            retries: 1,
        });
        const parsed = parserFn(html);
        session.details.set(url, parsed);
        return parsed;
    } catch (err) {
        console.warn(`[SubSources] Detail fetch failed (${url}): ${err.message}`);
        session.details.set(url, null);
        return null;
    }
}

/**
 * Queries InvestorGain -> IPO Ji -> IPO360 for a single published IPO row
 * and returns normalized subscription fields ready to merge with or replace primary data.
 */
async function collectSubscriptionFallbackForRow(row, session = createSubscriptionSession(), options = {}) {
    const ipoData = row?.data || {};
    const companyName = ipoData.basic?.name || ipoData.COMPANY || row?.id || '';
    const boardRaw = String(ipoData.basic?.category || ipoData.basic?.exchange || row?.id || '').toLowerCase();
    const boardGroup = boardRaw.includes('sme') ? 'sme' : 'mainboard';
    const maxPrice = Number(ipoData.pricing?.maxPrice || ipoData.pricing?.minPrice || 0);

    const out = {
        summary: {},
        byShares: null,
        byAmount: null,
        byApplications: null,
        dayWise: null,
        sourcesUsed: [],
    };

    const mergeSummary = (s) => {
        if (!s || typeof s !== 'object') return;
        for (const key of ['retail', 'hni', 'qib', 'total', 'employee', 'shareholder']) {
            if ((!out.summary[key] || out.summary[key] <= 0) && Number(s[key]) > 0) {
                out.summary[key] = Number(s[key]);
            }
        }
    };

    const [igIdx, jiIdx] = await Promise.all([
        getInvestorGainSubIndex(session),
        getIpoJiSubIndex(session),
    ]);

    // 1. Tier-1 HTTP fallback: InvestorGain
    const matchIg = matchIndexEntry(companyName, boardGroup, igIdx);
    if (matchIg) {
        mergeSummary(matchIg.summary);
        out.sourcesUsed.push('investorgain');

        const needDetail = options.fetchDetail !== false && matchIg.detailUrl;
        if (needDetail) {
            const effectiveEntry = maxPrice > 0 ? { ...matchIg, maxPrice } : matchIg;
            const detailIg = await getCachedParsedDetail(
                session,
                matchIg.detailUrl,
                (html) => parseInvestorGainSubDetailHtml(html, effectiveEntry)
            );
            if (detailIg) {
                mergeSummary(detailIg.summary);
                if (detailIg.byShares?.rows?.length) out.byShares = detailIg.byShares;
                if (detailIg.byAmount?.rows?.length) out.byAmount = detailIg.byAmount;
                if (detailIg.dayWise?.length) out.dayWise = detailIg.dayWise;
            }
        }
    }

    // 2. Tier-2 HTTP fallback: IPO Ji (also fills missing byApplications & dayWise cleanly)
    const matchJi = matchIndexEntry(companyName, boardGroup, jiIdx);
    if (matchJi && matchJi.detailUrl && (!out.dayWise || !out.byApplications || !out.summary.total)) {
        const detailJi = await getCachedParsedDetail(
            session,
            matchJi.detailUrl,
            (html) => parseIpoJiSubDetailHtml(html)
        );
        if (detailJi) {
            let jiContributed = false;
            if (!out.summary.total && detailJi.summary) {
                mergeSummary(detailJi.summary);
                jiContributed = true;
            }
            if (!out.dayWise && detailJi.dayWise?.length) {
                out.dayWise = detailJi.dayWise;
                jiContributed = true;
            }
            if (!out.byApplications && detailJi.byApplications) {
                out.byApplications = detailJi.byApplications;
                jiContributed = true;
            }
            if (jiContributed) out.sourcesUsed.push('ipoji');
        }
    }

    // 3. Tier-3 HTTP fallback: IPO360 summary
    if (!out.summary.total) {
        const idx360 = await getIpo360SubIndex(session);
        const match360 = matchIndexEntry(companyName, boardGroup, idx360);
        if (match360?.summary?.total > 0) {
            mergeSummary(match360.summary);
            out.sourcesUsed.push('ipo360');
        }
    }

    return out;
}

module.exports = {
    INVESTORGAIN_SUB_INDEX_URL,
    IPOJI_CURRENT_URL,
    IPO360_SUB_STATUS_URL,
    toIstDateStr,
    shiftIsoDay,
    parseCleanNum,
    parseCleanInt,
    computeAllotmentChances,
    decodeNextFlightHtml,
    canonicalSubCategoryLabel,
    canonicalDayWiseLabel,
    parseInvestorGainSubIndexHtml,
    parseInvestorGainSubDetailHtml,
    parseIpoJiSubDetailHtml,
    parseIpo360SubStatusHtml,
    createSubscriptionSession,
    collectSubscriptionFallbackForRow,
};
