import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  CloudFrontClient,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import * as prismic from "@prismicio/client";

const s3 = new S3Client({ region: "us-east-1" });
const cf = new CloudFrontClient({ region: "us-east-1" });

const BUCKET_NAME = "signany2.0-website";
const SITEMAP_KEY = "sitemap.xml";
const INDEX_HTML_KEY = "index.html";
const CLOUDFRONT_ID = "E38S3L94Z7J0R1";
const SITE_URL = "https://esignany.com";
const PRISMIC_REPO = "signany20";
const PRISMIC_BLOG_TYPE = "signany_blogs";
const PRISMIC_ACCESS_TOKEN =
  "ACTUAL_ACCESS_TOKEN_PRESENT_IN_AWS_LAMBDA";
const GTAG_ID = "G-E6XEWT37L9";

// Complete static pages aligned with existing sitemap.xml and routes
const STATIC_PAGES = [
  { url: "/", priority: "1.0", changefreq: "monthly" },
  { url: "/salesforce", priority: "0.9", changefreq: "monthly" },
  { url: "/blog", priority: "0.8", changefreq: "weekly" },
  { url: "/faqs", priority: "0.8", changefreq: "monthly" },
  { url: "/contact-us", priority: "0.7", changefreq: "monthly" },
  { url: "/lifecycle", priority: "0.7", changefreq: "monthly" },
  { url: "/user-guide", priority: "0.7", changefreq: "monthly" },
  { url: "/sf-user-guide", priority: "0.7", changefreq: "monthly" },
  { url: "/verifyHash", priority: "0.6", changefreq: "monthly" },
  { url: "/features/document-setup", priority: "0.9", changefreq: "monthly" },
  { url: "/features/all-documents", priority: "0.9", changefreq: "monthly" },
  { url: "/features/dashboard-analytics", priority: "0.9", changefreq: "monthly" },
  { url: "/features/admin-panel", priority: "0.9", changefreq: "monthly" },
  { url: "/features/sign-page", priority: "0.9", changefreq: "monthly" },
  { url: "/features/integrations-connectors", priority: "0.9", changefreq: "monthly" },
  { url: "/features/audit-report", priority: "0.9", changefreq: "monthly" },
  { url: "/privacy-policy", priority: "0.5", changefreq: "yearly" },
  { url: "/terms-and-conditions", priority: "0.5", changefreq: "yearly" },
];

function getPrismicClient() {
  return prismic.createClient(PRISMIC_REPO, {
    ...(typeof fetch === "function" ? { fetch } : {}),
    accessToken: PRISMIC_ACCESS_TOKEN,
  });
}

// SITEMAP GENERATION 

async function handleSitemapUpdate(event) {
  let updatedDocIds = [];
  if (event?.body) {
    try {
      const rawBody = event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf-8")
        : event.body;
      const payload = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
      if (payload && Array.isArray(payload.documents)) {
        updatedDocIds = payload.documents;
      }
    } catch (e) {
      console.warn("Failed to parse webhook body:", e.message);
    }
  }

  const existingLastmods = {};
  try {
    const response = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET_NAME, Key: SITEMAP_KEY })
    );
    const existingSitemap = await response.Body.transformToString();
    const urlRegex = /<url>([\s\S]*?)<\/url>/g;
    let match;
    while ((match = urlRegex.exec(existingSitemap)) !== null) {
      const locMatch = match[1].match(/<loc>(.*?)<\/loc>/);
      const lastmodMatch = match[1].match(/<lastmod>(.*?)<\/lastmod>/);
      if (locMatch) {
        const urlPath = locMatch[1].trim().replace(SITE_URL, "") || "/";
        if (lastmodMatch) existingLastmods[urlPath] = lastmodMatch[1].trim();
      }
    }
  } catch (e) {
    console.log("No existing sitemap found or error reading it:", e.message);
  }

  const today = new Date().toISOString().split("T")[0];
  const client = getPrismicClient();
  const posts = await client.getAllByType(PRISMIC_BLOG_TYPE, { lang: "*" });

  const blogEntries = posts
    .filter((post) => Boolean(post?.uid))
    .map((post) => {
      const url = `/blog/${post.uid}`;
      const prismicLastmod = post.last_publication_date?.split("T")[0];
      const existingLastmod = existingLastmods[url];
      let lastmod = prismicLastmod || existingLastmod || today;
      if (updatedDocIds.includes(post.id)) {
        lastmod = today;
      } else if (existingLastmod && prismicLastmod) {
        lastmod = prismicLastmod;
      }
      return { url, lastmod, priority: "0.7", changefreq: "monthly" };
    });

  const staticEntries = STATIC_PAGES.map((page) => ({
    ...page,
    lastmod: existingLastmods[page.url] || today,
  }));

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
    ${[...staticEntries, ...blogEntries]
      .map(
        (entry) => `  <url>
        <loc>${SITE_URL}${entry.url}</loc>
        ${entry.lastmod ? `<lastmod>${entry.lastmod}</lastmod>` : ""}
        <changefreq>${entry.changefreq}</changefreq>
        <priority>${entry.priority}</priority>
      </url>`
      )
      .join("\n")}
    </urlset>`;

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: SITEMAP_KEY,
      Body: sitemap,
      ContentType: "application/xml",
      CacheControl: "public, max-age=3600",
    })
  );

  await cf.send(
    new CreateInvalidationCommand({
      DistributionId: CLOUDFRONT_ID,
      InvalidationBatch: {
        Paths: { Quantity: 2, Items: ["/sitemap.xml", "/blog*"] },
        CallerReference: `sitemap-${Date.now()}`,
      },
    })
  );

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Sitemap updated successfully" }),
  };
}

// DYNAMIC BLOG PAGE RENDERING HELPERS (Lambda@Edge Viewer Request) 
let cachedAssets = null;
let cachedAssetsAt = 0;

async function getViteAssets() {
  if (cachedAssets && Date.now() - cachedAssetsAt < 300000) return cachedAssets;
  try {
    const res = await s3.send(
      new GetObjectCommand({ Bucket: BUCKET_NAME, Key: INDEX_HTML_KEY })
    );
    const html = await res.Body.transformToString();
    const js = html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
    const css = html.match(/href="(\/assets\/style-[^"]+\.css)"/)?.[1];
    cachedAssets = {
      js: js || "/assets/PLACEHOLDER_INDEX_HASH.js",
      css: css || "/assets/PLACEHOLDER_STYLE_HASH.css",
    };
    cachedAssetsAt = Date.now();
    return cachedAssets;
  } catch {
    return {
      js: "/assets/PLACEHOLDER_INDEX_HASH.js",
      css: "/assets/PLACEHOLDER_STYLE_HASH.css",
    };
  }
}

function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getFieldValue(doc, field) {
  const value = doc.data?.[field];
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value) && value.length > 0) {
    return value
      .map((b) => (b && typeof b === "object" && typeof b.text === "string" ? b.text.trim() : ""))
      .filter(Boolean)
      .join(" ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  return "";
}

function getImageUrl(doc) {
  const img = doc.data?.cover_photo || doc.data?.featured_image || doc.data?.cover_image;
  return img?.url || `${SITE_URL}/signany-logo.png`;
}

function generateSchemaJson(doc, canonicalUrl, title, metaTitle, metaDesc, coverUrl, author, publishDate) {
  const flag = doc.data?.article_schema;
  const shouldInjectArticle =
    flag === undefined || flag === null || flag === "" || flag === true || flag === "true" || flag === 1 || flag === "1";

  const schemas = [];
  if (shouldInjectArticle) {
    schemas.push({
      "@context": "https://schema.org",
      "@type": "Article",
      mainEntityOfPage: { "@type": "WebPage", "@id": canonicalUrl },
      headline: metaTitle,
      name: title,
      description: metaDesc,
      image: coverUrl ? [coverUrl] : undefined,
      datePublished: publishDate,
      dateModified: doc.last_publication_date || publishDate,
      author: { "@type": "Organization", name: author, url: SITE_URL },
      publisher: {
        "@type": "Organization",
        name: "SignAny 2.0",
        logo: { "@type": "ImageObject", url: `${SITE_URL}/favicon.png` },
      },
      inLanguage: "en-US",
    });
  }

  const faqList = doc.data?.faqs || doc.data?.FAQS || doc.data?.faq_group || doc.data?.faq;
  if (Array.isArray(faqList) && faqList.length > 0) {
    const mainEntity = faqList
      .map((item) => ({
        question: typeof item?.faq_question === "string" ? item.faq_question.trim() : item?.faq_question?.[0]?.text?.trim(),
        answer: typeof item?.faq_answer === "string" ? item.faq_answer.trim() : item?.faq_answer?.[0]?.text?.trim(),
      }))
      .filter((f) => f.question && f.answer)
      .map((f) => ({
        "@type": "Question",
        name: f.question,
        acceptedAnswer: { "@type": "Answer", text: f.answer },
      }));
    if (mainEntity.length > 0) {
      schemas.push({ "@context": "https://schema.org", "@type": "FAQPage", mainEntity });
    }
  }

  const customSchemaRaw =
    getFieldValue(doc, "custom_json_schema") || getFieldValue(doc, "json_schema") || getFieldValue(doc, "custom_schema");
  if (customSchemaRaw) {
    try {
      schemas.push(typeof customSchemaRaw === "string" ? JSON.parse(customSchemaRaw) : customSchemaRaw);
    } catch {}
  }

  return schemas;
}

function buildBlogHtml(post, uid, assets) {
  const data = post.data || {};
  const blogTitle = getFieldValue(post, "blog_title") || getFieldValue(post, "title") || "SignAny 2.0 Blog";
  const metaTitle = getFieldValue(post, "meta_title") || `${blogTitle} | SignAny 2.0`;
  const bodyPreview = (
    getFieldValue(post, "Content") ||
    getFieldValue(post, "content") ||
    getFieldValue(post, "blog_content_editor") ||
    getFieldValue(post, "body")
  ).slice(0, 4000);
  const excerpt = getFieldValue(post, "excerpt") || (bodyPreview ? `${bodyPreview.slice(0, 197)}...` : "");
  const metaDesc = getFieldValue(post, "meta_description") || excerpt || `Read ${blogTitle} on SignAny 2.0.`;
  const keywords = getFieldValue(post, "meta_keywords") || "digital signature, e-signature, electronic signature, document automation, signany";

  const rawCanonical = getFieldValue(post, "canonical_url");
  const canonicalUrl = rawCanonical
    ? rawCanonical.startsWith("http")
      ? rawCanonical
      : `${SITE_URL}${rawCanonical.startsWith("/") ? rawCanonical : `/${rawCanonical}`}`
    : `${SITE_URL}/blog/${uid}`;

  const coverUrl = getImageUrl(post);
  const coverAlt = getFieldValue(post, "image_alt_tag") || data.cover_photo?.alt || blogTitle;
  const author = getFieldValue(post, "author_name") || "SignAny Team";
  const publishDate = data.publish_date || post.first_publication_date || new Date().toISOString();
  const schemas = generateSchemaJson(post, canonicalUrl, blogTitle, metaTitle, metaDesc, coverUrl, author, publishDate);

  return `<!doctype html>
  <html lang="en" prefix="og: http://ogp.me/ns#">
    <head>
      <meta charset="UTF-8" />
      <title>${escapeHtml(metaTitle)}</title>
      <meta name="description" content="${escapeHtml(metaDesc)}" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1" />
      <meta name="keywords" content="${escapeHtml(keywords)}" />
      <meta name="author" content="${escapeHtml(author)}" />
      <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />

      <!-- Favicons -->
      <link rel="shortcut icon" href="${SITE_URL}/favicon.ico" />
      <link rel="icon" type="image/x-icon" href="${SITE_URL}/favicon.ico" />
      <link rel="icon" type="image/png" sizes="64x64" href="${SITE_URL}/favicon.png" />
      <link rel="icon" type="image/svg+xml" href="${SITE_URL}/favicon.svg" />
      <link rel="apple-touch-icon" sizes="180x180" href="${SITE_URL}/favicon.png" />

      <!-- OpenGraph Meta Tags -->
      <meta property="og:type" content="article" />
      <meta property="og:title" content="${escapeHtml(metaTitle)}" />
      <meta property="og:description" content="${escapeHtml(metaDesc)}" />
      <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
      <meta property="og:image" content="${escapeHtml(coverUrl)}" />
      <meta property="og:image:secure_url" content="${escapeHtml(coverUrl)}" />
      <meta property="og:image:alt" content="${escapeHtml(coverAlt)}" />
      <meta property="og:site_name" content="SignAny 2.0" />
      <meta property="og:locale" content="en_US" />
      <meta property="article:published_time" content="${escapeHtml(publishDate)}" />
      <meta property="article:author" content="${escapeHtml(author)}" />

      <!-- Twitter Card Meta Tags -->
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content="${escapeHtml(metaTitle)}" />
      <meta name="twitter:description" content="${escapeHtml(metaDesc)}" />
      <meta name="twitter:image" content="${escapeHtml(coverUrl)}" />
      <meta name="twitter:image:alt" content="${escapeHtml(coverAlt)}" />

      <!-- Google Site Verification & Analytics -->
      <meta name="google-site-verification" content="bimYqBJOUnxyhICD_BwZacn_GIhI_wrhNx4V-6kVeow" />
      <script async src="https://www.googletagmanager.com/gtag/js?id=${GTAG_ID}"></script>
      <script>
        window.dataLayer = window.dataLayer || [];
        function gtag(){dataLayer.push(arguments);}
        gtag('js', new Date());
        gtag('config', '${GTAG_ID}');
      </script>
      <script type="text/javascript">
        (function(c,l,a,r,i,t,y){
          c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};
          t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;
          y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);
        })(window, document, "clarity", "script", "yqvulsp9qd");
      </script>

      <!-- Structured Data (Schema.org JSON-LD) -->
      ${schemas.map((s) => `<script type="application/ld+json">\n${JSON.stringify(s, null, 2).replace(/</g, "\\u003c")}\n</script>`).join("\n    ")}

      <!-- Application Bundle -->
      <script type="module" crossorigin src="${escapeHtml(assets.js)}"></script>
      <link rel="stylesheet" crossorigin href="${escapeHtml(assets.css)}">
    </head>
    <body>
      <div id="root">
        <article>
          <h1>${escapeHtml(blogTitle)}</h1>
          <p>By ${escapeHtml(author)} | ${escapeHtml(publishDate.split("T")[0])}</p>
          ${coverUrl ? `<img src="${escapeHtml(coverUrl)}" alt="${escapeHtml(coverAlt)}" />` : ""}
          ${excerpt ? `<p>${escapeHtml(excerpt)}</p>` : ""}
          ${bodyPreview ? `<p>${escapeHtml(bodyPreview)}</p>` : ""}
        </article>
      </div>
    </body>
  </html>`;
}

// MAIN HANDLER

export const handler = async (event) => {
  try {
    // 1. CloudFront Lambda@Edge Viewer Request -> Dynamic Blog Rendering
    if (event?.Records?.[0]?.cf?.request) {
      const request = event.Records[0].cf.request;
      const uri = request.uri || "/";
      const match = uri.match(/^\/blog\/([^/]+)/);
      const uid = match ? decodeURIComponent(match[1]) : null;

      if (!uid || uri.includes(".")) {
        return request;
      }

      const client = getPrismicClient();
      let post = null;
      try {
        post = await client.getByUID(PRISMIC_BLOG_TYPE, uid);
      } catch {
        try {
          post = await client.getByID(uid);
        } catch {
          post = null;
        }
      }

      if (!post) {
        return {
          status: "404",
          statusDescription: "Not Found",
          headers: {
            "content-type": [{ key: "Content-Type", value: "text/html; charset=UTF-8" }],
            "cache-control": [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }],
          },
          body: `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Article Not Found | SignAny 2.0</title><meta name="robots" content="noindex, nofollow" /></head><body style="font-family:sans-serif;text-align:center;padding:50px;"><h1>404 - Article Not Found</h1><p>The requested article could not be found.</p><a href="/blog">Back to Blog</a></body></html>`,
        };
      }

      const assets = await getViteAssets();
      return {
        status: "200",
        statusDescription: "OK",
        headers: {
          "content-type": [{ key: "Content-Type", value: "text/html; charset=UTF-8" }],
          "cache-control": [{ key: "Cache-Control", value: "public, max-age=3600, s-maxage=86400" }],
        },
        body: buildBlogHtml(post, uid, assets),
      };
    }

    // 2. Prismic Webhook -> Update Sitemap & Invalidate CloudFront
    return await handleSitemapUpdate(event);
  } catch (err) {
    console.error("Error in Lambda execution:", err);
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Failed to process request", details: err.message }),
    };
  }
};
