import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  const baseUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://ecom-glam.vercel.app';
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', '/product/'],
        disallow: ['/admin/', '/api/', '/checkout', '/order-success/'],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}
