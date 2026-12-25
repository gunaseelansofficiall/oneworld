import DOMPurify from 'dompurify';

const ALLOWED_TAGS = [
  'p',
  'br',
  'b',
  'strong',
  'i',
  'em',
  'u',
  'ul',
  'ol',
  'li',
  'span',
  'div',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'h3',
  'h4',
  'h5',
  'a',
];

const ALLOWED_ATTR = ['href', 'target', 'rel', 'colspan', 'rowspan'];

const FORBID_TAGS = [
  'script',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'style',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'link',
  'meta',
  'base',
  'img',
  'video',
  'audio',
  'source',
];

const SAFE_URL_REGEX = /^https?:\/\//i;

function escapeHtmlPlainText(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitize untrusted provider fare-rule HTML using DOMPurify with a strict allowlist.
 * - Strips scripts, event handlers, javascript:/data: URLs, iframes, SVG, objects, embeds, and forms.
 * - Preserves legitimate fare-rule formatting (paragraphs, lists, bold, tables, safe https links).
 * - Safe during Next.js SSR (escapes HTML tags when window is unavailable; DOMPurify runs on client hydration).
 */
export function sanitizeFareRuleHtml(rawHtml: string | null | undefined): string {
  const input = String(rawHtml || '').trim();
  if (!input) {
    return 'Standard airline fare rules apply.';
  }

  if (typeof window === 'undefined' || !DOMPurify || typeof DOMPurify.sanitize !== 'function') {
    return escapeHtmlPlainText(input);
  }

  const sanitized = DOMPurify.sanitize(input, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    KEEP_CONTENT: true,
    FORCE_BODY: true,
    RETURN_TRUSTED_TYPE: false,
  });

  // Post-process anchor hrefs in DOM via DOMParser to guarantee no executable URL schemes survive
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<div>${sanitized}</div>`, 'text/html');
    const wrapper = doc.body.firstElementChild;
    if (!wrapper) {
      return escapeHtmlPlainText(input);
    }

    const anchors = wrapper.querySelectorAll('a');
    anchors.forEach((anchor) => {
      const href = (anchor.getAttribute('href') || '').trim();
      if (!href || !SAFE_URL_REGEX.test(href)) {
        anchor.removeAttribute('href');
        anchor.removeAttribute('target');
        anchor.removeAttribute('rel');
      } else {
        anchor.setAttribute('target', '_blank');
        anchor.setAttribute('rel', 'noopener noreferrer');
      }
    });

    return wrapper.innerHTML;
  } catch {
    return escapeHtmlPlainText(sanitized);
  }
}
