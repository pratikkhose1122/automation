require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const { isFuzzyMatch } = require('./fuzzyMatch');
const { buildCleanIpoIdentity } = require('./sync-gmp');
const { inferRegistrarFromUrl } = require('./ipo-detail-sources');

function buildPatchedRegistrarFields(existingData, actionUrl, nowIso) {
    const inferred = inferRegistrarFromUrl(actionUrl);
    const updatedData = {
        ...existingData,
        details: {
            ...(existingData.details || {}),
            registrarDetails: {
                ...(existingData.details?.registrarDetails || {}),
                allotmentLink: actionUrl,
            },
        },
        updated_at: nowIso,
    };

    if (inferred) {
        updatedData.basic = {
            ...(existingData.basic || {}),
            registrar: existingData.basic?.registrar || inferred.registrar,
            registrarId: existingData.basic?.registrarId || inferred.registrarId,
        };
        if (!updatedData.registrar) {
            updatedData.registrar = inferred.registrar;
        }
        updatedData.details.registrarDetails.name =
            updatedData.details.registrarDetails.name || inferred.displayName;
        updatedData.details.registrarDetails.website =
            updatedData.details.registrarDetails.website || inferred.website;
    }

    updatedData.meta = {
        ...(existingData.meta || {}),
        lastUpdated: nowIso,
    };

    return { updatedData, inferred };
}

function resolveMatchedPublishedIpo(ipos, rawCompanyCell) {
    const identity = buildCleanIpoIdentity(rawCompanyCell);
    const exact = ipos.find((r) => r.id === identity.id);
    if (exact) return exact;

    const candidates = ipos.filter((row) => {
        const dbName = row.data?.basic?.name || row.data?.COMPANY || '';
        if (!dbName || !isFuzzyMatch(identity.companyName, dbName)) return false;
        const rowIsSme = row.id.endsWith('-sme') || /sme/i.test(row.data?.basic?.category || '');
        if (identity.boardGroup === 'sme' && !rowIsSme) return false;
        if (identity.boardGroup === 'mainboard' && rowIsSme) return false;
        return true;
    });

    if (candidates.length === 1) return candidates[0];
    return null;
}

async function fixAllotmentLinks() {
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
    const supabase = createClient(supabaseUrl, supabaseKey);

    const { data: allIpos, error } = await supabase.from('ipos').select('id, data');
    if (error) {
        console.error(error);
        return;
    }
    const ipos = allIpos.filter((i) => i.data?.meta?.published === true || String(i.data?.meta?.published) === 'true');
    console.log(`Found ${ipos.length} published IPOs in DB.`);

    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    let scrapedIpos = [];
    try {
        const page = await browser.newPage();
        await page.goto('https://www.ipopremium.in/', { waitUntil: 'networkidle2', timeout: 60000 });
        scrapedIpos = await page.evaluate(() => {
            const rows = Array.from(document.querySelectorAll('table tr'));
            if (rows.length === 0) return [];
            const headers = Array.from(rows[0].querySelectorAll('th, td')).map((h) => h.innerText.trim().toUpperCase());
            const actionIdx = headers.indexOf('ACTION');
            const companyIdx = headers.indexOf('COMPANY');

            return rows.slice(1).map((row) => {
                const cells = Array.from(row.querySelectorAll('td'));
                if (cells.length === 0) return null;

                const companyCell = cells[companyIdx];
                const companyName = companyCell ? companyCell.innerText.trim() : '';

                const actionCell = cells[actionIdx];
                let actionUrl = '';
                if (actionCell) {
                    const actionLink = actionCell.querySelector('a, button');
                    if (actionLink && actionLink.href) {
                        actionUrl = actionLink.href;
                    } else if (actionLink && actionLink.getAttribute('onclick')) {
                        const m = actionLink.getAttribute('onclick').match(/window\.open\(['"](.*?)['"]/);
                        if (m) actionUrl = m[1];
                    }
                }

                return { companyName, actionUrl };
            }).filter((r) => r && r.companyName && r.actionUrl && !r.actionUrl.includes('/bids/create'));
        });
    } finally {
        await browser.close();
    }

    console.log(`Scraped ${scrapedIpos.length} IPOs with allotment URLs from ipopremium.in.`);

    // First backfill missing registrar names for already-populated allotmentLinks in DB
    const nowIso = new Date().toISOString();
    for (const row of ipos) {
        const existingLink = row.data?.details?.registrarDetails?.allotmentLink || '';
        const existingReg = row.data?.basic?.registrar || row.data?.details?.registrarDetails?.name || '';
        if (existingLink && !existingReg && inferRegistrarFromUrl(existingLink)) {
            const { data: freshRow } = await supabase.from('ipos').select('data').eq('id', row.id).maybeSingle();
            if (!freshRow?.data) continue;
            const { updatedData, inferred } = buildPatchedRegistrarFields(freshRow.data, existingLink, nowIso);
            const { error: bfErr } = await supabase.from('ipos').update({ data: updatedData, updated_at: nowIso }).eq('id', row.id);
            if (!bfErr) {
                console.log(`[AllotmentPatcher] Backfilled registrar for ${row.id} -> ${inferred.registrar}`);
            }
        }
    }

    for (const scraped of scrapedIpos) {
        const match = resolveMatchedPublishedIpo(ipos, scraped.companyName);
        if (!match) continue;

        const { data: freshRow } = await supabase.from('ipos').select('data').eq('id', match.id).maybeSingle();
        const baseData = freshRow?.data || match.data;
        const curLink = baseData?.details?.registrarDetails?.allotmentLink || '';
        const curReg = baseData?.basic?.registrar || '';
        const curRegName = baseData?.details?.registrarDetails?.name || '';
        if (curLink === scraped.actionUrl && curReg && curRegName) {
            continue;
        }
        const { updatedData, inferred } = buildPatchedRegistrarFields(baseData, scraped.actionUrl, nowIso);

        console.log(
            `Found DB match for ${scraped.companyName.replace(/\s+/g, ' ')}: ID ${match.id} -> patching ${scraped.actionUrl}` +
            (inferred ? ` [registrar=${updatedData.basic?.registrar}]` : '')
        );

        const { error: updateError } = await supabase
            .from('ipos')
            .update({ data: updatedData, updated_at: nowIso })
            .eq('id', match.id);
        if (updateError) {
            console.error(`Failed to update allotment URL for ${scraped.companyName}:`, updateError);
        }
    }

    console.log('Done fixing allotment links & registrar backfill!');
}

if (require.main === module) {
    fixAllotmentLinks().catch((err) => {
        console.error('Fatal error in patch-allotment:', err);
        process.exit(1);
    });
}

module.exports = { buildPatchedRegistrarFields, resolveMatchedPublishedIpo, fixAllotmentLinks };
