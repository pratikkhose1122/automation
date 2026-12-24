require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const { isFuzzyMatch } = require('./fuzzyMatch');
const { buildCleanIpoIdentity, isCurrentWindowRow } = require('./sync-gmp');
const {
    createFallbackSession,
    enrichIpoDetailsFromFallbacks,
    isCloudflareChallenge,
    isValidIpoLogoUrl,
} = require('./ipo-detail-sources');

function isMissingLogo(row) {
    const logo = row?.data?.basic?.logoUrl || row?.data?.detailed_info?.logo_url || row?.data?.logo_url || '';
    return !isValidIpoLogoUrl(logo);
}

function resolveDbRowForLogo(allRows, companyCell, detailUrl) {
    const identity = buildCleanIpoIdentity(companyCell);
    const exact = allRows.find((r) => r.id === identity.id && r.data);
    if (exact) return exact;

    const candidates = allRows.filter((row) => {
        if (!row?.data) return false;
        const dbName = row.data.basic?.name || row.data.COMPANY || '';
        return dbName && isFuzzyMatch(identity.companyName, dbName);
    });
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
        const active = candidates.find((c) => String(c.data?.meta?.status || '').toUpperCase() !== 'LISTED');
        return active || candidates[0];
    }
    return null;
}

async function fetchFrontPageIpoLinks() {
    const browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36');
        await page.goto('https://www.ipopremium.in/', { waitUntil: 'networkidle2', timeout: 45000 });
        await page.waitForSelector('table tbody tr a[href*="/view/ipo/"]', { timeout: 15000 }).catch(() => {});

        const entries = await page.evaluate(() => {
            const seen = new Set();
            const out = [];
            for (const row of document.querySelectorAll('table tr')) {
                const link = row.querySelector('a[href*="/view/ipo/"]');
                if (!link || !link.href || seen.has(link.href)) continue;
                seen.add(link.href);
                const firstCellText = row.querySelector('td')?.innerText?.trim() || link.innerText.trim();
                out.push({ url: link.href, companyCell: firstCellText });
            }
            return out;
        });
        return entries;
    } catch (err) {
        console.warn(`[LogoPatcher] Could not load ipopremium homepage links: ${err.message}`);
        return [];
    } finally {
        await browser.close();
    }
}

async function tryDomLogoFallback(linkUrl) {
    const browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    try {
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36');
        await page.goto(linkUrl, { waitUntil: 'networkidle2', timeout: 30000 });
        const check = await page.evaluate(() => ({
            title: document.title || '',
            h1: document.querySelector('h1')?.innerText?.trim() || '',
        }));
        if (isCloudflareChallenge(200, `<title>${check.title}</title><h1>${check.h1}</h1>`) || /verify you are human|just a moment/i.test(`${check.title} ${check.h1}`)) {
            return null;
        }
        return page.evaluate(() => {
            const imgs = Array.from(document.querySelectorAll('img'));
            for (const img of imgs) {
                const candidate = (img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.src || '').trim();
                if (!candidate || /ipopremium|\/img\/ads\/|logo-light|logo-dark|placeholder/i.test(candidate)) continue;
                if (img.closest('.ip-logo') || /\/images\/ipo\//i.test(candidate) || (img.alt || '').toLowerCase().includes('logo')) {
                    return candidate;
                }
            }
            return null;
        });
    } catch {
        return null;
    } finally {
        await browser.close();
    }
}

async function fixLogos() {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseKey) {
        throw new Error('Missing SUPABASE_URL or SUPABASE key');
    }
    const supabase = createClient(supabaseUrl, supabaseKey);

    const forceRefresh = String(process.env.FORCE_LOGO_REFRESH || '').toLowerCase() === 'true'
        || process.argv.includes('--force');

    const { data: ipos, error } = await supabase.from('ipos').select('id, data');
    if (error) {
        console.error('[LogoPatcher] Supabase fetch error:', error);
        return;
    }

    const activeMissing = ipos.filter((row) => {
        const d = row.data || {};
        const pub = d.meta?.published === true || String(d.meta?.published) === 'true';
        if (!pub) return false;
        return forceRefresh ? String(d.meta?.status || '').toUpperCase() !== 'LISTED' : (isCurrentWindowRow(row) && isMissingLogo(row));
    });

    console.log(`[LogoPatcher] Found ${ipos.length} DB IPOs; ${activeMissing.length} current-window active IPO(s) missing logos.`);
    if (activeMissing.length === 0 && !forceRefresh) {
        console.log('[LogoPatcher] All active IPOs already have valid logos. Exiting immediately.');
        return;
    }

    // Fetch ipopremium homepage ONLY for clean a[href*="/view/ipo/"] numeric IDs -> CDN URLs
    const frontLinks = await fetchFrontPageIpoLinks();
    console.log(`[LogoPatcher] Found ${frontLinks.length} /view/ipo/ link(s) on ipopremium homepage.`);

    const detailUrlByDbId = new Map();
    for (const entry of frontLinks) {
        const matched = resolveDbRowForLogo(ipos, entry.companyCell, entry.url);
        if (matched && !detailUrlByDbId.has(matched.id)) {
            detailUrlByDbId.set(matched.id, entry.url);
        }
    }

    const fallbackSession = createFallbackSession();
    let updatedCount = 0;

    for (const row of activeMissing) {
        const d = row.data || {};
        const companyName = d.basic?.name || d.COMPANY || row.id;
        const boardGroup = String(row.id).endsWith('-sme') || /sme/i.test(d.basic?.category || '') ? 'sme' : 'mainboard';
        const detailUrl = d.detail_url || detailUrlByDbId.get(row.id) || null;

        let resolvedLogo = null;
        let resolvedSource = '';

        try {
            const enriched = await enrichIpoDetailsFromFallbacks(
                {
                    companyName,
                    boardGroup,
                    detailUrl,
                    basic: d.basic || {},
                    details: d.details || {},
                    pricing: d.pricing || {},
                    issue: d.issue || {},
                    dates: d.dates || {},
                    reservation: d.reservation || {},
                },
                fallbackSession
            );
            if (enriched?.basic?.logoUrl && isValidIpoLogoUrl(enriched.basic.logoUrl)) {
                resolvedLogo = enriched.basic.logoUrl;
                resolvedSource = (enriched.sourcesUsed || []).join('+') || 'http-fallback';
            }
        } catch (err) {
            console.warn(`[LogoPatcher] HTTP fallback failed for ${row.id}: ${err.message}`);
        }

        if (!resolvedLogo && detailUrl) {
            const domLogo = await tryDomLogoFallback(detailUrl);
            if (domLogo && isValidIpoLogoUrl(domLogo)) {
                resolvedLogo = domLogo;
                resolvedSource = 'ipopremium-dom';
            }
        }

        if (!resolvedLogo) {
            console.log(`[LogoPatcher] Still no logo found for ${row.id} (${companyName}).`);
            continue;
        }

        // Fresh re-read before patching so concurrent updates are never clobbered
        const { data: freshRow, error: freshErr } = await supabase
            .from('ipos')
            .select('data')
            .eq('id', row.id)
            .maybeSingle();

        if (freshErr || !freshRow?.data) continue;
        const nowIso = new Date().toISOString();
        const updatedData = {
            ...freshRow.data,
            basic: {
                ...(freshRow.data.basic || {}),
                logoUrl: resolvedLogo,
            },
            ...(freshRow.data.detailed_info ? { detailed_info: { ...freshRow.data.detailed_info, logo_url: resolvedLogo } } : {}),
            meta: {
                ...(freshRow.data.meta || {}),
                lastUpdated: nowIso,
            },
            updated_at: nowIso,
        };

        const { error: updateErr } = await supabase
            .from('ipos')
            .update({ data: updatedData, updated_at: nowIso })
            .eq('id', row.id);

        if (updateErr) {
            console.error(`[LogoPatcher] Failed updating ${row.id}: ${updateErr.message}`);
        } else {
            console.log(`[LogoPatcher][${resolvedSource}] Updated logo for ${row.id} -> ${resolvedLogo}`);
            updatedCount++;
        }
    }

    console.log(`[LogoPatcher] Done! Patched=${updatedCount}/${activeMissing.length} missing active IPO logos.`);
}

if (require.main === module) {
    fixLogos().catch((err) => {
        console.error('[LogoPatcher] Fatal error:', err);
        process.exit(1);
    });
}

module.exports = { isMissingLogo, resolveDbRowForLogo, fixLogos };
