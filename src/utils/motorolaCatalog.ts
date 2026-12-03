export type MotorolaCategory = 'portateis' | 'moveis' | 'repetidoras';

export interface ProductSpec {
  label: string;
  value: string;
}

export interface ProductGalleryImage {
  src: string;
  sourceUrl: string;
  alt: string;
}

export interface ProductBreadcrumb {
  label: string;
  href: string;
}

export interface MotorolaProduct {
  id: string;
  slug: string;
  name: string;
  commercialName: string;
  model: string;
  brand: string;
  category: MotorolaCategory;
  subcategory: string | null;
  description: string;
  shortDescription: string;
  specifications: ProductSpec[];
  technicalFeatures: string[];
  frequencyRange: string | null;
  power: string | null;
  channels: string | null;
  operationMode: string | null;
  protectionRating: string | null;
  dimensions: string | null;
  weight: string | null;
  technologies: string[];
  mainImage: string | null;
  mainImageSourceUrl: string | null;
  gallery: ProductGalleryImage[];
  relatedProducts: string[];
  sourceUrl: string;
  canonicalUrl: string;
  catalogPdf: string | null;
  catalogPdfSourceUrl?: string | null;
  contactButtonText: string;
  quoteButtonText: string;
  breadcrumbs: ProductBreadcrumb[];
  seo: {
    title: string;
    description: string;
    keywords: string[];
  };
  collectedAt: string;
  collectionStatus: 'ok' | 'partial' | 'error';
}

export const CATEGORY_LABELS: Record<MotorolaCategory, string> = {
  portateis: 'Portáteis',
  moveis: 'Móveis',
  repetidoras: 'Repetidoras',
};

const CATEGORY_ORDER: Record<MotorolaCategory, number> = {
  portateis: 1,
  moveis: 2,
  repetidoras: 3,
};

export function getMotorolaProducts(): MotorolaProduct[] {
  const modules = import.meta.glob('../data/products/motorola/*.json', { eager: true });
  const uniqueBySlug = new Map<string, MotorolaProduct>();

  for (const mod of Object.values(modules)) {
    const product = ((mod as { default?: MotorolaProduct }).default ?? mod) as MotorolaProduct;
    if (product?.slug && !uniqueBySlug.has(product.slug)) {
      uniqueBySlug.set(product.slug, product);
    }
  }

  return [...uniqueBySlug.values()].sort((a, b) => {
    const catDiff = (CATEGORY_ORDER[a.category] ?? 99) - (CATEGORY_ORDER[b.category] ?? 99);
    if (catDiff !== 0) return catDiff;
    return a.name.localeCompare(b.name, 'pt-BR');
  });
}

export function getMotorolaProductBySlug(slug: string): MotorolaProduct | undefined {
  return getMotorolaProducts().find((p) => p.slug === slug);
}

export function getRelatedMotorolaProducts(product: MotorolaProduct, limit = 6): MotorolaProduct[] {
  const all = getMotorolaProducts();
  const bySlug = new Map(all.map((p) => [p.slug, p]));
  const result: MotorolaProduct[] = [];

  for (const relSlug of product.relatedProducts) {
    if (relSlug === product.slug) continue;
    const found = bySlug.get(relSlug);
    if (found) result.push(found);
    if (result.length >= limit) break;
  }

  return result;
}
