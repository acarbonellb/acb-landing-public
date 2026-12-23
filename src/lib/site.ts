import { profile } from "@/shared/profile";

export { SITE_URL } from "@/shared/site-url";

// Site-wide identity used by metadata, the sitemap and the preview images.
export const siteTitle = `${profile.name} — ${profile.title}`;
export const siteDescription = profile.tagline;
