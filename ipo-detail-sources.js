/**
 * ipo-detail-sources.js — Multi-site plain-HTTP IPO enrichment & discovery fallbacks.
 *
 * Designed so the pipeline never relies on a single website:
 *   1. Direct CDN asset check: https://assets.ipopremium.in/images/ipo/<id>.<ext>
 *   2. IPO360 (https://www.ipo360.in) — logos, registrar, Fresh/OFS, lot distribution, reservation, strengths/risks
 *   3. IPO Ji (https://www.ipoji.com) — clean About narrative (#aboutCompany), registrar, lot distribution, Fresh/OFS, logo
 *   4. InvestorGain (https://www.investorgain.com) — KV details (Fresh/OFS, Registrar, Listing At, Dates), reservation, logo
 *
 * No headless Chromium, no Puppeteer, zero CAPTCHA/anti-bot bypasses.
 */

const { cleanName, isFuzzyMatch, GENERIC_INDUSTRY_WORDS } = require('./fuzzyMatch');
const {
    decodeHtmlEntities,
    stripHtml,
    extractAttr,
    parseMaxPriceText,
    inferBoardHint,
} = require('./gmp-sources');

const DEFAULT_TIMEOUT_MS = 10000;
const EXTRA_STOPWORDS = new Set(['ipo', 'invit', 'reit', 'limited', 'ltd', 'india']);

const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9',
};

const REGISTRAR_CANONICAL_RULES = [
    {
        urlPattern: /(?:mpms\.mufg\.com|linkintime\.co\.in)/i,
        textPattern: /\b(?:mufg\s*intime|link\s*intime)\b/i,
        registrar: 'Link Intime',
        registrarId: 'linkintime',
        displayName: 'Link Intime India',
        portalUrl: 'https://in.mpms.mufg.com/Initial_Offer/public-issues.html',
        website: 'https://in.mpms.mufg.com/Initial_Offer',
    },
    {
        urlPattern: /(?:kfintech\.com|karvy)/i,
        textPattern: /\b(?:kfin\s*tech(?:nologies)?|kfintech|karvy)\b/i,
        registrar: 'KFintech',
        registrarId: 'kfintech',
        displayName: 'KFin Technologies',
        portalUrl: 'https://ipostatus.kfintech.com/',
        website: 'https://ipostatus.kfintech.com/',
    },
    {
        urlPattern: /bigshareonline\.com/i,
        textPattern: /\bbigshare\b/i,
        registrar: 'Bigshare',
        registrarId: 'bigshare',
        displayName: 'Bigshare Services',
        portalUrl: 'https://ipo.bigshareonline.com/IPO_Status.html',
        website: 'https://ipo.bigshareonline.com/',
    },
    {
        urlPattern: /skylinerta\.com/i,
        textPattern: /\bskyline\b/i,
        registrar: 'Skyline Financial',
        registrarId: 'skyline',
        displayName: 'Skyline Financial Services',
        portalUrl: 'https://www.skylinerta.com/ipo.php',
        website: 'https://www.skylinerta.com/ipo.php',
    },
    {
        urlPattern: /cameoindia\.com/i,
        textPattern: /\bcameo\b/i,
        registrar: 'Cameo Corporate',
        registrarId: 'cameo',
        displayName: 'Cameo Corporate Services',
        portalUrl: 'https://ipostatus1.cameoindia.com/',
        website: 'https://ipostatus1.cameoindia.com/',
    },
    {
        urlPattern: /maashitla\.com/i,
        textPattern: /\bmaashitla\b/i,
        registrar: 'Maashitla Securities',
        registrarId: 'maashitla',
        displayName: 'Maashitla Securities',
        portalUrl: 'https://maashitla.com/allotment-status/public-issues',
        website: 'https://maashitla.com/',
    },
    {
        urlPattern: /purvashare\.com/i,
        textPattern: /\bpurva\b/i,
        registrar: 'Purva Sharegistry',
        registrarId: 'purva',
        displayName: 'Purva Sharegistry',
        portalUrl: 'https://www.purvashare.com/investor-service/ipo-query',
        website: 'https://www.purvashare.com/',
    },
    {
        urlPattern: /integratedregistry\.in/i,
        textPattern: /\bintegrated\s*registry\b/i,
        registrar: 'Integrated Registry',
        registrarId: 'integrated',
        displayName: 'Integrated Registry Management',
        portalUrl: 'https://www.integratedregistry.in/RegistrarsToSTA.aspx?OD=1',
        website: 'https://www.integratedregistry.in/',
    },
    {
        urlPattern: /masserv\.com/i,
        textPattern: /\bmas\s*services\b/i,
        registrar: 'MAS Services',
        registrarId: 'mas',
        displayName: 'MAS Services Limited',
        portalUrl: 'https://www.masserv.com/opt.asp',
        website: 'https://www.masserv.com/',
    },
];

function inferRegistrarFromUrl(url) {
    const raw = String(url || '').trim();
    if (!raw || /\/bids\/create/i.test(raw)) return null;
    for (const rule of REGISTRAR_CANONICAL_RULES) {
        if (rule.urlPattern.test(raw)) {
            return {
                registrar: rule.registrar,
                registrarId: rule.registrarId,
                displayName: rule.displayName,
                portalUrl: raw,
                website: rule.website,
            };
        }
    }
    return null;
}

function inferRegistrarFromText(text) {
    const cleaned = decodeHtmlEntities(String(text || '')).replace(/\s+/g, ' ').trim();
    if (!cleaned || /^(?:-|–|—|tba|n\/a)$/i.test(cleaned)) return null;
    for (const rule of REGISTRAR_CANONICAL_RULES) {
        if (rule.textPattern.test(cleaned)) {
            return {
                registrar: rule.registrar,
                registrarId: rule.registrarId,
                displayName: rule.displayName,
                portalUrl: rule.portalUrl,
                website: rule.website,
            };
        }
    }
    // Preserve unknown legitimate registrar names verbatim when recognizable.
    return {
        registrar: cleaned.replace(/\s+(?:Private|Pvt\.?)\s+Limited\.?$/i, '').trim(),
        registrarId: cleaned.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        displayName: cleaned,
        portalUrl: '',
        website: '',
    };
}

function isCloudflareChallenge(status, body) {
    const txt = String(body || '');
    if (status === 403 || status === 503) {
        if (/just a moment\.\.\.|verify you are human|cf-browser-verification|enable javascript and cookies/i.test(txt)) {
            return true;
        }
    }
    return /<title>\s*just a moment\.\.\.\s*<\/title>|<h1[^>]*>\s*verify you are human\s*<\/h1>|__cf_chl_/i.test(txt);
}

async function fetchTextClean(url, options = {}) {
    const fetchImpl = options.fetchImpl || global.fetch;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const maxAttempts = Number(options.retries) >= 0 ? (Number(options.retries) + 1) : 2;

    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetchImpl(url, {
                headers: BROWSER_HEADERS,
                signal: ctrl.signal,
                redirect: 'follow',
            });
            const body = await res.text();
            if (isCloudflareChallenge(res.status, body)) {
                throw new Error(`Cloudflare challenge (${res.status}) at ${url}`);
            }
            if (!res.ok) {
                const err = new Error(`HTTP ${res.status} at ${url}`);
                err.retryable = res.status >= 500 || res.status === 429;
                throw err;
            }
            return body;
        } catch (err) {
            lastErr = err;
            const retryable = err?.retryable === true || err?.name === 'AbortError' || /fetch failed|network|timeout|ECONNRESET/i.test(err?.message || '');
            if (!retryable || attempt >= maxAttempts) {
                throw lastErr;
            }
            await new Promise((r) => setTimeout(r, 250 * attempt));
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastErr || new Error(`Failed fetching ${url}`);
}

function extractTables(html) {
    return String(html || '').match(/<table\b[\s\S]*?<\/table>/gi) || [];
}

function extractTableRows(tableHtml) {
    const trs = String(tableHtml || '').match(/<tr\b[\s\S]*?<\/tr>/gi) || [];
    return trs.map((trHtml) => {
        const cellMatches = trHtml.match(/<t[hd]\b[\s\S]*?<\/t[hd]>/gi) || [];
        return {
            trHtml,
            cellHtmls: cellMatches,
            cells: cellMatches.map(stripHtml),
        };
    });
}

function parseCroreValue(text) {
    const raw = decodeHtmlEntities(String(text || '')).replace(/,/g, '');
    const crMatch = raw.match(/₹?\s*(\d+(?:\.\d+)?)\s*(?:cr|crore)\b/i);
    if (crMatch) return parseFloat(crMatch[1]) || 0;
    const numMatch = raw.match(/₹\s*(\d+(?:\.\d+)?)/);
    if (numMatch) {
        const v = parseFloat(numMatch[1]) || 0;
        return v < 50000 ? v : 0;
    }
    return 0;
}

function parseFlexibleIsoDate(rawStr, referenceIso = null) {
    const cleaned = decodeHtmlEntities(String(rawStr || ''))
        .replace(/(\d)(st|nd|rd|th)\b/gi, '$1')
        .replace(/\b(opens|closes|closing|allotment|listing)\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned || /\btba\b/i.test(cleaned) || /^(?:-|–|—|--)$/.test(cleaned)) return null;

    if (/^\d{4}-\d{2}-\d{2}/.test(cleaned)) {
        const ms = Date.parse(cleaned.slice(0, 10) + 'T00:00:00.000Z');
        return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }

    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const refDate = referenceIso ? new Date(referenceIso) : null;
    const hasRef = refDate && !Number.isNaN(refDate.getTime()) && refDate.getUTCFullYear() >= 2024;
    const baseYear = hasRef ? refDate.getUTCFullYear() : new Date().getUTCFullYear();

    const applyRollover = (dt, hasExplicitYear) => {
        if (!hasExplicitYear && hasRef && dt.getTime() < refDate.getTime() - 120 * 86400000) {
            return new Date(Date.UTC(dt.getUTCFullYear() + 1, dt.getUTCMonth(), dt.getUTCDate()));
        }
        return dt;
    };

    const mDayFirst = cleaned.match(/(\d{1,2})[\s\-\/,]+([a-zA-Z]{3,9})(?:[\s\-\/,]+(\d{4}))?/);
    if (mDayFirst) {
        const day = parseInt(mDayFirst[1], 10);
        const mIdx = months[mDayFirst[2].slice(0, 3).toLowerCase()];
        const hasExplicitYear = Boolean(mDayFirst[3]);
        const yr = hasExplicitYear ? parseInt(mDayFirst[3], 10) : baseYear;
        if (mIdx !== undefined && day >= 1 && day <= 31) {
            return applyRollover(new Date(Date.UTC(yr, mIdx, day)), hasExplicitYear).toISOString();
        }
    }

    const mMonthFirst = cleaned.match(/([a-zA-Z]{3,9})[\s\-\/,]+(\d{1,2})(?:[\s\-\/,]+(\d{4}))?/);
    if (mMonthFirst) {
        const mIdx = months[mMonthFirst[1].slice(0, 3).toLowerCase()];
        const day = parseInt(mMonthFirst[2], 10);
        const hasExplicitYear = Boolean(mMonthFirst[3]);
        const yr = hasExplicitYear ? parseInt(mMonthFirst[3], 10) : baseYear;
        if (mIdx !== undefined && day >= 1 && day <= 31) {
            return applyRollover(new Date(Date.UTC(yr, mIdx, day)), hasExplicitYear).toISOString();
        }
    }

    return null;
}

function parseDateRangePair(rangeStr) {
    const cleaned = decodeHtmlEntities(String(rangeStr || '')).replace(/\n+/g, ' ').trim();
    if (!cleaned || /\btba\b/i.test(cleaned)) return { open: null, close: null };
    const parts = cleaned.split(/[–—\-]|\bto\b/i).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) {
        return { open: parseFlexibleIsoDate(parts[0] || ''), close: null };
    }
    let pOpen = parts[0];
    const pClose = parts[1];
    const closeMonth = pClose.match(/([a-zA-Z]{3,9})/);
    if (closeMonth && !/[a-zA-Z]{3,9}/.test(pOpen)) {
        pOpen = `${pOpen} ${closeMonth[1]}`;
    }
    const open = parseFlexibleIsoDate(pOpen);
    const close = parseFlexibleIsoDate(pClose, open);
    return { open, close };
}

function isValidIpoLogoUrl(url) {
    const raw = String(url || '').trim();
    if (!raw || !/^https?:\/\//i.test(raw)) return false;
    const lower = raw.toLowerCase();
    if (/placeholder|avatar|favicon|badge|icon/i.test(lower)) return false;
    if (/ipopremium.*logo|logo-light|logo-dark|\/img\/ads\//i.test(lower)) return false;
    if (/\/assets\/logos\/ipoji\.png|chittorgarh-logo\.png|investorgain(?:-og|-com)?-logo|prostocks|zerodha|google-play|app-store/i.test(lower)) {
        return false;
    }
    return true;
}

function extractIpPremiumIdFromUrl(detailUrl) {
    const match = String(detailUrl || '').match(/\/view\/ipo\/(\d+)(?:\/|$)/i);
    return match ? match[1] : null;
}

/**
 * Direct asset CDN lookup on assets.ipopremium.in (bypasses /view/ipo Cloudflare HTML gate).
 */
async function resolveIpAssetLogoUrl(detailUrl, fetchImpl = global.fetch) {
    const numericId = extractIpPremiumIdFromUrl(detailUrl);
    if (!numericId) return null;

    for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
        const candidateUrl = `https://assets.ipopremium.in/images/ipo/${numericId}.${ext}`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        try {
            let res = await fetchImpl(candidateUrl, { method: 'HEAD', headers: BROWSER_HEADERS, signal: ctrl.signal });
            if (res.status === 405 || res.status === 403) {
                res = await fetchImpl(candidateUrl, { method: 'GET', headers: BROWSER_HEADERS, signal: ctrl.signal });
            }
            const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
            if (res.ok && ct.startsWith('image/')) {
                return candidateUrl;
            }
        } catch {
            // Try next extension cleanly.
        } finally {
            clearTimeout(timer);
        }
    }
    return null;
}

function extractCollapsedDistinctive(name) {
    const cleaned = cleanName(String(name || '').replace(/\([^)]*\)/g, ' '));
    return cleaned
        .split(' ')
        .filter((w) => w && !GENERIC_INDUSTRY_WORDS.has(w) && !EXTRA_STOPWORDS.has(w))
        .join('');
}

function matchIndexEntry(companyName, boardGroup, indexEntries) {
    if (!companyName || !Array.isArray(indexEntries) || indexEntries.length === 0) return null;

    const filterByBoard = (entries) => {
        if (!boardGroup) return entries;
        const compatible = entries.filter((e) => !e.boardGroup || e.boardGroup === boardGroup);
        return compatible.length > 0 ? compatible : entries;
    };

    const pool = filterByBoard(indexEntries);

    const fuzzyHits = pool.filter((e) => isFuzzyMatch(companyName, e.companyName));
    if (fuzzyHits.length === 1) return fuzzyHits[0];
    if (fuzzyHits.length > 1) {
        const cleanTarget = cleanName(companyName);
        const exactClean = fuzzyHits.find((e) => cleanName(e.companyName) === cleanTarget);
        return exactClean || fuzzyHits[0];
    }

    const joinedTarget = extractCollapsedDistinctive(companyName);
    if (joinedTarget.length >= 4) {
        const collapsedHits = pool.filter((e) => extractCollapsedDistinctive(e.companyName) === joinedTarget);
        if (collapsedHits.length >= 1) return collapsedHits[0];
    }

    return null;
}

/**
 * Parses Lot Distribution table rows supporting both Mainboard ("Retail (Min)")
 * and SME ("Ind (Min)") labels into Flutter's IPOLotDistribution schema.
 */
function parseLotDistributionTable(tableHtml) {
    const rows = extractTableRows(tableHtml);
    if (rows.length < 2) return null;
    const headers = rows[0].cells.map((c) => c.toUpperCase());
    if (!headers.some((h) => h.includes('SHARES')) || !headers.some((h) => h.includes('AMOUNT'))) {
        return null;
    }

    const catIdx = headers.findIndex((h) => h.includes('CATEGORY') || h.includes('APPLICATION'));
    const lotsIdx = headers.findIndex((h) => h.includes('LOT'));
    const sharesIdx = headers.findIndex((h) => h.includes('SHARES'));
    const amountIdx = headers.findIndex((h) => h.includes('AMOUNT'));
    const reservedIdx = headers.findIndex((h) => h.includes('RESERVED'));
    if (catIdx === -1 || sharesIdx === -1 || amountIdx === -1) return null;

    const dist = {};
    for (let r = 1; r < rows.length; r++) {
        const cells = rows[r].cells;
        if (cells.length <= Math.max(catIdx, sharesIdx, amountIdx)) continue;
        const cat = cells[catIdx].toLowerCase().trim();
        if (!cat || cat.includes('(max)')) continue;

        const lots = lotsIdx !== -1 ? (parseInt(cells[lotsIdx].replace(/[^\d]/g, ''), 10) || 0) : 0;
        const shares = parseInt(cells[sharesIdx].replace(/[^\d]/g, ''), 10) || 0;
        const amt = parseInt(cells[amountIdx].replace(/[^\d]/g, ''), 10) || 0;
        const apps = reservedIdx !== -1 ? (parseInt((cells[reservedIdx] || '').replace(/[^\d]/g, ''), 10) || 0) : 0;
        if (!shares && !amt) continue;

        if (cat.includes('retail') || cat.includes('ind')) {
            if (!dist.retailMinShare) {
                dist.retailLots = lots || 1;
                dist.retailMinShare = shares;
                dist.retailMinAmt = amt;
                if (apps) dist.retailApplications = apps;
            }
        } else if (cat.includes('shni') || cat.includes('s-hni') || cat.includes('small hni')) {
            if (!dist.sHniMinShare) {
                dist.hniLots = lots || 0;
                dist.sHniMinShare = shares;
                dist.sHniMinAmt = amt;
                if (apps) dist.sHniApplications = apps;
            }
        } else if (cat.includes('bhni') || cat.includes('b-hni') || cat.includes('big hni')) {
            if (!dist.bHniMinShare) {
                dist.bHniLots = lots || 0;
                dist.bHniMinShare = shares;
                dist.bHniMinAmt = amt;
                if (apps) dist.bHniApplications = apps;
            }
        }
    }

    return Object.keys(dist).length > 0 ? dist : null;
}

function parseListItems(sectionHtml) {
    const items = [];
    const liMatches = String(sectionHtml || '').match(/<li\b[^>]*>[\s\S]*?<\/li>/gi) || [];
    for (const li of liMatches) {
        const text = stripHtml(li);
        if (text && text.length >= 8) items.push(text);
    }
    return items;
}

function isCleanAboutText(str) {
    const text = stripHtml(str);
    if (!text || text.length < 25) return false;
    if (/^stealth\s+scraped\s+data$/i.test(text)) return false;
    if (/total\s+issue\s+size[\s\S]*fresh\s+issue/i.test(text)) return false;
    if (/^read\s+more$/i.test(text)) return false;
    return true;
}

// ============================================================
// Adapter 1: IPO360 (https://www.ipo360.in)
// ============================================================

function parseIpo360IndexHtml(html) {
    const trs = String(html || '').match(/<tr\b[^>]*gmp-row[\s\S]*?<\/tr>/gi) || [];
    const entries = [];

    for (const trHtml of trs) {
        const anchorMatch = trHtml.match(/<a\b([^>]*href\s*=\s*["']([^"']+)["'][^>]*)>([\s\S]*?)<\/a>/i);
        if (!anchorMatch) continue;

        const detailUrl = anchorMatch[2].startsWith('http')
            ? anchorMatch[2]
            : `https://www.ipo360.in${anchorMatch[2]}`;
        const dataName = extractAttr(anchorMatch[1], 'data-name');
        const displayName = stripHtml(anchorMatch[3]);
        const companyName = (dataName || displayName).trim();
        if (!companyName || /no ipo found/i.test(companyName)) continue;

        const boardAttr = extractAttr(trHtml, 'data-board');
        const boardHint = inferBoardHint(boardAttr || trHtml);
        const boardGroup = boardHint.includes('sme') ? 'sme' : (boardHint === 'mainboard' ? 'mainboard' : '');

        const imgSrc = trHtml.match(/<img\b[^>]+src\s*=\s*["']([^"']+)["']/i)?.[1] || '';
        const logoUrl = isValidIpoLogoUrl(imgSrc) ? imgSrc : null;

        const tdHtmls = trHtml.match(/<td\b[\s\S]*?<\/td>/gi) || [];
        const cells = tdHtmls.map(stripHtml);
        // Columns on IPO360: [0]=Company, [1]=MobileGMP, [2]=MobileEst, [3]=GMP, [4]=Price, [5]=EstList, [6]=Dates, [7]=Listing
        const priceRaw = cells[4] || '';
        const openCloseRaw = cells[6] || '';
        const listingRaw = cells[7] || '';
        const { open, close } = parseDateRangePair(openCloseRaw);
        const listing = parseFlexibleIsoDate(listingRaw, close || open);

        entries.push({
            source: 'ipo360',
            companyName,
            displayName,
            detailUrl,
            logoUrl,
            boardHint,
            boardGroup,
            priceRaw,
            maxPrice: parseMaxPriceText(priceRaw),
            openCloseRaw,
            listingRaw,
            dates: { open, close, allotment: null, listing },
        });
    }

    return entries;
}

function parseIpo360DetailHtml(html, baseMeta = {}) {
    const plain = stripHtml(html);
    const out = {
        source: 'ipo360',
        logoUrl: baseMeta.logoUrl || null,
        registrar: null,
        freshIssueCr: 0,
        ofsCr: 0,
        totalIssueCr: 0,
        lotDistribution: null,
        reservation: null,
        about: null,
        strengths: [],
        risks: [],
        dates: baseMeta.dates || null,
    };

    // 1. Logo fallback inside detail page
    if (!out.logoUrl) {
        const altLogo = String(html || '').match(/<img\b[^>]+src\s*=\s*["'](https:\/\/www\.ipo360\.in\/files\/companies\/[^"']+)["'][^>]*alt\s*=\s*["'][^"']*Logo/i)?.[1]
            || String(html || '').match(/<img\b[^>]+alt\s*=\s*["'][^"']*Logo[^"']*["'][^>]+src\s*=\s*["'](https:\/\/www\.ipo360\.in\/files\/companies\/[^"']+)["']/i)?.[1];
        if (altLogo && isValidIpoLogoUrl(altLogo)) {
            out.logoUrl = altLogo;
        }
    }

    // 2. Registrar from "Registrar & Lead Managers Registrar <Name> Lead Managers" block
    const regMatch = plain.match(/Registrar(?:\s*&\s*Lead\s*Managers)?\s+Registrar\s+([A-Za-z0-9 &.,()-]{3,55}?)(?=\s+Lead\s*Managers|\s+Company\s*Details|$)/i)
        || plain.match(/\bRegistrar\s*:\s*([A-Za-z0-9 &.,()-]{3,55}?)(?=\s+Lead\s*Managers|\s+Address|$)/i);
    if (regMatch?.[1]) {
        out.registrar = inferRegistrarFromText(regMatch[1]);
    }

    // 3. Issue Size / Fresh Issue / Offer For Sale
    const sizeMatch = plain.match(/IPO\s+Size\s+Total\s+(₹\s*[\d,.]+\s*Cr)([\s\S]{0,220})/i);
    if (sizeMatch) {
        out.totalIssueCr = parseCroreValue(sizeMatch[1]);
        const freshPart = sizeMatch[2].match(/Fresh\s+Issue\s+(₹\s*[\d,.]+\s*Cr)/i);
        const ofsPart = sizeMatch[2].match(/Offer\s+For\s+Sale\s+(₹\s*[\d,.]+\s*Cr)/i);
        if (freshPart) out.freshIssueCr = parseCroreValue(freshPart[1]);
        if (ofsPart) out.ofsCr = parseCroreValue(ofsPart[1]);
    } else {
        const freshPart = plain.match(/Fresh\s+Issue\s+(₹\s*[\d,.]+\s*Cr)/i);
        const ofsPart = plain.match(/Offer\s+For\s+Sale\s+(₹\s*[\d,.]+\s*Cr)/i);
        if (freshPart) out.freshIssueCr = parseCroreValue(freshPart[1]);
        if (ofsPart) out.ofsCr = parseCroreValue(ofsPart[1]);
    }

    // 4. Lot Distribution table
    for (const tbl of extractTables(html)) {
        const dist = parseLotDistributionTable(tbl);
        if (dist) {
            out.lotDistribution = dist;
            break;
        }
    }

    // 5. Category Reservation
    const resSection = String(html || '').match(/Category\s+Reservation[\s\S]{0,1800}/i)?.[0] || '';
    const titlePcts = {};
    for (const m of resSection.matchAll(/title\s*=\s*["'](QIB|NII|Ret(?:ail)?)\s*:\s*(\d+(?:\.\d+)?)\s*%["']/gi)) {
        titlePcts[m[1].toLowerCase()] = parseFloat(m[2]);
    }
    const textResMatch = stripHtml(resSection).match(/QIB\s+(\d+(?:\.\d+)?)%\s+NII\s+(\d+(?:\.\d+)?)%\s+Ret(?:ail)?\s+(\d+(?:\.\d+)?)%/i);
    const qibPct = titlePcts.qib ?? (textResMatch ? parseFloat(textResMatch[1]) : null);
    const niiPct = titlePcts.nii ?? (textResMatch ? parseFloat(textResMatch[2]) : null);
    const retPct = titlePcts.ret ?? titlePcts.retail ?? (textResMatch ? parseFloat(textResMatch[3]) : null);
    if (qibPct !== null && niiPct !== null && retPct !== null) {
        out.reservation = {
            qib: qibPct,
            hni: niiPct,
            retail: retPct,
            breakdown: [
                { category: 'QIB', shares: 0, percent: qibPct },
                { category: 'NII', shares: 0, percent: niiPct },
                { category: 'Retail', shares: 0, percent: retPct },
            ],
        };
    }

    // 6. Strengths & Risks lists
    const strengthsSec = String(html || '').match(/Key\s+Business\s+Strengths[\s\S]{0,3000}?(?=<h2|<section|$)/i)?.[0] || '';
    if (strengthsSec) out.strengths = parseListItems(strengthsSec).slice(0, 8);
    const risksSec = String(html || '').match(/<h2[^>]*>\s*Key\s+Risk\s+Factors\s*<\/h2>([\s\S]{0,3500}?)(?=<h[23]|id="modal-title"|$)/i)?.[1] || '';
    if (risksSec) {
        let riskList = parseListItems(risksSec);
        if (riskList.length === 0) {
            const pMatches = risksSec.match(/<p\b[^>]*>([\s\S]*?)<\/p>/gi) || [];
            riskList = pMatches
                .map(stripHtml)
                .filter((t) => t.length >= 15 && !/view all risks|read more/i.test(t));
        }
        out.risks = [...new Set(riskList)].slice(0, 8);
    }

    // 7. About fallback from meta description only if detailed narrative exists
    const overviewSec = String(html || '').match(/<h2[^>]*>[\s\S]{0,40}?(?:About\s+the\s+Company|Company\s+Overview|Business\s+Overview)[\s\S]{0,40}?<\/h2>([\s\S]{0,2000}?)(?=<h2|$)/i)?.[1] || '';
    if (overviewSec) {
        const cleanOverview = stripHtml(overviewSec);
        if (isCleanAboutText(cleanOverview)) out.about = cleanOverview;
    }

    return out;
}

// ============================================================
// Adapter 2: IPO Ji (https://www.ipoji.com)
// ============================================================

function parseIpoJiIndexHtml(html) {
    const entries = [];
    const seen = new Set();
    const linkMatches = String(html || '').matchAll(/<a\b[^>]*href\s*=\s*["'](\/ipo\/([a-z0-9-]+-ipo))["'][^>]*>([\s\S]*?)<\/a>/gi);

    for (const m of linkMatches) {
        const relPath = m[1];
        const slug = m[2];
        if (/^(?:current-ipo|upcoming-ipo|listed-ipo)$/i.test(slug)) continue;
        const fullUrl = `https://www.ipoji.com${relPath}`;
        if (seen.has(fullUrl)) continue;
        seen.add(fullUrl);

        let rawTitle = stripHtml(m[3]) || '';
        rawTitle = rawTitle
            .replace(/^view\s+/i, '')
            .replace(/\s+details$/i, '')
            .replace(/(?:\s+ipo)+$/i, ' IPO')
            .split(/₹|Offer Price|IPO Date/i)[0]
            .trim();
        const slugFallback = slug.replace(/-ipo$/i, '').replace(/-/g, ' ');
        const companyName = rawTitle && rawTitle.length >= 3 ? rawTitle : slugFallback;

        entries.push({
            source: 'ipoji',
            companyName,
            slug,
            detailUrl: fullUrl,
            boardGroup: /\bsme\b/i.test(rawTitle) ? 'sme' : '',
        });
    }
    return entries;
}

function parseIpoJiDetailHtml(html) {
    const plain = stripHtml(html);
    const out = {
        source: 'ipoji',
        logoUrl: null,
        registrar: null,
        freshIssueCr: 0,
        ofsCr: 0,
        lotDistribution: null,
        about: null,
        strengths: [],
        risks: [],
    };

    // 1. Logo: prefer media.ipoji.com/ipo/images/... else valid og:image
    const mediaLogo = String(html || '').match(/https:\/\/media\.ipoji\.com\/ipo\/images\/[^"'\s)]+/i)?.[0];
    const ogLogo = String(html || '').match(/<meta\b[^>]*property\s*=\s*["']og:image["'][^>]*content\s*=\s*["']([^"']+)["']/i)?.[1];
    if (mediaLogo && isValidIpoLogoUrl(mediaLogo)) out.logoUrl = mediaLogo;
    else if (ogLogo && isValidIpoLogoUrl(ogLogo)) out.logoUrl = ogLogo;

    // 2. Clean About paragraph (#aboutCompany)
    const aboutHtml = String(html || '').match(/<p\b[^>]*id\s*=\s*["']aboutCompany["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] || '';
    const cleanedAbout = stripHtml(aboutHtml).replace(/\s*read\s+more\s*$/i, '').trim();
    if (isCleanAboutText(cleanedAbout)) {
        out.about = cleanedAbout;
    }

    // 3. Registrar
    const regMatch = plain.match(/\bRegistrar\s+([A-Za-z0-9 &.,()-]{3,55}?)(?=\s+Lead\s*manager|\s+Market\s*Lot|\s+Check\s+Allotment|$)/i);
    if (regMatch?.[1]) {
        out.registrar = inferRegistrarFromText(regMatch[1]);
    }

    // 4. Fresh Issue & Offer for Sale from summary prose
    const freshMatch = plain.match(/fresh\s+issue\s+of\s+(₹\s*[\d,.]+\s*(?:cr|crore))/i);
    const ofsMatch = plain.match(/offer\s+for\s+sale\s+of\s+(₹\s*[\d,.]+\s*(?:cr|crore))/i);
    if (freshMatch) out.freshIssueCr = parseCroreValue(freshMatch[1]);
    if (ofsMatch) out.ofsCr = parseCroreValue(ofsMatch[1]);

    // 5. Lot Distribution table
    for (const tbl of extractTables(html)) {
        const dist = parseLotDistributionTable(tbl);
        if (dist) {
            out.lotDistribution = dist;
            break;
        }
    }

    // 6. Strengths & Risks blocks
    const strMatch = String(html || '').match(/<h[234][^>]*>\s*Strengths\s*<\/h[234]>([\s\S]{0,2500}?)(?=<h[234]|$)/i)?.[1] || '';
    if (strMatch) out.strengths = parseListItems(strMatch).slice(0, 8);
    const riskMatch = String(html || '').match(/<h[234][^>]*>\s*(?:Risks|Weaknesses|Risk Factors)\s*<\/h[234]>([\s\S]{0,2500}?)(?=<h[234]|$)/i)?.[1] || '';
    if (riskMatch) out.risks = parseListItems(riskMatch).slice(0, 8);

    return out;
}

// ============================================================
// Adapter 3: InvestorGain (https://www.investorgain.com)
// ============================================================

function extractNextFStrings(html) {
    const out = [];
    const marker = 'self.__next_f.push([1,"';
    let pos = 0;
    const text = String(html || '');
    while (pos < text.length) {
        const start = text.indexOf(marker, pos);
        if (start === -1) break;
        let i = start + marker.length;
        let esc = false;
        while (i < text.length) {
            const ch = text[i];
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') break;
            i++;
        }
        try {
            out.push(JSON.parse(text.slice(start + marker.length - 1, i + 1)));
        } catch {
            // Skip malformed chunks.
        }
        pos = i + 1;
    }
    return out;
}

function extractBalancedJsonArray(text, markerIndex) {
    const arrStart = text.indexOf('[', markerIndex);
    if (arrStart === -1) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = arrStart; i < text.length; i++) {
        const ch = text[i];
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (ch === '[') depth++;
        else if (ch === ']') {
            depth--;
            if (depth === 0) return text.slice(arrStart, i + 1);
        }
    }
    return null;
}

function parseInvestorGainIndexHtml(html) {
    const chunks = extractNextFStrings(html);
    let tableRows = null;
    for (const chunk of chunks) {
        const idx = chunk.indexOf('"reportTableData":[');
        if (idx === -1) continue;
        const jsonSlice = extractBalancedJsonArray(chunk, idx);
        if (!jsonSlice) continue;
        try {
            const parsed = JSON.parse(jsonSlice);
            if (Array.isArray(parsed) && parsed.length > 0) {
                tableRows = parsed;
                break;
            }
        } catch {
            // Continue scanning.
        }
    }
    if (!tableRows) return [];

    const entries = [];
    for (const r of tableRows) {
        const nameHtml = String(r?.Name || '');
        const companyName = String(r?.['~ipo_name'] || stripHtml(nameHtml)).trim();
        if (!companyName) continue;

        const folder = String(r?.['~urlrewrite_folder_name'] || '').trim();
        const detailPath = folder.replace(/^\/gmp\//i, '/ipo/');
        const detailUrl = detailPath ? `https://www.investorgain.com${detailPath}` : '';

        const boardHint = inferBoardHint(`${r?.['~IPO_Category'] || ''} ${r?.['~ipo_category1'] || ''} ${stripHtml(nameHtml)}`)
            || (String(r?.['~IPO_Category'] || '').toUpperCase() === 'IPO' ? 'mainboard' : '');
        const boardGroup = boardHint.includes('sme') ? 'sme' : (boardHint === 'mainboard' ? 'mainboard' : '');

        entries.push({
            source: 'investorgain',
            companyName,
            detailUrl,
            boardHint,
            boardGroup,
            priceRaw: String(r?.['Price (₹)'] || ''),
            maxPrice: parseMaxPriceText(r?.['Price (₹)'] || ''),
            lot: parseInt(String(r?.Lot || '').replace(/[^\d]/g, ''), 10) || 0,
            issueSizeRaw: stripHtml(r?.['IPO Size'] || ''),
            dates: {
                open: parseFlexibleIsoDate(r?.['~Srt_Open'] || r?.Open || ''),
                close: parseFlexibleIsoDate(r?.['~Srt_Close'] || r?.Close || ''),
                allotment: parseFlexibleIsoDate(r?.['~Srt_BoA_Dt'] || r?.['BoA Dt'] || ''),
                listing: parseFlexibleIsoDate(r?.['~Str_Listing'] || r?.Listing || ''),
            },
        });
    }
    return entries;
}

function parseInvestorGainDetailHtml(html, baseMeta = {}) {
    const out = {
        source: 'investorgain',
        logoUrl: null,
        registrar: null,
        freshIssueCr: 0,
        ofsCr: 0,
        totalIssueCr: 0,
        faceValue: 0,
        listingAt: '',
        reservation: null,
        dates: baseMeta.dates ? { ...baseMeta.dates } : { open: null, close: null, allotment: null, listing: null },
    };

    const ogImg = String(html || '').match(/<meta\b[^>]*property\s*=\s*["']og:image["'][^>]*content\s*=\s*["']([^"']+)["']/i)?.[1];
    if (ogImg && isValidIpoLogoUrl(ogImg)) {
        out.logoUrl = ogImg;
    }

    for (const tbl of extractTables(html)) {
        const rows = extractTableRows(tbl);
        if (rows.length === 0) continue;

        const headerCells = rows[0].cells.map((c) => c.toUpperCase());
        // Reservation table: Investor Category | Shares
        if (headerCells.some((h) => h.includes('INVESTOR CATEGORY')) && headerCells.some((h) => h.includes('SHARES'))) {
            const breakdown = [];
            let qib = null, hni = null, retail = null;
            for (let r = 1; r < rows.length; r++) {
                const cells = rows[r].cells;
                if (cells.length < 2) continue;
                const cat = cells[0].trim();
                const valStr = cells[1].trim();
                const pctMatch = valStr.match(/(\d+(?:\.\d+)?)\s*%/);
                const pct = pctMatch ? parseFloat(pctMatch[1]) : 0;
                const cl = cat.toLowerCase();
                if (cl.includes('qib')) qib = pct;
                else if (cl.includes('nii') || cl.includes('hni')) hni = pct;
                else if (cl.includes('retail')) retail = pct;
                if (cat) breakdown.push({ category: cat, shares: 0, percent: pct });
            }
            if (breakdown.length > 0 && (qib !== null || retail !== null || hni !== null)) {
                out.reservation = {
                    qib: qib ?? 0,
                    hni: hni ?? 0,
                    retail: retail ?? 0,
                    breakdown,
                };
            }
            continue;
        }

        // KV detail tables
        for (const row of rows) {
            if (row.cells.length < 2) continue;
            const k = row.cells[0];
            const v = row.cells[1];
            if (!k || !v) continue;

            if (/^registrar$/i.test(k)) out.registrar = out.registrar || inferRegistrarFromText(v);
            else if (/^fresh issue$/i.test(k)) out.freshIssueCr = parseCroreValue(v) || out.freshIssueCr;
            else if (/^offer for sale$/i.test(k)) out.ofsCr = parseCroreValue(v) || out.ofsCr;
            else if (/^issue size$/i.test(k)) out.totalIssueCr = parseCroreValue(v) || out.totalIssueCr;
            else if (/^ipo listing at$/i.test(k)) out.listingAt = v;
            else if (/^face value$/i.test(k)) {
                const fv = v.match(/(\d+(?:\.\d+)?)/);
                if (fv) out.faceValue = parseFloat(fv[1]) || 0;
            } else if (/open date/i.test(k) && !out.dates.open) {
                out.dates.open = parseFlexibleIsoDate(v);
            } else if (/close date/i.test(k) && !out.dates.close) {
                out.dates.close = parseFlexibleIsoDate(v, out.dates.open);
            } else if (/allotment/i.test(k) && !out.dates.allotment) {
                out.dates.allotment = parseFlexibleIsoDate(v, out.dates.close || out.dates.open);
            } else if (/listing date/i.test(k) && !out.dates.listing) {
                out.dates.listing = parseFlexibleIsoDate(v, out.dates.allotment || out.dates.close);
            }
        }
    }

    return out;
}

// ============================================================
// Cached Multi-Source Session & Orchestrators
// ============================================================

function createFallbackSession(options = {}) {
    return {
        fetchImpl: options.fetchImpl || global.fetch,
        timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
        ipo360Index: null,
        ipojiIndex: null,
        investorgainIndex: null,
        detailCache: new Map(),
    };
}

async function getIpo360Index(session) {
    if (session.ipo360Index !== null) return session.ipo360Index;
    try {
        const html = await fetchTextClean('https://www.ipo360.in/gmp', { fetchImpl: session.fetchImpl, timeoutMs: session.timeoutMs });
        session.ipo360Index = parseIpo360IndexHtml(html);
    } catch (err) {
        console.warn(`[FallbackSources] IPO360 index failed: ${err.message}`);
        session.ipo360Index = [];
    }
    return session.ipo360Index;
}

async function getIpoJiIndex(session) {
    if (session.ipojiIndex !== null) return session.ipojiIndex;
    try {
        const [curRes, upRes] = await Promise.allSettled([
            fetchTextClean('https://www.ipoji.com/ipo/current-ipo', { fetchImpl: session.fetchImpl, timeoutMs: session.timeoutMs }),
            fetchTextClean('https://www.ipoji.com/ipo/upcoming-ipo', { fetchImpl: session.fetchImpl, timeoutMs: session.timeoutMs }),
        ]);
        const merged = [];
        const seen = new Set();
        for (const res of [curRes, upRes]) {
            if (res.status !== 'fulfilled') continue;
            for (const item of parseIpoJiIndexHtml(res.value)) {
                if (seen.has(item.detailUrl)) continue;
                seen.add(item.detailUrl);
                merged.push(item);
            }
        }
        session.ipojiIndex = merged;
    } catch (err) {
        console.warn(`[FallbackSources] IPOJi index failed: ${err.message}`);
        session.ipojiIndex = [];
    }
    return session.ipojiIndex;
}

async function getInvestorGainIndex(session) {
    if (session.investorgainIndex !== null) return session.investorgainIndex;
    try {
        const html = await fetchTextClean('https://www.investorgain.com/report/live-ipo-gmp/331/all/', { fetchImpl: session.fetchImpl, timeoutMs: session.timeoutMs });
        session.investorgainIndex = parseInvestorGainIndexHtml(html);
    } catch (err) {
        console.warn(`[FallbackSources] InvestorGain index failed: ${err.message}`);
        session.investorgainIndex = [];
    }
    return session.investorgainIndex;
}

async function fetchCachedDetail(session, url, parserFn) {
    if (!url) return null;
    if (session.detailCache.has(url)) return session.detailCache.get(url);
    try {
        const html = await fetchTextClean(url, { fetchImpl: session.fetchImpl, timeoutMs: session.timeoutMs });
        const parsed = parserFn(html);
        session.detailCache.set(url, parsed);
        return parsed;
    } catch (err) {
        console.warn(`[FallbackSources] Detail fetch failed (${url}): ${err.message}`);
        session.detailCache.set(url, null);
        return null;
    }
}

/**
 * Computes which enrichment fields are still absent on an IPO record so fallback
 * tiers only fetch when needed and never overwrite already verified fields.
 */
function inspectMissingFields(ctx) {
    const basic = ctx.basic || {};
    const details = ctx.details || {};
    const pricing = ctx.pricing || {};
    const issue = ctx.issue || {};
    const dates = ctx.dates || {};
    const reservation = ctx.reservation || {};

    return {
        logoUrl: !basic.logoUrl && !ctx.logoUrl,
        registrar: !basic.registrar && !details.registrarDetails?.name,
        freshOrOfs: !(issue.freshIssueCr > 0) && !(issue.ofsCr > 0),
        lotDistribution: !details.lotDistribution || !details.lotDistribution.retailMinShare,
        reservationBreakdown: !Array.isArray(reservation.breakdown) || reservation.breakdown.length === 0,
        about: !isCleanAboutText(details.about),
        strengths: !Array.isArray(details.strengths) || details.strengths.length === 0,
        risks: !Array.isArray(details.risks) || details.risks.length === 0,
        allotmentDate: !dates.allotment,
        listingDate: !dates.listing,
        faceValue: !(pricing.faceValue > 0),
    };
}

function hasAnyMissingField(miss) {
    return Object.values(miss).some(Boolean);
}

/**
 * Cascading HTTP enrichment across:
 *   CDN (assets.ipopremium.in) -> IPO360 -> IPO Ji -> InvestorGain
 */
async function enrichIpoDetailsFromFallbacks(ctx, session = createFallbackSession()) {
    const companyName = ctx.companyName || ctx.basic?.name || '';
    const boardGroup = ctx.boardGroup || '';
    if (!companyName) return {};

    const state = {
        basic: { ...(ctx.basic || {}), ...(ctx.logoUrl ? { logoUrl: ctx.logoUrl } : {}) },
        details: { ...(ctx.details || {}) },
        pricing: { ...(ctx.pricing || {}) },
        issue: { ...(ctx.issue || {}) },
        dates: { ...(ctx.dates || {}) },
        reservation: { ...(ctx.reservation || {}) },
        sourcesUsed: [],
    };

    const mergeDetail = (parsed) => {
        if (!parsed) return;
        let used = false;

        if (!state.basic.logoUrl && parsed.logoUrl && isValidIpoLogoUrl(parsed.logoUrl)) {
            state.basic.logoUrl = parsed.logoUrl;
            used = true;
        }
        if ((!state.basic.registrar || !state.details.registrarDetails?.name) && parsed.registrar?.registrar) {
            state.basic.registrar = state.basic.registrar || parsed.registrar.registrar;
            state.basic.registrarId = state.basic.registrarId || parsed.registrar.registrarId;
            state.details.registrarDetails = {
                ...(state.details.registrarDetails || {}),
                name: state.details.registrarDetails?.name || parsed.registrar.displayName,
                website: state.details.registrarDetails?.website || parsed.registrar.website,
                allotmentLink: state.details.registrarDetails?.allotmentLink || parsed.registrar.portalUrl,
            };
            used = true;
        }
        if (!(state.issue.freshIssueCr > 0) && parsed.freshIssueCr > 0) {
            state.issue.freshIssueCr = parsed.freshIssueCr;
            used = true;
        }
        if (!(state.issue.ofsCr > 0) && parsed.ofsCr > 0) {
            state.issue.ofsCr = parsed.ofsCr;
            used = true;
        }
        if (!(state.issue.totalIssueCr > 0) && parsed.totalIssueCr > 0) {
            state.issue.totalIssueCr = parsed.totalIssueCr;
            used = true;
        }
        if ((!state.details.lotDistribution || !state.details.lotDistribution.retailMinShare) && parsed.lotDistribution) {
            state.details.lotDistribution = parsed.lotDistribution;
            used = true;
        }
        if ((!Array.isArray(state.reservation.breakdown) || state.reservation.breakdown.length === 0) && parsed.reservation?.breakdown?.length > 0) {
            state.reservation = {
                ...state.reservation,
                qib: state.reservation.qib || parsed.reservation.qib || 50,
                hni: state.reservation.hni || parsed.reservation.hni || 15,
                retail: state.reservation.retail || parsed.reservation.retail || 35,
                breakdown: parsed.reservation.breakdown,
            };
            used = true;
        }
        if (!isCleanAboutText(state.details.about) && isCleanAboutText(parsed.about)) {
            state.details.about = parsed.about;
            used = true;
        }
        if ((!Array.isArray(state.details.strengths) || state.details.strengths.length === 0) && Array.isArray(parsed.strengths) && parsed.strengths.length > 0) {
            state.details.strengths = parsed.strengths;
            used = true;
        }
        if ((!Array.isArray(state.details.risks) || state.details.risks.length === 0) && Array.isArray(parsed.risks) && parsed.risks.length > 0) {
            state.details.risks = parsed.risks;
            used = true;
        }
        if (!state.dates.open && parsed.dates?.open) { state.dates.open = parsed.dates.open; used = true; }
        if (!state.dates.close && parsed.dates?.close) { state.dates.close = parsed.dates.close; used = true; }
        if (!state.dates.allotment && parsed.dates?.allotment) { state.dates.allotment = parsed.dates.allotment; used = true; }
        if (!state.dates.listing && parsed.dates?.listing) { state.dates.listing = parsed.dates.listing; used = true; }
        if (!(state.pricing.faceValue > 0) && parsed.faceValue > 0) {
            state.pricing.faceValue = parsed.faceValue;
            used = true;
        }

        if (used && parsed.source && !state.sourcesUsed.includes(parsed.source)) {
            state.sourcesUsed.push(parsed.source);
        }
    };

    // Tier 0: Direct assets.ipopremium.in CDN probe if logo is missing & numeric ID known
    if (!state.basic.logoUrl && ctx.detailUrl) {
        const cdnLogo = await resolveIpAssetLogoUrl(ctx.detailUrl, session.fetchImpl);
        if (cdnLogo) {
            state.basic.logoUrl = cdnLogo;
            state.sourcesUsed.push('ipopremium-cdn');
        }
    }

    let missing = inspectMissingFields(state);
    if (!hasAnyMissingField(missing)) return state;

    // Tier 1: IPO360
    const ipo360Index = await getIpo360Index(session);
    const match360 = matchIndexEntry(companyName, boardGroup, ipo360Index);
    if (match360) {
        if (!state.basic.logoUrl && match360.logoUrl) {
            state.basic.logoUrl = match360.logoUrl;
            state.sourcesUsed.push('ipo360');
        }
        mergeDetail({ source: 'ipo360', dates: match360.dates, totalIssueCr: 0, freshIssueCr: 0, ofsCr: 0 });
        missing = inspectMissingFields(state);
        if (missing.registrar || missing.freshOrOfs || missing.lotDistribution || missing.reservationBreakdown || missing.strengths || missing.risks || missing.logoUrl) {
            const detail360 = await fetchCachedDetail(session, match360.detailUrl, (h) => parseIpo360DetailHtml(h, match360));
            mergeDetail(detail360);
        }
    }

    // Tier 2: IPO Ji (also strong primary source for clean About narrative & lot table)
    missing = inspectMissingFields(state);
    if (hasAnyMissingField(missing)) {
        const ipojiIndex = await getIpoJiIndex(session);
        const matchJi = matchIndexEntry(companyName, boardGroup, ipojiIndex);
        if (matchJi) {
            const detailJi = await fetchCachedDetail(session, matchJi.detailUrl, parseIpoJiDetailHtml);
            mergeDetail(detailJi);
        }
    }

    // Tier 3: InvestorGain (strong fallback for exact Fresh/OFS, Registrar, Dates, Reservation)
    missing = inspectMissingFields(state);
    if (hasAnyMissingField(missing)) {
        const igIndex = await getInvestorGainIndex(session);
        const matchIg = matchIndexEntry(companyName, boardGroup, igIndex);
        if (matchIg) {
            mergeDetail({ source: 'investorgain', dates: matchIg.dates });
            missing = inspectMissingFields(state);
            if (missing.registrar || missing.freshOrOfs || missing.reservationBreakdown || missing.logoUrl || missing.faceValue || missing.allotmentDate || missing.listingDate) {
                const detailIg = await fetchCachedDetail(session, matchIg.detailUrl, (h) => parseInvestorGainDetailHtml(h, matchIg));
                mergeDetail(detailIg);
            }
        }
    }

    return state;
}

/**
 * Emergency multi-site front-page discovery fallback used only if ipopremium.in
 * homepage fails or is gated by Cloudflare.
 */
async function discoverIposFromFallbacks(session = createFallbackSession()) {
    const [idx360, idxIg] = await Promise.all([
        getIpo360Index(session),
        getInvestorGainIndex(session),
    ]);

    const discovered = [];
    const seen = [];

    const addEntry = (entry, suffixLabel) => {
        const existing = matchIndexEntry(entry.companyName, entry.boardGroup, seen);
        if (existing) {
            existing.dates = {
                open: existing.dates?.open || entry.dates?.open || null,
                close: existing.dates?.close || entry.dates?.close || null,
                allotment: existing.dates?.allotment || entry.dates?.allotment || null,
                listing: existing.dates?.listing || entry.dates?.listing || null,
            };
            if (!existing.lot && entry.lot) existing.lot = entry.lot;
            if (!existing['ISSUE SIZE'] && entry.issueSizeRaw) existing['ISSUE SIZE'] = entry.issueSizeRaw;
            if (!existing.PRICE && entry.priceRaw) existing.PRICE = entry.priceRaw;
            return;
        }

        const cleanTitle = entry.companyName.replace(/\bipo\b/gi, '').replace(/\s+/g, ' ').trim();
        const catLabel = entry.boardHint === 'nse-sme'
            ? 'NSE SME'
            : (entry.boardHint === 'bse-sme' ? 'BSE SME' : (entry.boardGroup === 'sme' ? 'SME' : 'Mainboard'));

        const synthetic = {
            COMPANY: `${cleanTitle} ${catLabel}`.trim(),
            PRICE: entry.priceRaw || (entry.maxPrice ? String(entry.maxPrice) : ''),
            LOT: entry.lot ? String(entry.lot) : '',
            'ISSUE SIZE': entry.issueSizeRaw || '',
            'OPEN – CLOSE': entry.openCloseRaw || '',
            ALLOTMENT: entry.dates?.allotment || '',
            LISTING: entry.dates?.listing || entry.listingRaw || '',
            detail_url: null,
            companyName: cleanTitle,
            boardGroup: entry.boardGroup,
            dates: entry.dates || { open: null, close: null, allotment: null, listing: null },
            _fallbackSeed: {
                source: suffixLabel,
                logoUrl: entry.logoUrl || null,
                detailUrl360: entry.source === 'ipo360' ? entry.detailUrl : null,
                detailUrlIg: entry.source === 'investorgain' ? entry.detailUrl : null,
            },
        };
        discovered.push(synthetic);
        seen.push({ companyName: cleanTitle, boardGroup: entry.boardGroup, ...synthetic });
    };

    for (const e of idx360) addEntry(e, 'ipo360');
    for (const e of idxIg) addEntry(e, 'investorgain');

    return discovered;
}

module.exports = {
    REGISTRAR_CANONICAL_RULES,
    inferRegistrarFromUrl,
    inferRegistrarFromText,
    isCloudflareChallenge,
    fetchTextClean,
    isValidIpoLogoUrl,
    extractIpPremiumIdFromUrl,
    resolveIpAssetLogoUrl,
    parseCroreValue,
    parseFlexibleIsoDate,
    parseDateRangePair,
    parseLotDistributionTable,
    isCleanAboutText,
    matchIndexEntry,
    parseIpo360IndexHtml,
    parseIpo360DetailHtml,
    parseIpoJiIndexHtml,
    parseIpoJiDetailHtml,
    parseInvestorGainIndexHtml,
    parseInvestorGainDetailHtml,
    createFallbackSession,
    enrichIpoDetailsFromFallbacks,
    discoverIposFromFallbacks,
};
