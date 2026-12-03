import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'src', 'data', 'products', 'motorola');
const IMAGES_DIR = path.join(ROOT_DIR, 'public', 'images', 'products', 'motorola');
const PDFS_DIR = path.join(ROOT_DIR, 'public', 'pdf', 'motorola');
const REPORT_PATH = path.join(ROOT_DIR, 'scripts', 'last-import-report.json');

const CATEGORY_URL = 'https://www.stocktotal.com.br/produtos/radio-motorola/';
const ROBOTS_URL = 'https://www.stocktotal.com.br/robots.txt';
const USER_AGENT = 'SegateCatalogBot/1.0 (+https://www.segateradios.com)';
const REQUEST_DELAY_MS = 250;
const REQUEST_TIMEOUT_MS = 15000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decodeHtmlEntities(str = '') {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#8211;|&ndash;/gi, '–')
    .replace(/&#8212;|&mdash;/gi, '—')
    .replace(/&#8220;|&#8221;/gi, '"')
    .replace(/&#8216;|&#8217;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html = '') {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  );
}

function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, CATEGORY_URL);
    u.search = '';
    u.hash = '';
    let pathname = u.pathname.toLowerCase();
    if (!pathname.endsWith('/')) pathname += '/';
    return `${u.protocol}//${u.hostname.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

function slugFromUrl(normalizedUrl) {
  const parts = new URL(normalizedUrl).pathname.split('/').filter(Boolean);
  let slug = parts[parts.length - 1] || 'produto-motorola';
  // Fix known source URL typo on T200BR and unify DGR6175 slug
  if (slug === 'radfio-motorola-t200br') {
    slug = 'radio-motorola-t200br';
  } else if (slug === 'radio-motorola-dgr6175') {
    slug = 'repetidora-motorola-dgr6175';
  }
  return slug;
}

function dedupeKeyFromUrl(normalizedUrl) {
  return slugFromUrl(normalizedUrl)
    .replace(/^radio-motorola-|^repetidora-motorola-/i, '')
    .toLowerCase();
}

function inferCategoryFromText(text = '') {
  const upper = text.toUpperCase();
  if (/\b(SLR\s*5100|DGR\s*6175|REPETIDORA)\b/.test(upper)) return 'repetidoras';
  if (/\b(DEM\s*300|DEM\s*400|DEM\s*500|DGM\s*5000|DGM\s*8000|DGM\s*5500|DGM\s*8500|M[ÓO]VEL|VEICULAR)\b/.test(upper)) {
    return 'moveis';
  }
  return 'portateis';
}

function extractModelFromName(name = '', slug = '') {
  const cleaned = name
    .replace(/^R[áa]dio\s+Motorola\s+/i, '')
    .replace(/^Repetidora\s+Motorola\s+/i, '')
    .replace(/^R[áa]dio\s+Comunicador\s+Motorola\s+/i, '')
    .replace(/^Talkabout\s+/i, '')
    .trim();
  if (cleaned) return cleaned;
  return slug.replace(/^radio-motorola-|^repetidora-motorola-/i, '').toUpperCase();
}

async function fetchWithTimeout(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return res;
}

async function checkRobotsTxt() {
  try {
    const res = await fetchWithTimeout(ROBOTS_URL);
    if (!res.ok) return { allowed: true, note: `robots.txt retornou ${res.status}` };
    const text = await res.text();
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    let inWildcard = false;
    for (const line of lines) {
      if (/^User-agent:\s*\*/i.test(line)) {
        inWildcard = true;
      } else if (/^User-agent:/i.test(line)) {
        inWildcard = false;
      } else if (inWildcard && /^Disallow:\s*(.+)/i.test(line)) {
        const rule = line.replace(/^Disallow:\s*/i, '').trim();
        if (rule === '/produtos/' || rule === '/produtos/radio-motorola/' || rule === '/') {
          return { allowed: false, note: `Bloqueado por robots.txt: ${rule}` };
        }
      }
    }
    return { allowed: true, note: 'Permitido por robots.txt' };
  } catch (err) {
    return { allowed: true, note: `Aviso ao ler robots.txt: ${err.message}` };
  }
}

function isProductUrl(rawHref) {
  if (!rawHref) return false;
  const norm = normalizeUrl(rawHref);
  if (!norm) return false;
  if (!norm.startsWith('https://www.stocktotal.com.br/produtos/')) return false;
  if (norm === normalizeUrl(CATEGORY_URL)) return false;
  if (norm === 'https://www.stocktotal.com.br/produtos/') return false;
  if (norm.endsWith('.pdf/')) return false;
  return norm.includes('/produtos/radio-motorola/') || norm.includes('/produtos/motorola/');
}

function extractCategoryPageLinks(html) {
  const discovered = new Map(); // dedupeKey -> { sourceUrl, canonicalUrl, category }
  const duplicates = [];

  // Scope between H1 and "Produtos relacionados" (or footer) so related gallery doesn't pollute REPETIDORAS
  const h1Idx = html.search(/<h1\b/i);
  const relIdx = html.search(/Produtos\s+relacionados/i);
  const footerIdx = html.search(/<footer\b/i);
  const endIdx = relIdx > h1Idx ? relIdx : footerIdx > h1Idx ? footerIdx : html.length;
  const mainHtml = html.slice(h1Idx > -1 ? h1Idx : 0, endIdx);

  // Locate category markers in mainHtml
  const markers = [
    { key: 'portateis', regex: /<strong[^>]*>\s*PORT[ÁA]TEIS\s*<\/strong>/i },
    { key: 'moveis', regex: /<strong[^>]*>\s*M[ÓO]VEIS\s*<\/strong>/i },
    { key: 'repetidoras', regex: /<strong[^>]*>\s*REPETIDORAS\s*<\/strong>/i },
  ];

  const positions = markers
    .map((m) => {
      const match = mainHtml.match(m.regex);
      return match ? { key: m.key, index: match.index } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.index - b.index);

  for (let i = 0; i < positions.length; i++) {
    const start = positions[i].index;
    const end = i + 1 < positions.length ? positions[i + 1].index : mainHtml.length;
    const slice = mainHtml.slice(start, end);
    const links = [...slice.matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1]);
    for (const rawHref of links) {
      if (!isProductUrl(rawHref)) continue;
      const norm = normalizeUrl(rawHref);
      if (!norm) continue;
      const key = dedupeKeyFromUrl(norm);
      if (discovered.has(key)) {
        duplicates.push({ url: rawHref, canonicalUrl: norm, reason: 'Duplicado na listagem principal' });
        continue;
      }
      discovered.set(key, {
        sourceUrl: rawHref,
        canonicalUrl: norm,
        category: positions[i].key,
      });
    }
  }

  // Also check related section on category page for extra products like T200BR
  if (relIdx > -1) {
    const relSlice = html.slice(relIdx, footerIdx > relIdx ? footerIdx : html.length);
    const relLinks = [...relSlice.matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1]);
    for (const rawHref of relLinks) {
      if (!isProductUrl(rawHref)) continue;
      const norm = normalizeUrl(rawHref);
      if (!norm) continue;
      const key = dedupeKeyFromUrl(norm);
      if (discovered.has(key)) {
        duplicates.push({ url: rawHref, canonicalUrl: norm, reason: 'Duplicado em relacionados da categoria' });
        continue;
      }
      discovered.set(key, {
        sourceUrl: rawHref,
        canonicalUrl: norm,
        category: inferCategoryFromText(norm),
      });
    }
  }

  return { discovered, duplicates };
}

function isInvalidImageUrl(url = '') {
  if (!url) return true;
  const lower = url.toLowerCase();
  if (lower.startsWith('data:image/svg+xml') || lower.includes('svg%3e')) return true;
  if (
    lower.includes('logo-30-anos') ||
    lower.includes('logo-footer') ||
    lower.includes('logo-icon') ||
    lower.includes('logoiso') ||
    lower.includes('gravatar.com')
  ) {
    return true;
  }
  return false;
}

function parseSrcsetBest(srcset = '') {
  const candidates = srcset
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [url, descriptor] = part.split(/\s+/);
      const width = descriptor && descriptor.endsWith('w') ? parseInt(descriptor, 10) : 0;
      return { url, width };
    })
    .filter((c) => c.url && !isInvalidImageUrl(c.url));

  candidates.sort((a, b) => b.width - a.width);
  return candidates[0]?.url || null;
}

function extractImagesFromHtml(productHtmlSlice, fullHtml) {
  const found = [];
  const seen = new Set();

  const addImg = (rawUrl, alt = '') => {
    if (!rawUrl) return;
    let resolved = rawUrl.trim();
    if (resolved.startsWith('//')) resolved = `https:${resolved}`;
    if (resolved.startsWith('/')) resolved = `https://www.stocktotal.com.br${resolved}`;
    if (isInvalidImageUrl(resolved)) return;
    // Prefer original jpg/png over webp-express proxy if both appear, keep clean key
    const cleanKey = resolved.replace(/\.webp$/i, '').toLowerCase();
    if (seen.has(cleanKey)) return;
    seen.add(cleanKey);
    found.push({ url: resolved, alt: decodeHtmlEntities(alt) });
  };

  // 1. From <img> tags inside product's main content slice
  const imgTags = [...productHtmlSlice.matchAll(/<img\b([^>]+)>/gi)];
  for (const match of imgTags) {
    const attrs = match[1];
    const altMatch = attrs.match(/\balt=["']([^"']*)["']/i);
    const alt = altMatch ? altMatch[1] : '';

    const fullImg = attrs.match(/\bdata-full-image=["']([^"']+)["']/i)?.[1];
    const splideLazy = attrs.match(/\bdata-splide-lazy=["']([^"']+)["']/i)?.[1];
    const lazySrc = attrs.match(/\bdata-lazy-src=["']([^"']+)["']/i)?.[1];
    const lazySrcset = attrs.match(/\bdata-lazy-srcset=["']([^"']+)["']/i)?.[1];
    const srcset = attrs.match(/\bsrcset=["']([^"']+)["']/i)?.[1];
    const src = attrs.match(/\bsrc=["']([^"']+)["']/i)?.[1];

    const best =
      (fullImg && !isInvalidImageUrl(fullImg) ? fullImg : null) ||
      (splideLazy && !isInvalidImageUrl(splideLazy) ? splideLazy : null) ||
      (lazySrcset ? parseSrcsetBest(lazySrcset) : null) ||
      (srcset ? parseSrcsetBest(srcset) : null) ||
      (lazySrc && !isInvalidImageUrl(lazySrc) ? lazySrc : null) ||
      (src && !isInvalidImageUrl(src) ? src : null);

    const cleanAlt =
      alt && !/svg%3e|<svg|data:image/i.test(alt) ? alt : '';

    if (best) addImg(best, cleanAlt);
  }

  // 2. Fallback: background-image in inline styles within product slice
  const bgMatches = [...productHtmlSlice.matchAll(/background-image\s*:\s*url\((["']?)([^"')]+)\1\)/gi)];
  for (const m of bgMatches) {
    addImg(m[2], '');
  }

  // 3. Fallback: Open Graph image if nothing found in product slice
  if (found.length === 0) {
    const ogImg = fullHtml.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1];
    if (ogImg) addImg(ogImg, '');
  }

  return found;
}

function parseTechnicalFields(specs, fullText) {
  const joinedSpecs = specs.map((s) => `${s.label}: ${s.value}`).join(' | ');
  const combined = `${joinedSpecs}\n${fullText}`;

  const findSpec = (regex) => {
    const hit = specs.find((s) => regex.test(s.label) || regex.test(s.value));
    return hit ? hit.value : null;
  };

  let frequencyRange = findSpec(/frequ[êe]ncia/i);
  if (!frequencyRange) {
    const m = combined.match(/(\d+(?:[.,]\d+)?\s*[-–a]\s*\d+(?:[.,]\d+)?\s*(?:MHz|GHz)|\b(?:VHF|UHF)\b[^\n.;]*)/i);
    if (m) frequencyRange = m[1].trim();
  }

  let power = findSpec(/pot[êe]ncia/i);
  if (!power) {
    const m = combined.match(/(\d+(?:[.,]\d+)?\s*(?:W|watts?)(?:\s*\/\s*\d+(?:[.,]\d+)?\s*W)?)/i);
    if (m) power = m[1].trim();
  }

  let channels = findSpec(/canais|canal/i);
  if (!channels) {
    const m = combined.match(/(\d+\s*canais)/i);
    if (m) channels = m[1].trim();
  }

  let operationMode = findSpec(/modo|opera[çc][ãa]o|anal[óo]gico|digital/i);
  if (!operationMode) {
    const hasDigital = /\bdigital\b/i.test(combined);
    const hasAnalog = /\banal[óo]gic[oa]\b/i.test(combined);
    if (hasDigital && hasAnalog) operationMode = 'Digital e Analógico';
    else if (hasDigital) operationMode = 'Digital';
    else if (hasAnalog) operationMode = 'Analógico';
  }

  let protectionRating = null;
  const ipMatch = combined.match(/\bIP\s*\d{2}\b/i);
  if (ipMatch) protectionRating = ipMatch[0].replace(/\s+/g, '').toUpperCase();

  let dimensions = findSpec(/dimens[õo]es|tamanho|altura|largura/i);
  if (!dimensions) {
    const m = combined.match(/(\d+(?:[.,]\d+)?\s*[x×]\s*\d+(?:[.,]\d+)?\s*[x×]\s*\d+(?:[.,]\d+)?\s*(?:mm|cm))/i);
    if (m) dimensions = m[1].trim();
  }

  let weight = findSpec(/\bpeso\b/i);
  if (!weight) {
    const m = combined.match(/(\d+(?:[.,]\d+)?\s*(?:g|kg)\b)/i);
    if (m && !/5g|4g/i.test(m[1])) weight = m[1].trim();
  }

  const technologies = [];
  const techChecks = [
    [/\bDMR\b/i, 'DMR'],
    [/\bTDMA\b/i, 'TDMA'],
    [/\bFHSS\b/i, 'FHSS'],
    [/\bMOTOTRBO\b/i, 'MOTOTRBO'],
    [/\bBluetooth\b/i, 'Bluetooth'],
    [/\bWi-?Fi\b/i, 'Wi-Fi'],
    [/\bGPS\b|\bGNSS\b/i, 'GPS / GNSS'],
    [/\bIMPRES\b/i, 'IMPRES'],
    [/\bVOX\b/i, 'VOX'],
    [/\bATEX\b|\bintrinsecamente\s+segur/i, 'Intrinsecamente Seguro'],
    [/\bIP\s*Site\s*Connect\b/i, 'IP Site Connect'],
    [/\bCapacity\s*Plus\b/i, 'Capacity Plus'],
    [/\bSINC\b|\bcancelamento\s+de\s+ru[íi]do/i, 'Cancelamento de Ruído'],
  ];
  for (const [rx, label] of techChecks) {
    if (rx.test(combined)) technologies.push(label);
  }

  return {
    frequencyRange,
    power,
    channels,
    operationMode,
    protectionRating,
    dimensions,
    weight,
    technologies,
  };
}

function parseProductPage(html, entry) {
  const canonicalMatch = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i);
  const canonicalUrl = normalizeUrl(canonicalMatch?.[1] || entry.canonicalUrl) || entry.canonicalUrl;
  const slug = slugFromUrl(canonicalUrl);

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const name = h1Match ? stripTags(h1Match[1]) : slug.replace(/-/g, ' ');
  const model = extractModelFromName(name, slug);
  const resolvedCategory =
    slug === 'radio-motorola-t200br' ? 'portateis' : entry.category;

  // Extract main product slice: from <h1> up to "Produtos relacionados" or <footer>
  const h1Idx = html.search(/<h1\b/i);
  const relMarkerIdx = html.search(/Produtos\s+relacionados/i);
  const footerIdx = html.search(/<footer\b/i);
  const endIdx =
    relMarkerIdx > h1Idx
      ? relMarkerIdx
      : footerIdx > h1Idx
      ? footerIdx
      : html.length;

  const productSlice = html.slice(h1Idx > -1 ? h1Idx : 0, endIdx);

  // Also grab related slice if present
  const relatedSlice =
    relMarkerIdx > -1 ? html.slice(relMarkerIdx, footerIdx > relMarkerIdx ? footerIdx : html.length) : '';

  // Extract PDF links inside product slice (fallback to full html)
  const pdfMatches = [...productSlice.matchAll(/href=["']([^"']*\.pdf(?:\?[^"']*)?)["']/gi)].map((m) => m[1]);
  const catalogPdf = pdfMatches[0] || null;

  // Convert productSlice into structured lines (preserving paragraph and list boundaries)
  const blockText = productSlice
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<\/(?:p|li|h[1-6]|tr|div)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const rawLines = blockText
    .split('\n')
    .map((l) => decodeHtmlEntities(l))
    .filter(Boolean);

  // Filter out breadcrumb lines, repeated title, PDF/quote button labels
  const skipExact = new Set([
    'Home',
    'Produtos',
    'Rádio Motorola',
    name,
    'Catálogo (pdf)',
    'solicite um orçamento',
    'Solicite um orçamento',
  ]);

  const contentLines = [];
  for (const line of rawLines) {
    if (skipExact.has(line)) continue;
    if (/^Cat[áa]logo\s*\(pdf\)$/i.test(line)) continue;
    if (/^solicite\s+um\s+or[çc]amento$/i.test(line)) continue;
    contentLines.push(line);
  }

  // Split into description lines and specifications lines around "ESPECIFICAÇÕES"
  const specHeadingIdx = contentLines.findIndex((l) => /^ESPECIFICA[ÇC][ÕO]ES\s*:?$/i.test(l));
  const descLines = specHeadingIdx > -1 ? contentLines.slice(0, specHeadingIdx) : contentLines;
  const specLines = specHeadingIdx > -1 ? contentLines.slice(specHeadingIdx + 1) : [];

  const description = descLines.join('\n\n').trim();
  const shortDescription = descLines[0]
    ? descLines[0].length > 180
      ? `${descLines[0].slice(0, 177).trim()}...`
      : descLines[0]
    : '';

  const specifications = [];
  const technicalFeatures = [];
  for (const line of specLines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0 && colonIdx < 45) {
      const label = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      if (label && value) {
        specifications.push({ label, value });
        technicalFeatures.push(line);
        continue;
      }
    }
    technicalFeatures.push(line);
    // Map common unlabeled spec lines into clean label/value pairs
    if (/\bcanais?\b/i.test(line)) {
      specifications.push({ label: 'Canais', value: line });
    } else if (/^Opera\s+em\s+modo/i.test(line) || /\b(Digital|Anal[óo]gico)\b/i.test(line)) {
      specifications.push({ label: 'Modo de Operação', value: line.replace(/^Opera\s+em\s+modo\s+/i, '') });
    } else if (/^IP\s*\d{2}/i.test(line)) {
      specifications.push({ label: 'Grau de Proteção', value: line });
    } else if (/\bMHz\b|\bGHz\b/i.test(line)) {
      specifications.push({ label: 'Frequência', value: line });
    } else if (/\b\d+\s*W\b/i.test(line)) {
      specifications.push({ label: 'Potência', value: line });
    } else {
      specifications.push({ label: 'Característica', value: line });
    }
  }

  const techFields = parseTechnicalFields(specifications, `${description}\n${technicalFeatures.join('\n')}`);
  const images = extractImagesFromHtml(productSlice, html);

  // Extract related product links (canonicalized, excluding self)
  const relatedLinks = [...relatedSlice.matchAll(/href=["']([^"']+)["']/gi)]
    .map((m) => m[1])
    .filter((href) => isProductUrl(href))
    .map((href) => normalizeUrl(href))
    .filter((norm) => norm && norm !== canonicalUrl);

  const relatedSlugs = [...new Set(relatedLinks.map((u) => slugFromUrl(u)))];

  // SEO metadata from origin
  const metaDesc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] || '';
  const seoTitle = name;
  const seoDescription = decodeHtmlEntities(metaDesc) || shortDescription;

  return {
    id: slug.replace(/^radio-|^repetidora-/i, ''),
    slug,
    name,
    commercialName: name,
    model,
    brand: 'Motorola',
    category: resolvedCategory,
    subcategory: null,
    description,
    shortDescription,
    specifications,
    technicalFeatures,
    frequencyRange: techFields.frequencyRange,
    power: techFields.power,
    channels: techFields.channels,
    operationMode: techFields.operationMode,
    protectionRating: techFields.protectionRating,
    dimensions: techFields.dimensions,
    weight: techFields.weight,
    technologies: techFields.technologies,
    _remoteImages: images,
    _relatedUrls: [...new Set(relatedLinks)],
    relatedProducts: relatedSlugs,
    sourceUrl: entry.sourceUrl,
    canonicalUrl,
    catalogPdf,
    contactButtonText: 'Falar com especialista',
    quoteButtonText: 'Solicitar orçamento',
    breadcrumbs: [
      { label: 'Início', href: '/' },
      { label: 'Produtos', href: '/produtos/radio-motorola/' },
      { label: name, href: `/produtos/radio-motorola/${slug}/` },
    ],
    seo: {
      title: `${seoTitle} | SEGATE Radiocomunicação`,
      description: seoDescription,
      keywords: [name, `Motorola ${model}`, 'radiocomunicação', entry.category, 'SEGATE'].filter(Boolean),
    },
    collectedAt: new Date().toISOString(),
    collectionStatus: description || specifications.length > 0 ? 'ok' : 'partial',
  };
}

async function downloadProductImages(product, existingData) {
  const remoteImages = product._remoteImages || [];
  const gallery = [];

  for (let i = 0; i < remoteImages.length; i++) {
    const imgObj = remoteImages[i];
    const urlPath = new URL(imgObj.url).pathname;
    let ext = path.extname(urlPath).toLowerCase();
    // Handle .jpg.webp -> .webp
    if (!['.jpg', '.jpeg', '.png', '.webp', '.avif'].includes(ext)) {
      ext = '.jpg';
    }
    const fileName = `${product.slug}-${i + 1}${ext}`;
    const destPath = path.join(IMAGES_DIR, fileName);
    const publicPath = `/images/products/motorola/${fileName}`;

    // Idempotency check: skip re-download if already saved with same sourceUrl and file exists
    const existingEntry = existingData?.gallery?.find((g) => g.sourceUrl === imgObj.url && g.src === publicPath);
    let alreadyExists = false;
    if (existingEntry) {
      try {
        const stat = await fs.stat(destPath);
        if (stat.size > 0) alreadyExists = true;
      } catch {
        alreadyExists = false;
      }
    }

    if (!alreadyExists) {
      try {
        await sleep(100);
        const res = await fetchWithTimeout(imgObj.url);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          await fs.writeFile(destPath, buf);
          gallery.push({
            src: publicPath,
            sourceUrl: imgObj.url,
            alt: imgObj.alt || product.name,
          });
        } else {
          // Keep remote URL safely if download fails
          gallery.push({
            src: imgObj.url,
            sourceUrl: imgObj.url,
            alt: imgObj.alt || product.name,
          });
        }
      } catch {
        gallery.push({
          src: imgObj.url,
          sourceUrl: imgObj.url,
          alt: imgObj.alt || product.name,
        });
      }
    } else {
      gallery.push(existingEntry);
    }
  }

  return {
    mainImage: gallery[0]?.src || null,
    mainImageSourceUrl: gallery[0]?.sourceUrl || null,
    gallery,
  };
}

async function downloadProductPdf(product, existingData) {
  const remotePdf = product.catalogPdf;
  if (!remotePdf) {
    return { catalogPdf: null, catalogPdfSourceUrl: null };
  }

  let resolvedRemotePdf = remotePdf.trim();
  if (resolvedRemotePdf.startsWith('/')) {
    resolvedRemotePdf = `https://www.stocktotal.com.br${resolvedRemotePdf}`;
  }

  const fileName = `${product.slug}.pdf`;
  const destPath = path.join(PDFS_DIR, fileName);
  const publicPath = `/pdf/motorola/${fileName}`;

  let alreadyExists = false;
  if (
    existingData?.catalogPdf === publicPath &&
    existingData?.catalogPdfSourceUrl === resolvedRemotePdf
  ) {
    try {
      const stat = await fs.stat(destPath);
      if (stat.size > 0) alreadyExists = true;
    } catch {
      alreadyExists = false;
    }
  }

  if (!alreadyExists) {
    try {
      await sleep(100);
      const res = await fetchWithTimeout(resolvedRemotePdf);
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 0) {
          await fs.writeFile(destPath, buf);
          return {
            catalogPdf: publicPath,
            catalogPdfSourceUrl: resolvedRemotePdf,
          };
        }
      }
    } catch {
      // Fallback below if download fails
    }
    return {
      catalogPdf: resolvedRemotePdf,
      catalogPdfSourceUrl: resolvedRemotePdf,
    };
  }

  return {
    catalogPdf: publicPath,
    catalogPdfSourceUrl: resolvedRemotePdf,
  };
}

async function main() {
  console.log('=== SEGATE | Importador de Produtos Motorola (StockTotal) ===');
  const robots = await checkRobotsTxt();
  console.log('robots.txt:', robots.note);
  if (!robots.allowed) {
    console.error('Importação abortada por restrição em robots.txt.');
    process.exit(1);
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(IMAGES_DIR, { recursive: true });
  await fs.mkdir(PDFS_DIR, { recursive: true });

  console.log(`Acessando categoria principal: ${CATEGORY_URL}`);
  const catRes = await fetchWithTimeout(CATEGORY_URL);
  if (!catRes.ok) {
    throw new Error(`Falha ao acessar categoria principal: HTTP ${catRes.status}`);
  }
  const catHtml = await catRes.text();
  const { discovered, duplicates } = extractCategoryPageLinks(catHtml);

  console.log(`Links únicos na página principal: ${discovered.size}`);
  console.log(`Duplicidades ignoradas na listagem principal: ${duplicates.length}`);

  const visited = new Set();
  const queue = [...discovered.values()];
  const products = [];
  const failures = [];

  while (queue.length > 0) {
    const entry = queue.shift();
    const dKey = dedupeKeyFromUrl(entry.canonicalUrl);
    if (visited.has(dKey)) continue;
    visited.add(dKey);

    await sleep(REQUEST_DELAY_MS);
    console.log(`[${visited.size}] Coletando: ${entry.canonicalUrl} (${entry.category})`);

    try {
      const res = await fetchWithTimeout(entry.sourceUrl);
      if (!res.ok) {
        failures.push({ url: entry.canonicalUrl, reason: `HTTP ${res.status}` });
        continue;
      }
      const html = await res.text();
      const parsed = parseProductPage(html, entry);

      // Check for any newly discovered related URLs not yet queued (e.g., T200BR)
      for (const relUrl of parsed._relatedUrls) {
        const relKey = dedupeKeyFromUrl(relUrl);
        if (!visited.has(relKey) && !discovered.has(relKey)) {
          const inferredCat = inferCategoryFromText(relUrl);
          const newEntry = {
            sourceUrl: relUrl,
            canonicalUrl: relUrl,
            category: inferredCat,
          };
          discovered.set(relKey, newEntry);
          queue.push(newEntry);
          console.log(`  + Produto adicional descoberto via relacionados: ${relUrl} (${inferredCat})`);
        }
      }

      // Load existing JSON if present for idempotency
      const jsonPath = path.join(DATA_DIR, `${parsed.slug}.json`);
      let existingData = null;
      try {
        existingData = JSON.parse(await fs.readFile(jsonPath, 'utf-8'));
      } catch {
        existingData = null;
      }

      const imageResult = await downloadProductImages(parsed, existingData);
      const pdfResult = await downloadProductPdf(parsed, existingData);

      // Remove internal temp fields before saving
      delete parsed._remoteImages;
      delete parsed._relatedUrls;

      const finalProduct = {
        ...parsed,
        ...imageResult,
        ...pdfResult,
      };

      await fs.writeFile(jsonPath, JSON.stringify(finalProduct, null, 2) + '\n', 'utf-8');
      products.push(finalProduct);
    } catch (err) {
      failures.push({ url: entry.canonicalUrl, reason: err.message });
    }
  }

  // Filter relatedProducts so they only point to slugs that actually exist in imported products
  const validSlugs = new Set(products.map((p) => p.slug));
  for (const p of products) {
    p.relatedProducts = p.relatedProducts.filter((s) => s !== p.slug && validSlugs.has(s));
    const jsonPath = path.join(DATA_DIR, `${p.slug}.json`);
    await fs.writeFile(jsonPath, JSON.stringify(p, null, 2) + '\n', 'utf-8');
  }

  // Build final report
  const byCategory = {
    portateis: products.filter((p) => p.category === 'portateis').map((p) => p.model),
    moveis: products.filter((p) => p.category === 'moveis').map((p) => p.model),
    repetidoras: products.filter((p) => p.category === 'repetidoras').map((p) => p.model),
  };

  const missingFieldsReport = products.map((p) => {
    const missing = [];
    for (const key of [
      'frequencyRange',
      'power',
      'channels',
      'operationMode',
      'protectionRating',
      'dimensions',
      'weight',
      'catalogPdf',
      'mainImage',
    ]) {
      if (p[key] === null || p[key] === '') missing.push(key);
    }
    return { slug: p.slug, name: p.name, missing };
  });

  const report = {
    executedAt: new Date().toISOString(),
    sourceCategoryUrl: CATEGORY_URL,
    totalImported: products.length,
    byCategoryCount: {
      portateis: byCategory.portateis.length,
      moveis: byCategory.moveis.length,
      repetidoras: byCategory.repetidoras.length,
    },
    byCategory,
    duplicatesIgnored: duplicates,
    failures,
    missingFieldsReport,
  };

  await fs.writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf-8');

  console.log('\n=== RELATÓRIO FINAL DA IMPORTAÇÃO ===');
  console.log(`Total de produtos importados: ${report.totalImported}`);
  console.log(`  - Portáteis (${report.byCategoryCount.portateis}): ${byCategory.portateis.join(', ')}`);
  console.log(`  - Móveis (${report.byCategoryCount.moveis}): ${byCategory.moveis.join(', ')}`);
  console.log(`  - Repetidoras (${report.byCategoryCount.repetidoras}): ${byCategory.repetidoras.join(', ')}`);
  console.log(`Duplicidades ignoradas: ${duplicates.length}`);
  console.log(`Falhas: ${failures.length}`);
  if (failures.length > 0) console.log(failures);
  console.log(`Relatório salvo em: ${REPORT_PATH}`);
}

main().catch((err) => {
  console.error('Erro fatal na importação:', err);
  process.exit(1);
});
