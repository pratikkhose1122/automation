/**
 * gmp-sources.js — Ordered multi-source HTTP adapters for live Indian IPO GMP.
 *
 * All sources use plain HTTP GET + structured HTML/JSON parsing (no headless
 * Chromium / Puppeteer, zero CAPTCHA or anti-bot bypass). Each parser validates
 * row count and numeric GMP presence so silent layout or regulatory removals fail
 * fast and cascade cleanly to the next fallback source.
 */

const DEFAULT_TIMEOUT_MS = 10000;
const GMPTODAY_MAX_AGE_MS = 72 * 60 * 60 * 1000;

const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9',
};

const NAMED_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    minus: '-',
    times: '×',
    rsquo: "'",
    lsquo: "'",
    rdquo: '"',
    ldquo: '"',
};

function decodeHtmlEntities(input) {
    if (input === null || input === undefined) return '';
    return String(input)
        .replace(/&#(\d+);/g, (_, dec) => {
            const code = parseInt(dec, 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : _;
        })
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
            const code = parseInt(hex, 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : _;
        })
        .replace(/&([a-z]+);/gi, (full, name) => {
            const rep = NAMED_ENTITIES[name.toLowerCase()];
            return rep !== undefined ? rep : full;
        })
        .replace(/\u2212/g, '-')
        .replace(/\u00a0/g, ' ');
}

function stripHtml(html) {
    if (html === null || html === undefined) return '';
    return decodeHtmlEntities(
        String(html)
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
    )
        .replace(/\s+/g, ' ')
        .trim();
}

function extractAttr(tagHtml, attrName) {
    const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    const match = String(tagHtml || '').match(re);
    return match ? decodeHtmlEntities(match[1] ?? match[2] ?? '').trim() : '';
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

function parseMaxPriceText(raw) {
    const cleaned = decodeHtmlEntities(String(raw || '')).replace(/₹|,/g, '').trim();
    if (!cleaned || /\b(tba|na|n\/a)\b/i.test(cleaned)) return 0;
    const rangeMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:to|[–—\-])\s*(\d+(?:\.\d+)?)/i);
    if (rangeMatch) return parseFloat(rangeMatch[2]) || 0;
    const singleMatch = cleaned.match(/(\d+(?:\.\d+)?)/);
    return singleMatch ? (parseFloat(singleMatch[1]) || 0) : 0;
}

function inferBoardHint(text) {
    const raw = String(text || '');
    const isSme = /\bsme\b/i.test(raw);
    if (isSme) {
        if (/\bnse\b/i.test(raw) && !/\bbse\b/i.test(raw)) return 'nse-sme';
        if (/\bbse\b/i.test(raw) && !/\bnse\b/i.test(raw)) return 'bse-sme';
        return 'sme';
    }
    if (/\b(mainboard|mb)\b/i.test(raw)) return 'mainboard';
    return '';
}

function isUnquotedText(text) {
    const normalized = decodeHtmlEntities(String(text || '')).trim();
    if (!normalized) return true;
    if (/^(?:-|–|—|--)$/.test(normalized)) return true;
    return /\b(tba|unavailable|no\s*quote|n\/a|not\s*available)\b/i.test(normalized);
}

function hasNumericGmp(text) {
    if (isUnquotedText(text)) return false;
    return /[+-]?\d+(?:\.\d+)?/.test(decodeHtmlEntities(String(text || '')).replace(/₹|,/g, ''));
}

function assertValidSourceRows(sourceKey, rows) {
    if (!Array.isArray(rows) || rows.length < 3) {
        throw new Error(`${sourceKey}: insufficient rows parsed (${rows ? rows.length : 0})`);
    }
    const numericCount = rows.filter((r) => !r.noQuote && hasNumericGmp(r.gmpRaw)).length;
    if (numericCount === 0) {
        throw new Error(`${sourceKey}: 0 explicit numeric GMP cells found (possible layout or regulatory removal)`);
    }
    return rows;
}

/**
 * Shared header-driven HTML table extractor for IPOMaster and IPOwiz style tables.
 */
function parseHeaderTable(html, { nameColPattern, gmpColPattern, pctColPattern, priceColPattern }) {
    const tables = extractTables(html);
    for (const tableHtml of tables) {
        const rows = extractTableRows(tableHtml);
        if (rows.length < 2) continue;

        const headerRow = rows.find((r) => r.cells.length >= 3);
        if (!headerRow) continue;

        const headers = headerRow.cells;
        const nameIdx = headers.findIndex((h) => nameColPattern.test(h));
        const gmpIdx = headers.findIndex((h) => gmpColPattern.test(h));
        const pctIdx = pctColPattern ? headers.findIndex((h) => pctColPattern.test(h)) : -1;
        const priceIdx = priceColPattern ? headers.findIndex((h) => priceColPattern.test(h)) : -1;

        if (nameIdx === -1 || gmpIdx === -1) continue;

        const parsed = [];
        for (const row of rows) {
            if (row === headerRow || row.cellHtmls.length <= Math.max(nameIdx, gmpIdx)) continue;

            const nameCellHtml = row.cellHtmls[nameIdx];
            const anchorMatch = nameCellHtml.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i);
            const rawTitle = anchorMatch ? stripHtml(anchorMatch[1]) : row.cells[nameIdx];
            if (!rawTitle) continue;

            const companyName = rawTitle.trim();
            const cellPlainText = row.cells[nameIdx];
            const boardHint = inferBoardHint(cellPlainText);
            const gmpCellText = row.cells[gmpIdx] || '';
            const pctCellText = pctIdx !== -1 ? (row.cells[pctIdx] || '') : '';
            const priceText = priceIdx !== -1 ? (row.cells[priceIdx] || '') : '';

            const combinedGmpRaw = pctCellText && !gmpCellText.includes('%') && !isUnquotedText(gmpCellText)
                ? `${gmpCellText} ${pctCellText}`.trim()
                : gmpCellText;

            parsed.push({
                companyName,
                displayName: companyName,
                boardHint,
                priceRaw: priceText,
                maxPrice: parseMaxPriceText(priceText),
                gmpRaw: combinedGmpRaw,
                gmpPercentRaw: pctCellText,
                isDirectGmp: true,
                noQuote: isUnquotedText(gmpCellText),
            });
        }

        if (parsed.length > 0) return parsed;
    }
    return [];
}

/**
 * Tier 1: IPO360 (https://www.ipo360.in/gmp)
 */
function parseIpo360Html(html) {
    const tables = extractTables(html);
    if (tables.length === 0) {
        throw new Error('ipo360: no HTML table found');
    }

    const allRows = extractTableRows(tables[0]);
    if (allRows.length < 2) {
        throw new Error('ipo360: GMP table is empty');
    }

    const headers = allRows[0].cells;
    // IPO360 places mobile GMP column before desktop GMP column; prefer the last "GMP" column.
    let gmpIdx = -1;
    headers.forEach((h, idx) => {
        if (/^gmp$/i.test(h.trim())) gmpIdx = idx;
    });
    if (gmpIdx === -1) {
        gmpIdx = headers.findIndex((h) => /\bgmp\b/i.test(h));
    }
    if (gmpIdx === -1) {
        throw new Error(`ipo360: GMP header missing (headers=${JSON.stringify(headers)})`);
    }

    const mobileGmpIdx = headers.findIndex((h) => /^gmp$/i.test(h.trim()));
    const priceIdx = headers.findIndex((h) => /^price\b/i.test(h.trim()));

    const dataRows = allRows.filter((r) => /\bgmp-row\b/i.test(r.trHtml));
    const candidateRows = dataRows.length > 0 ? dataRows : allRows.slice(1);

    const parsed = [];
    for (const row of candidateRows) {
        if (row.cellHtmls.length < 2) continue;

        const firstCell = row.cellHtmls[0];
        const anchorOpen = firstCell.match(/<a\b[^>]*>/i)?.[0] || '';
        const anchorText = stripHtml(firstCell.match(/<a\b[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '');
        const dataName = extractAttr(anchorOpen, 'data-name');
        const companyName = (dataName || anchorText).trim();
        if (!companyName || /no ipo found/i.test(companyName)) continue;

        const boardAttr = extractAttr(row.trHtml, 'data-board');
        const boardHint = inferBoardHint(boardAttr || row.cells[0]);
        const primaryGmp = row.cells[gmpIdx] || '';
        const fallbackGmp = mobileGmpIdx !== -1 ? (row.cells[mobileGmpIdx] || '') : '';
        const gmpRaw = !isUnquotedText(primaryGmp) ? primaryGmp : fallbackGmp;
        const priceRaw = priceIdx !== -1 ? (row.cells[priceIdx] || '') : '';

        parsed.push({
            source: 'ipo360',
            companyName,
            displayName: anchorText || companyName,
            boardHint,
            priceRaw,
            maxPrice: parseMaxPriceText(priceRaw),
            gmpRaw,
            gmpPercentRaw: '',
            isDirectGmp: true,
            noQuote: isUnquotedText(gmpRaw),
        });
    }

    return assertValidSourceRows('ipo360', parsed);
}

/**
 * Tier 2: IPOMaster (https://ipomaster.net/ipo-gmp)
 */
function parseIpoMasterHtml(html) {
    const parsed = parseHeaderTable(html, {
        nameColPattern: /^ipo$/i,
        gmpColPattern: /^gmp$/i,
        pctColPattern: /^gmp\s*%$/i,
        priceColPattern: /^price$/i,
    }).map((r) => ({ ...r, source: 'ipomaster' }));

    return assertValidSourceRows('ipomaster', parsed);
}

/**
 * Tier 3: IPOwiz (https://www.ipowiz.in/ipo-grey-market-premium-live-ipo-gmp)
 */
function parseIpoWizHtml(html) {
    const parsed = parseHeaderTable(html, {
        nameColPattern: /^ipo$/i,
        gmpColPattern: /^gmp$/i,
        pctColPattern: null,
        priceColPattern: /^issue\s*price$/i,
    }).map((r) => ({ ...r, source: 'ipowiz' }));

    return assertValidSourceRows('ipowiz', parsed);
}

/**
 * Tier 4: GMPToday (https://gmptoday.in/)
 */
function parseGmpTodayHtml(html, nowMs = Date.now()) {
    const builtTag = String(html || '').match(/<meta\b[^>]*name\s*=\s*["']gmp-built["'][^>]*>/i)?.[0] || '';
    const builtIso = builtTag ? extractAttr(builtTag, 'content') : '';
    if (builtIso) {
        const builtMs = Date.parse(builtIso);
        if (Number.isFinite(builtMs) && (nowMs - builtMs) > GMPTODAY_MAX_AGE_MS) {
            throw new Error(`gmptoday: feed stale (${builtIso})`);
        }
    }

    const rowAnchors = String(html || '').match(/<a\b[^>]*class\s*=\s*["'][^"']*\brow\b[^"']*["'][^>]*>[\s\S]*?<\/a>/gi) || [];
    const parsed = [];

    for (const anchorHtml of rowAnchors) {
        const openTag = anchorHtml.match(/^<a\b[^>]*>/i)?.[0] || '';
        const companyName = extractAttr(openTag, 'data-name')
            || stripHtml(anchorHtml.match(/<span\b[^>]*class="[^"]*row-name[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '');
        if (!companyName) continue;

        const groupAttr = extractAttr(openTag, 'data-group');
        const medAttr = extractAttr(openTag, 'data-med');
        const estAttr = extractAttr(openTag, 'data-est');

        const gmpSpanMatch = anchorHtml.match(/<span\b([^>]*class="[^"]*c-gmp[^"]*"[^>]*)>([\s\S]*?)<\/span>/i);
        const gmpSpanAttrs = gmpSpanMatch?.[1] || '';
        const gmpSpanText = stripHtml(gmpSpanMatch?.[2] || '');
        const hasNoneClass = /\bc-none\b/i.test(gmpSpanAttrs);
        const noQuote = hasNoneClass || isUnquotedText(gmpSpanText) || medAttr === '';

        const priceText = stripHtml(anchorHtml.match(/<span\b[^>]*class="[^"]*c-price[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '');
        const gmpRaw = noQuote
            ? 'No quote'
            : (estAttr ? `${medAttr} (${estAttr}%)` : medAttr);

        parsed.push({
            source: 'gmptoday',
            companyName,
            displayName: companyName,
            boardHint: inferBoardHint(groupAttr),
            priceRaw: priceText,
            maxPrice: parseMaxPriceText(priceText),
            gmpRaw,
            gmpPercentRaw: estAttr ? `${estAttr}%` : '',
            isDirectGmp: true,
            noQuote,
        });
    }

    return assertValidSourceRows('gmptoday', parsed);
}

/**
 * Linear-time extractor for string payloads inside Next.js self.__next_f.push([1,"..."]) script tags.
 */
function extractNextFStrings(html) {
    const out = [];
    const marker = 'self.__next_f.push([1,"';
    let pos = 0;
    const text = String(html || '');

    while (pos < text.length) {
        const start = text.indexOf(marker, pos);
        if (start === -1) break;

        let i = start + marker.length;
        let escaped = false;
        while (i < text.length) {
            const ch = text[i];
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                break;
            }
            i++;
        }

        const literal = text.slice(start + marker.length - 1, i + 1);
        try {
            out.push(JSON.parse(literal));
        } catch {
            // Skip malformed chunk safely.
        }
        pos = i + 1;
    }

    return out;
}

function extractBalancedJsonArray(text, markerIndex) {
    const arrStart = text.indexOf('[', markerIndex);
    if (arrStart === -1) return null;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = arrStart; i < text.length; i++) {
        const ch = text[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === '"') {
            inString = !inString;
            continue;
        }
        if (inString) continue;
        if (ch === '[') depth++;
        else if (ch === ']') {
            depth--;
            if (depth === 0) {
                return text.slice(arrStart, i + 1);
            }
        }
    }
    return null;
}

function recoverImpliedGmpValue(maxPrice, pct) {
    const raw = (maxPrice * pct) / 100;
    // Correct tiny 2dp percentage rounding drift (e.g. 265 * 5.28% = 13.992 -> 14) on half-rupee/5-paise ticks.
    const nearestNickel = Math.round(raw * 20) / 20;
    const maxPctRoundingDrift = Math.max(0.01, maxPrice * 0.00005);
    if (Math.abs(raw - nearestNickel) <= maxPctRoundingDrift) {
        return Number(nearestNickel.toFixed(2));
    }
    return Number(raw.toFixed(2));
}

/**
 * Tier 5: InvestorGain SSR fallback (https://www.investorgain.com/report/live-ipo-gmp/331/all/)
 * Derives live GMP strictly from `~gmp_percent_calc` * `Price (₹)` because `~max_gmp1` is peak historical GMP.
 */
function parseInvestorGainHtml(html) {
    const chunks = extractNextFStrings(html);
    let tableRows = null;

    for (const chunk of chunks) {
        const markerIdx = chunk.indexOf('"reportTableData":[');
        if (markerIdx === -1) continue;
        const jsonSlice = extractBalancedJsonArray(chunk, markerIdx);
        if (!jsonSlice) continue;
        try {
            const parsed = JSON.parse(jsonSlice);
            if (Array.isArray(parsed) && parsed.length > 0) {
                tableRows = parsed;
                break;
            }
        } catch {
            // Try next chunk cleanly.
        }
    }

    if (!tableRows || tableRows.length === 0) {
        throw new Error('investorgain: reportTableData JSON payload not found');
    }

    const hasPctField = tableRows.some((r) => r && r['~gmp_percent_calc'] !== undefined);
    if (!hasPctField) {
        throw new Error('investorgain: ~gmp_percent_calc field absent from SSR payload');
    }

    const parsed = [];
    for (const item of tableRows) {
        const nameHtml = String(item?.Name || '');
        const companyName = String(item?.['~ipo_name'] || stripHtml(nameHtml)).trim();
        if (!companyName) continue;

        const boardSource = `${item?.['~IPO_Category'] || ''} ${item?.['~ipo_category1'] || ''} ${stripHtml(nameHtml)}`;
        const boardHint = inferBoardHint(boardSource) || (String(item?.['~IPO_Category'] || '').toUpperCase() === 'IPO' ? 'mainboard' : '');

        const priceRaw = String(item?.['Price (₹)'] ?? item?.['Price'] ?? '');
        const maxPrice = parseMaxPriceText(priceRaw);
        const rawPctStr = item?.['~gmp_percent_calc'];
        const pct = rawPctStr !== undefined && rawPctStr !== null && String(rawPctStr).trim() !== ''
            ? parseFloat(String(rawPctStr))
            : NaN;

        const isValidQuote = maxPrice > 0 && Number.isFinite(pct);
        const impliedGmp = isValidQuote ? recoverImpliedGmpValue(maxPrice, pct) : null;

        parsed.push({
            source: 'investorgain',
            companyName,
            displayName: companyName,
            boardHint,
            priceRaw,
            maxPrice,
            gmpRaw: isValidQuote ? `${impliedGmp === 0 ? 0 : impliedGmp} (${pct}%)` : '',
            gmpPercentRaw: isValidQuote ? `${pct}%` : '',
            isDirectGmp: true,
            noQuote: !isValidQuote,
        });
    }

    return assertValidSourceRows('investorgain', parsed);
}

const GMP_SOURCES = [
    {
        key: 'ipo360',
        name: 'IPO360',
        url: 'https://www.ipo360.in/gmp',
        parse: (html) => parseIpo360Html(html),
    },
    {
        key: 'ipomaster',
        name: 'IPOMaster',
        url: 'https://ipomaster.net/ipo-gmp',
        parse: (html) => parseIpoMasterHtml(html),
    },
    {
        key: 'ipowiz',
        name: 'IPOwiz',
        url: 'https://www.ipowiz.in/ipo-grey-market-premium-live-ipo-gmp',
        parse: (html) => parseIpoWizHtml(html),
    },
    {
        key: 'gmptoday',
        name: 'GMPToday',
        url: 'https://gmptoday.in/',
        parse: (html, nowMs) => parseGmpTodayHtml(html, nowMs),
    },
    {
        key: 'investorgain',
        name: 'InvestorGain',
        url: 'https://www.investorgain.com/report/live-ipo-gmp/331/all/',
        parse: (html) => parseInvestorGainHtml(html),
    },
];

function isCloudflareGate(status, body) {
    if (status === 403 || status === 503) {
        if (/just a moment\.\.\.|cf-browser-verification|enable javascript and cookies/i.test(body || '')) {
            return true;
        }
    }
    return /just a moment\.\.\.|__cf_chl_/i.test(body || '');
}

async function fetchTextOnce(url, fetchImpl, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetchImpl(url, {
            headers: BROWSER_HEADERS,
            signal: ctrl.signal,
            redirect: 'follow',
        });
        const body = await res.text();
        return { status: res.status, ok: res.ok, body };
    } finally {
        clearTimeout(timer);
    }
}

async function fetchGmpSource(sourceDef, options = {}) {
    const fetchImpl = options.fetchImpl || global.fetch;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const maxAttempts = Number(options.retries) >= 0 ? (Number(options.retries) + 1) : 2;
    const start = Date.now();

    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const res = await fetchTextOnce(sourceDef.url, fetchImpl, timeoutMs);
            if (isCloudflareGate(res.status, res.body)) {
                throw new Error(`HTTP ${res.status} Cloudflare challenge`);
            }
            if (!res.ok) {
                const err = new Error(`HTTP ${res.status}`);
                err.retryable = res.status >= 500 || res.status === 429;
                throw err;
            }

            const rows = sourceDef.parse(res.body, nowMs);
            return {
                ok: true,
                sourceKey: sourceDef.key,
                sourceName: sourceDef.name,
                url: sourceDef.url,
                rows,
                durationMs: Date.now() - start,
                error: null,
            };
        } catch (err) {
            lastErr = err;
            const retryable = err?.retryable === true || err?.name === 'AbortError' || /fetch failed|network|timeout|ECONNRESET/i.test(err?.message || '');
            if (!retryable || attempt >= maxAttempts) {
                break;
            }
            await new Promise((r) => setTimeout(r, 250 * attempt));
        }
    }

    return {
        ok: false,
        sourceKey: sourceDef.key,
        sourceName: sourceDef.name,
        url: sourceDef.url,
        rows: [],
        durationMs: Date.now() - start,
        error: lastErr ? lastErr.message : 'Unknown fetch error',
    };
}

module.exports = {
    GMP_SOURCES,
    GMPTODAY_MAX_AGE_MS,
    decodeHtmlEntities,
    stripHtml,
    extractAttr,
    parseMaxPriceText,
    inferBoardHint,
    isUnquotedText,
    parseIpo360Html,
    parseIpoMasterHtml,
    parseIpoWizHtml,
    parseGmpTodayHtml,
    parseInvestorGainHtml,
    fetchGmpSource,
};

