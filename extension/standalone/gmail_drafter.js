// Zero-OAuth Gmail Compose helper for standalone Chrome extension mode.
// Downloads both generated PDFs locally and opens a pre-filled Gmail Compose tab for human review.

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function buildGmailComposeUrl({ to = "", subject = "", body = "" }) {
  const params = new URLSearchParams({
    view: "cm",
    fs: "1",
    to: to.trim(),
    su: subject.trim(),
    body: body.trim(),
  });
  return `https://mail.google.com/mail/?${params.toString()}`;
}

export function openGmailDraftWithDownloads({
  recipientEmail,
  subject,
  coverLetterBody,
  resumeBlob,
  resumeFilename,
  coverLetterBlob,
  coverLetterFilename,
}) {
  if (resumeBlob && resumeFilename) {
    triggerBlobDownload(resumeBlob, resumeFilename);
  }
  if (coverLetterBlob && coverLetterFilename) {
    setTimeout(() => triggerBlobDownload(coverLetterBlob, coverLetterFilename), 350);
  }
  const composeUrl = buildGmailComposeUrl({
    to: recipientEmail || "",
    subject: subject || "",
    body: coverLetterBody || "",
  });
  if (typeof chrome !== "undefined" && chrome.tabs?.create) {
    void chrome.tabs.create({ url: composeUrl });
  } else {
    window.open(composeUrl, "_blank", "noopener");
  }
  return {
    draft_id: "gmail-compose",
    draft_url: composeUrl,
    recipient_email: (recipientEmail || "").trim(),
    subject: (subject || "").trim(),
  };
}
