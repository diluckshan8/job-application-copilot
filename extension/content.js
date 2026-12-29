// Site-aware JD extractor, recruiter email scanner, and human-in-the-loop Apply highlighter.
// Safe to inject repeatedly; never auto-submits any application form.

(() => {
  const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const IGNORED_EMAIL_DOMAINS = new Set([
    "example.com",
    "example.org",
    "sentry.io",
    "wixpress.com",
    "linkedin.com",
    "foundit.sg",
    "jobstreet.com",
    "jobstreet.com.sg",
    "seek.com.au",
    "schema.org",
    "cvbankas.lt",
    "indeed.com",
    "glassdoor.com",
    "monster.com",
    "mycareersfuture.gov.sg",
  ]);
  const IGNORED_EMAIL_PREFIXES = [
    "noreply",
    "no-reply",
    "donotreply",
    "do-not-reply",
    "notifications",
    "support@",
    "privacy@",
    "legal@",
  ];
  const GENERIC_SITE_EMAIL_PREFIXES = [
    "info@",
    "contact@",
    "hello@",
    "help@",
    "admin@",
    "webmaster@",
    "feedback@",
    "marketing@",
    "sales@",
  ];
  const ASSET_EXTENSIONS = /\.(png|jpe?g|gif|svg|webp|ico|css|js|woff2?|ttf|map)$/i;

  function cleanText(raw) {
    if (!raw) return "";
    return raw
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();
  }

  function queryFirstText(selectors) {
    for (const selector of selectors) {
      const el = document.querySelector(selector);
      if (el) {
        const text = cleanText(el.innerText || el.textContent || "");
        if (text) return text;
      }
    }
    return "";
  }

  function queryLongestText(selectors, minLen = 80) {
    let best = "";
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        const text = cleanText(node.innerText || node.textContent || "");
        if (text.length > best.length) {
          best = text;
        }
      }
      if (best.length >= minLen) {
        return best;
      }
    }
    return best;
  }

  function parseJsonLdJobPosting() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of scripts) {
      try {
        const parsed = JSON.parse(script.textContent || "");
        const candidates = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.["@graph"])
            ? parsed["@graph"]
            : [parsed];
        for (const item of candidates) {
          const type = item?.["@type"];
          const isJob =
            type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"));
          if (!isJob) continue;
          const tmp = document.createElement("div");
          tmp.innerHTML = String(item.description || "");
          const locObj = item.jobLocation;
          const locList = Array.isArray(locObj) ? locObj : locObj ? [locObj] : [];
          const locParts = locList
            .map((loc) => {
              const addr = loc?.address || loc;
              if (typeof addr === "string") return addr;
              return [addr?.addressLocality, addr?.addressRegion, addr?.addressCountry]
                .filter(Boolean)
                .join(", ");
            })
            .filter(Boolean);
          return {
            title: cleanText(String(item.title || "")),
            company: cleanText(
              String(item.hiringOrganization?.name || item.hiringOrganization || "")
            ),
            location: cleanText(locParts.join(" | ")),
            jdText: cleanText(tmp.innerText || tmp.textContent || ""),
          };
        }
      } catch {
        // Skip malformed JSON-LD blocks.
      }
    }
    return null;
  }

  function readMicrodataValue(selector) {
    const el = document.querySelector(selector);
    if (!el) return "";
    if (el.tagName === "META") return cleanText(el.getAttribute("content") || "");
    return cleanText(el.innerText || el.textContent || el.getAttribute("content") || "");
  }

  function parseMicrodataJobPosting() {
    const title = readMicrodataValue('[itemprop="title"]');
    const company =
      readMicrodataValue('[itemprop="hiringOrganization"] [itemprop="name"]') ||
      readMicrodataValue('#jobad_company_title') ||
      readMicrodataValue('[itemprop="hiringOrganization"] img[alt]') ||
      cleanText(
        document
          .querySelector('[itemprop="hiringOrganization"] img[alt]')
          ?.getAttribute("alt") || ""
      );
    const locality = readMicrodataValue('[itemprop="addressLocality"]');
    const country = readMicrodataValue('[itemprop="addressCountry"]');
    const location = [locality, country].filter(Boolean).join(", ");
    const descNode = document.querySelector('[itemprop="description"]');
    const jdText = descNode ? cleanText(descNode.innerText || descNode.textContent || "") : "";
    if (!title && !company && !jdText) return null;
    return { title, company, location, jdText };
  }

  function isElementVisible(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function classifyApplyButton(el) {
    const text = cleanText(
      [el.innerText, el.getAttribute("aria-label"), el.getAttribute("title")]
        .filter(Boolean)
        .join(" ")
    ).toLowerCase();
    if (!text) return null;
    if (text.includes("easy apply")) return { type: "Easy Apply", priority: 100 };
    if (text.includes("quick apply")) return { type: "Quick Apply", priority: 95 };
    if (text.includes("apply on company site") || text.includes("external apply")) {
      return { type: "External Apply", priority: 70 };
    }
    if (
      text === "apply" ||
      text === "apply now" ||
      text === "send cv" ||
      text === "submit cv" ||
      text.includes("apply for this job") ||
      text.includes("apply for this role") ||
      text.includes("submit application") ||
      text.includes("send cv") ||
      text.includes("kandidatuoti") ||
      text.startsWith("apply ")
    ) {
      // Avoid matching filter links like "Applied jobs" or "Apply filters"
      if (text.includes("filter") || text.includes("applied") || text.includes("alert")) {
        return null;
      }
      return { type: "Direct Apply", priority: 80 };
    }
    return null;
  }

  function findBestApplyElement() {
    const candidates = Array.from(
      document.querySelectorAll('button, a[role="button"], a[href]')
    );
    let best = null;
    for (const el of candidates) {
      if (!isElementVisible(el)) continue;
      if (el.getAttribute("aria-disabled") === "true" || el.disabled) continue;
      const classification = classifyApplyButton(el);
      if (!classification) continue;

      let bonus = 0;
      const className = String(el.className || "").toLowerCase();
      if (className.includes("jobs-apply-button")) bonus += 25;
      if (el.getAttribute("data-automation")?.toLowerCase().includes("apply")) bonus += 20;
      if (el.getAttribute("data-ph-at-id")?.toLowerCase().includes("apply")) bonus += 20;
      if (el.tagName === "BUTTON") bonus += 5;

      const score = classification.priority + bonus;
      if (!best || score > best.score) {
        best = { element: el, type: classification.type, score };
      }
    }
    return best;
  }

  function isValidRecruiterEmail(rawEmail) {
    const email = rawEmail.trim().toLowerCase().replace(/[.,;:)>]+$/, "");
    if (!email || !email.includes("@")) return false;
    if (ASSET_EXTENSIONS.test(email)) return false;
    const domain = email.split("@")[1] || "";
    if (IGNORED_EMAIL_DOMAINS.has(domain)) return false;
    if (IGNORED_EMAIL_PREFIXES.some((prefix) => email.startsWith(prefix))) return false;
    const pageHost = (window.location.hostname || "").toLowerCase();
    const rootHost = pageHost.split(".").slice(-2).join(".");
    if (
      rootHost &&
      (domain === rootHost || domain.endsWith(`.${rootHost}`)) &&
      GENERIC_SITE_EMAIL_PREFIXES.some((prefix) => email.startsWith(prefix))
    ) {
      return false;
    }
    return true;
  }

  function extractRecruiterEmails(jdText) {
    const found = new Set();

    // Prioritize explicit mailto links first.
    const mailtoLinks = document.querySelectorAll('a[href^="mailto:"]');
    for (const link of mailtoLinks) {
      const href = String(link.getAttribute("href") || "");
      const addr = href.replace(/^mailto:/i, "").split("?")[0].trim();
      if (isValidRecruiterEmail(addr)) found.add(addr.toLowerCase());
    }

    // Scan JD text next.
    for (const match of jdText.matchAll(EMAIL_REGEX)) {
      const addr = match[0];
      if (isValidRecruiterEmail(addr)) found.add(addr.toLowerCase());
    }

    // Fallback scan over full visible body text.
    if (found.size === 0) {
      const bodyText = document.body?.innerText || "";
      for (const match of bodyText.matchAll(EMAIL_REGEX)) {
        const addr = match[0];
        if (isValidRecruiterEmail(addr)) found.add(addr.toLowerCase());
      }
    }

    return Array.from(found);
  }

  function inferTitleAndCompanyFromDocumentTitle() {
    const raw = cleanText(document.title || "");
    const parts = raw.split(/\s+[\|\-–—]\s+/).map((p) => p.trim()).filter(Boolean);
    const pageHost = (window.location.hostname || "").toLowerCase();
    const isBoardBrand = (s) => {
      const low = s.toLowerCase();
      return (
        /\b(linkedin|foundit|jobstreet|cvbankas|indeed|glassdoor|careers|jobs)\b/i.test(low) ||
        (pageHost && pageHost.includes(low.replace(/\s+/g, "")))
      );
    };
    if (parts.length >= 2) {
      const first = parts[0].replace(/\s*\(.*?\)\s*$/, "");
      let company = parts.slice(1).find((p) => !isBoardBrand(p)) || "";
      if (!company && first.includes(",")) {
        const commaParts = first.split(",").map((p) => p.trim()).filter(Boolean);
        if (commaParts.length >= 2) company = commaParts.at(-1);
      }
      return { title: first, company: company.trim() };
    }
    return { title: raw, company: "" };
  }

  function extractFromLinkedIn() {
    const title = queryFirstText([
      ".job-details-jobs-unified-top-card__job-title h1",
      ".job-details-jobs-unified-top-card__job-title",
      ".jobs-unified-top-card__job-title",
      ".top-card-layout__title",
      "h1.t-24",
    ]);
    const company = queryFirstText([
      ".job-details-jobs-unified-top-card__company-name a",
      ".job-details-jobs-unified-top-card__company-name",
      ".jobs-unified-top-card__company-name a",
      ".jobs-unified-top-card__company-name",
      ".topcard__org-name-link",
    ]);
    const location = queryFirstText([
      ".topcard__flavor--bullet",
      ".job-details-jobs-unified-top-card__primary-description-container",
      ".jobs-unified-top-card__bullet",
    ]);
    const jdText = queryLongestText([
      "#job-details",
      ".jobs-description__content",
      ".jobs-description-content__text",
      ".show-more-less-html__markup",
      ".jobs-box__html-content",
    ]);
    return { site: "LinkedIn", title, company, location, jdText };
  }

  function extractFromFoundit() {
    const jsonLd = parseJsonLdJobPosting();
    const title =
      jsonLd?.title ||
      queryFirstText(['[class*="jobTitle"]', ".jd-header h1", "h1"]);
    const company =
      jsonLd?.company ||
      queryFirstText(['[class*="companyName"]', '[class*="comp-name"]', ".jd-company-name"]);
    const location =
      jsonLd?.location || queryFirstText(['[class*="location"]', ".jd-location"]);
    const jdText =
      (jsonLd?.jdText && jsonLd.jdText.length >= 120 ? jsonLd.jdText : "") ||
      queryLongestText([
        "#jobDescription",
        '[class*="jobDescription"]',
        ".jd-description",
        '[class*="job-desc"]',
      ]);
    return { site: "Foundit SG", title, company, location, jdText };
  }

  function extractFromJobStreet() {
    const jsonLd = parseJsonLdJobPosting();
    const title =
      jsonLd?.title ||
      queryFirstText(['[data-automation="job-detail-title"]', "h1"]);
    const company =
      jsonLd?.company ||
      queryFirstText([
        '[data-automation="advertiser-name"]',
        '[data-automation="job-header-company-name"]',
      ]);
    const location =
      jsonLd?.location ||
      queryFirstText(['[data-automation="job-detail-location"]']);
    const jdText =
      (jsonLd?.jdText && jsonLd.jdText.length >= 120 ? jsonLd.jdText : "") ||
      queryLongestText([
        '[data-automation="jobAdDetails"]',
        '[data-automation="jobDescription"]',
        '[data-automation="job-details"]',
      ]);
    return { site: "JobStreet SG", title, company, location, jdText };
  }

  function extractFallback() {
    const jsonLd = parseJsonLdJobPosting();
    const micro = parseMicrodataJobPosting();
    const title =
      jsonLd?.title ||
      micro?.title ||
      queryFirstText([
        '[data-ph-at-id="job-title"]',
        '[data-qa="job-name"]',
        '[data-automation-id="jobPostingHeader"]',
        "main h1",
        "article h1",
        "h1",
      ]);
    const company =
      jsonLd?.company ||
      micro?.company ||
      queryFirstText([
        '[data-ph-at-id="company-name"]',
        '[data-qa="job-company"]',
        '[class*="company-name"]',
      ]) ||
      document.querySelector('meta[property="og:site_name"]')?.getAttribute("content") ||
      "";
    const location =
      jsonLd?.location ||
      micro?.location ||
      queryFirstText([
        '[data-ph-at-id="job-location"]',
        '[class*="job-location"]',
        '[data-qa="job-location"]',
      ]);
    const jdText =
      (jsonLd?.jdText && jsonLd.jdText.length >= 120 ? jsonLd.jdText : "") ||
      (micro?.jdText && micro.jdText.length >= 120 ? micro.jdText : "") ||
      queryLongestText(
        [
          '[data-ph-at-id="job-description"]',
          '[data-automation-id="jobPostingDescription"]',
          '[data-qa="job-description"]',
          "#job-description",
          ".job-description",
          "article",
          "main",
          '[role="main"]',
        ],
        150
      ) ||
      cleanText(document.body?.innerText || "");

    return { site: "Careers Page", title, company, location, jdText };
  }

  function extractJobData() {
    const host = window.location.hostname.toLowerCase();
    let result;
    if (host.includes("linkedin.com")) {
      result = extractFromLinkedIn();
    } else if (host.includes("foundit.sg")) {
      result = extractFromFoundit();
    } else if (host.includes("jobstreet.com")) {
      result = extractFromJobStreet();
    } else {
      result = extractFallback();
    }

    // Fill missing fields from JSON-LD, Microdata, or document title.
    if (!result.title || !result.company || !result.location || result.jdText.length < 100) {
      const jsonLd = parseJsonLdJobPosting();
      const micro = parseMicrodataJobPosting();
      for (const src of [jsonLd, micro]) {
        if (!src) continue;
        if (!result.title && src.title) result.title = src.title;
        if (!result.company && src.company) result.company = src.company;
        if (!result.location && src.location) result.location = src.location;
        if (result.jdText.length < 100 && src.jdText) result.jdText = src.jdText;
      }
    }
    if (!result.title || !result.company) {
      const inferred = inferTitleAndCompanyFromDocumentTitle();
      if (!result.title) result.title = inferred.title;
      if (!result.company) result.company = inferred.company;
    }
    if (result.jdText.length < 80) {
      result.jdText = cleanText(document.body?.innerText || "");
    }
    // Prepend extracted job location when not already stated in the JD body so country/sponsorship detection is exact.
    if (
      result.location &&
      !result.jdText.slice(0, 400).toLowerCase().includes(result.location.split(",")[0].trim().toLowerCase())
    ) {
      result.jdText = `Location: ${result.location}\n\n${result.jdText}`;
    }

    const applyMatch = findBestApplyElement();
    const emails = extractRecruiterEmails(result.jdText);

    return {
      site: result.site,
      title: result.title || "",
      company: result.company || "",
      jd_text: result.jdText.slice(0, 20000),
      url: window.location.href,
      apply_type: applyMatch ? applyMatch.type : "None detected (use Gmail Draft)",
      apply_button_found: Boolean(applyMatch),
      recruiter_email: emails[0] || "",
      detected_emails: emails,
    };
  }

  function clearPreviousHighlight() {
    document.querySelectorAll(".jobcopilot-highlight-ring").forEach((el) => {
      el.classList.remove("jobcopilot-highlight-ring");
      el.style.removeProperty("outline");
      el.style.removeProperty("outline-offset");
      el.style.removeProperty("box-shadow");
    });
    document.querySelectorAll(".jobcopilot-badge").forEach((badge) => badge.remove());
  }

  async function highlightApplyButton() {
    const match = findBestApplyElement();
    if (!match) {
      return {
        found: false,
        apply_type: "None detected",
        message: "No Easy Apply / Quick Apply / Apply button found on this page. Use Create Gmail Draft instead.",
      };
    }

    const { element, type } = match;
    await new Promise((resolve) => {
      requestAnimationFrame(() => {
        clearPreviousHighlight();
        element.scrollIntoView({ behavior: "smooth", block: "center" });
        element.classList.add("jobcopilot-highlight-ring");
        element.style.outline = "3px solid #000000";
        element.style.outlineOffset = "4px";
        element.style.boxShadow = "0 0 0 7px #FFFFFF, 0 0 0 10px #000000";

        const rect = element.getBoundingClientRect();
        const badge = document.createElement("div");
        badge.className = "jobcopilot-badge";
        badge.textContent = `COPILOT: ${type.toUpperCase()} (HUMAN REVIEW)`;
        Object.assign(badge.style, {
          position: "fixed",
          left: `${Math.max(8, Math.min(window.innerWidth - 280, rect.left))}px`,
          top: `${Math.max(8, rect.top - 34)}px`,
          zIndex: "2147483647",
          background: "#000000",
          color: "#FFFFFF",
          padding: "5px 10px",
          fontFamily: "system-ui, -apple-system, sans-serif",
          fontSize: "11px",
          fontWeight: "700",
          letterSpacing: "0.06em",
          border: "1px solid #FFFFFF",
          pointerEvents: "none",
        });
        document.body.appendChild(badge);
        element.focus({ preventScroll: true });

        window.setTimeout(() => badge.remove(), 6000);
        resolve();
      });
    });

    return {
      found: true,
      apply_type: type,
      message: `Highlighted "${type}" button. Review the form carefully before submitting.`,
    };
  }

  globalThis.__jobCopilotExtract = extractJobData;
  globalThis.__jobCopilotHighlightApply = highlightApplyButton;

  if (!globalThis.__jobCopilotListenerRegistered) {
    globalThis.__jobCopilotListenerRegistered = true;
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "EXTRACT_JD") {
        sendResponse(extractJobData());
        return false;
      }
      if (message?.type === "HIGHLIGHT_APPLY") {
        (async () => {
          const result = await highlightApplyButton();
          sendResponse(result);
        })();
        return true;
      }
      return false;
    });
  }
})();
