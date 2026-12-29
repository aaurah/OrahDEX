import { Router } from "express";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "@workspace/db";
import { supportTicketsTable, supportFaqsTable, platformSettingsTable } from "@workspace/db/schema";
import { eq, desc, asc, inArray } from "drizzle-orm";
import rateLimit from "express-rate-limit";
import { logger } from "../lib/logger.js";
import { sendMail } from "../lib/mailer.js";
import { notifyNewTicket, sendTestNotification } from "../lib/notifier.js";
import { requireAdminToken } from "../middleware/adminAuth.js";
import {
  decryptPlatformSecret,
  encryptPlatformSecret,
  isPlatformSecretConfigured,
} from "../lib/platformSecrets.js";

const SUPPORT_SECRET_KEYS = new Set([
  "notif_telegram_token",
  "notif_ntfy_topic",
  "notif_discord_webhook",
  "notif_pushover_token",
  "notif_pushover_user",
  "notif_telegram_chat_id",
  "notif_ntfy_server",
]);

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}


/* Per-ticket capability token (R27-1): issued once at creation, only its
   SHA-256 hash is stored. Reading a ticket requires presenting the token;
   sequential ids alone disclose nothing. Legacy tickets (NULL hash) are
   admin/email-only. */
export function supportTicketTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
export function validSupportTicketToken(token: unknown, storedHash: string | null | undefined): boolean {
  if (typeof token !== "string" || !token.startsWith("st1_") || !storedHash) return false;
  const actual = Buffer.from(supportTicketTokenHash(token), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function publicTicket<T extends { accessTokenHash?: unknown }>(ticket: T) {
  const { accessTokenHash: _omit, ...rest } = ticket;
  return rest;
}

const router = Router();
const contactLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false });
const ticketReadLimiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false });
const faqReadLimiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false });
// Bounded pagination: public FAQ reads can never return an unbounded set.
export function boundedFaqPage(query: Record<string, unknown>): { limit: number; offset: number } {
  const rawLimit = Number(query.limit);
  const rawOffset = Number(query.offset);
  return {
    limit: Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 100,
    offset: Number.isSafeInteger(rawOffset) && rawOffset > 0 ? Math.min(rawOffset, 10_000) : 0,
  };
}
const SUPPORT_CATEGORIES = new Set(["general","account","trading","deposit","withdrawal","technical","billing","security","other"]);
const TICKET_STATUSES = new Set(["open","in_progress","replied","closed"]);
const TICKET_PRIORITIES = new Set(["low","normal","high","urgent"]);
function boundedText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
}
function singleLine(v: string): string { return v.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim(); }
function validTicketId(v: string): number | null {
  if (!/^[1-9]\d{0,14}$/.test(v)) return null;
  const n = Number(v); return Number.isSafeInteger(n) ? n : null;
}
// Defense in depth: admin support routes do not depend on mount order.
router.use("/admin/support", requireAdminToken);

/* ── PUBLIC: Submit contact form ticket ────────────────────────────────────── */
router.post("/support/contact", contactLimiter, async (req, res) => {
  try {
    const body = req.body ?? {};
    const name = boundedText(body.name, 100);
    const email = boundedText(body.email, 254);
    const subjectRaw = boundedText(body.subject, 200);
    const message = boundedText(body.message, 5000);
    const category = body.category === undefined ? "general" : body.category;
    if (!name || !email || !subjectRaw || !message || typeof category !== "string" || !SUPPORT_CATEGORIES.has(category)) {
      res.status(400).json({ error: "Valid name, email, subject, category and message are required" });
      return;
    }
    const subject = singleLine(subjectRaw);
    const emailRx = /^[^\s@]+@[^\s@.]+\.[^\s@.]+$/;
    if (!emailRx.test(email) || /[\r\n]/.test(email)) {
      res.status(400).json({ error: "Invalid email address" });
      return;
    }

    const accessToken = `st1_${randomBytes(32).toString("base64url")}`;
    const [ticket] = await db.insert(supportTicketsTable).values({
      accessTokenHash: supportTicketTokenHash(accessToken),
      name: singleLine(name),
      email: email.toLowerCase(),
      subject,
      category,
      message,
      status: "open",
      priority: "normal",
    }).returning();

    const settings = await db.select().from(platformSettingsTable)
      .where(inArray(platformSettingsTable.key, ["support_email", "contact_email"]));
    const get = (k: string) => settings.find(r => r.key === k)?.value ?? "";
    const configuredEmail = get("support_email") || get("contact_email");
    const supportEmail = /^[^\s@\r\n]+@[^\s@.]+\.[^\s@.]+$/.test(configuredEmail) ? configuredEmail : "support@orahdex.com";

    try {
      await sendMail({
        from: supportEmail,
        to: supportEmail,
        subject: `[Support Ticket #${ticket.id}] ${ticket.subject}`,
        text: `New support ticket from ${ticket.name} <${ticket.email}>\n\nCategory: ${ticket.category}\n\nMessage:\n${ticket.message}`,
        html: `<h3>New Support Ticket #${ticket.id}</h3><p><strong>From:</strong> ${escapeHtml(ticket.name)} &lt;${escapeHtml(ticket.email)}&gt;</p><p><strong>Category:</strong> ${escapeHtml(ticket.category)}</p><p><strong>Subject:</strong> ${escapeHtml(ticket.subject)}</p><hr><p>${escapeHtml(ticket.message).replace(/\n/g, "<br>")}</p>`,
      });
    } catch (mailErr: any) {
      logger.warn({ err: mailErr?.message }, "Support ticket mail notification failed");
    }

    try {
      await sendMail({
        from: supportEmail,
        to: ticket.email,
        subject: `[Support Ticket #${ticket.id}] We received your message`,
        text: `Hi ${ticket.name},\n\nWe received your support ticket. View it privately here (keep this link secret):\nhttps://orahdex.com/support/thread/${ticket.id}#token=${accessToken}\n\nOrahDEX Support`,
      });
    } catch (mailErr: any) {
      logger.warn({ err: mailErr?.message }, "Support ticket confirmation mail failed");
    }
    logger.info({ id: ticket.id }, "Support ticket created");

    notifyNewTicket({
      id: ticket.id,
      name: ticket.name,
      email: ticket.email,
      subject: ticket.subject,
      category: ticket.category,
      message: ticket.message,
      priority: ticket.priority,
    }).catch(e => logger.warn({ err: e?.message }, "notifyNewTicket failed"));

    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, ticketId: ticket.id, accessToken, message: "Your message has been received. We'll get back to you shortly." });
  } catch (err: any) {
    logger.error({ err: err?.message }, "Support contact error");
    res.status(500).json({ error: "Failed to submit ticket" });
  }
});

/* ── OWNER: Get a single ticket — requires its capability token ─────────── */
router.get("/support/tickets/:id", ticketReadLimiter, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  try {
    const id = validTicketId(String(req.params.id));
    if (id === null) { res.status(404).json({ error: "Ticket not found" }); return; }
    const auth = req.headers.authorization;
    const token = req.headers["x-support-ticket-token"]
      ?? (typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : undefined);
    const [ticket] = await db.select().from(supportTicketsTable)
      .where(eq(supportTicketsTable.id, id));
    // Same 404 for missing, legacy and wrong-token: ids are not enumerable.
    if (!ticket || !validSupportTicketToken(token, ticket.accessTokenHash)) {
      res.status(404).json({ error: "Ticket not found" }); return;
    }
    res.json(publicTicket(ticket));
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── PUBLIC: Get published FAQs ────────────────────────────────────────────── */
router.get("/support/faqs", faqReadLimiter, async (req, res) => {
  try {
    const { limit, offset } = boundedFaqPage(req.query as Record<string, unknown>);
    const faqs = await db.select().from(supportFaqsTable)
      .where(eq(supportFaqsTable.isPublished, true))
      .orderBy(asc(supportFaqsTable.order), asc(supportFaqsTable.id))
      .limit(limit).offset(offset);
    res.json(faqs);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Get all tickets ─────────────────────────────────────────────────── */
router.get("/admin/support/tickets", async (req, res) => {
  try {
    res.setHeader("Cache-Control", "private, no-store");
    const tickets = await db.select().from(supportTicketsTable)
      .orderBy(desc(supportTicketsTable.createdAt)).limit(200);
    res.json(tickets.map(publicTicket));
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Update ticket (status, reply) ──────────────────────────────────── */
router.patch("/admin/support/tickets/:id", async (req, res) => {
  try {
    const id = validTicketId(String(req.params.id));
    if (id === null) { res.status(404).json({ error: "Ticket not found" }); return; }
    const { status, priority, adminReply } = req.body ?? {};
    if ((status !== undefined && !TICKET_STATUSES.has(status))
      || (priority !== undefined && !TICKET_PRIORITIES.has(priority))
      || (adminReply !== undefined && (typeof adminReply !== "string" || adminReply.length > 5000))) {
      res.status(400).json({ error: "Invalid status, priority or reply" }); return;
    }
    const updates: any = { updatedAt: new Date() };
    if (status) updates.status = status;
    if (priority) updates.priority = priority;
    if (adminReply !== undefined) {
      updates.adminReply = adminReply;
      updates.repliedAt = new Date();
      if (status !== "closed") updates.status = "replied";
    }
    const [ticket] = await db.update(supportTicketsTable)
      .set(updates)
      .where(eq(supportTicketsTable.id, id))
      .returning();

    if (!ticket) { res.status(404).json({ error: "Ticket not found" }); return; }

    if (adminReply && ticket.email) {
      try {
        const settings = await db.select().from(platformSettingsTable);
        const siteName = settings.find(r => r.key === "site_name")?.value || "OrahDEX";
        const supportEmail = settings.find(r => r.key === "support_email")?.value || "support@orahdex.com";
        await sendMail({
          from: supportEmail,
          to: ticket.email,
          subject: singleLine(`Re: [Ticket #${ticket.id}] ${ticket.subject}`),
          text: `Hi ${ticket.name},\n\n${adminReply}\n\nBest regards,\n${siteName} Support Team\n${supportEmail}`,
          html: `<p>Hi ${escapeHtml(ticket.name)},</p><p>${escapeHtml(adminReply).replace(/\n/g, "<br>")}</p><p>Best regards,<br><strong>${escapeHtml(siteName)} Support Team</strong></p>`,
        });
      } catch (mailErr: any) {
        logger.warn({ err: mailErr?.message }, "Support reply mail failed");
      }
    }

    res.json(publicTicket(ticket));
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Delete ticket ───────────────────────────────────────────────────── */
router.delete("/admin/support/tickets/:id", async (req, res) => {
  try {
    const id = validTicketId(String(req.params.id));
    if (id === null) { res.status(404).json({ error: "Ticket not found" }); return; }
    await db.delete(supportTicketsTable).where(eq(supportTicketsTable.id, id));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Get all FAQs ────────────────────────────────────────────────────── */
router.get("/admin/support/faqs", async (_req, res) => {
  try {
    const faqs = await db.select().from(supportFaqsTable)
      .orderBy(asc(supportFaqsTable.order), asc(supportFaqsTable.id))
      .limit(500);
    res.json(faqs);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Create FAQ ──────────────────────────────────────────────────────── */
router.post("/admin/support/faqs", async (req, res) => {
  try {
    const body = req.body ?? {};
    const question = boundedText(body.question, 500);
    const answer = boundedText(body.answer, 5000);
    const category = body.category === undefined ? "general" : body.category;
    const isPublished = body.isPublished === undefined ? true : body.isPublished;
    if (!question || !answer || typeof category !== "string" || category.length > 64 || typeof isPublished !== "boolean") {
      res.status(400).json({ error: "question and answer are required" });
      return;
    }
    const [faq] = await db.insert(supportFaqsTable).values({
      question,
      answer,
      category,
      isPublished,
    }).returning();
    res.json(faq);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Update FAQ ──────────────────────────────────────────────────────── */
router.put("/admin/support/faqs/:id", async (req, res) => {
  try {
    const id = validTicketId(String(req.params.id));
    if (id === null) { res.status(404).json({ error: "FAQ not found" }); return; }
    const { question, answer, category, isPublished } = req.body ?? {};
    if ((question !== undefined && !boundedText(question, 500))
      || (answer !== undefined && !boundedText(answer, 5000))
      || (category !== undefined && (typeof category !== "string" || category.length > 64))
      || (isPublished !== undefined && typeof isPublished !== "boolean")) {
      res.status(400).json({ error: "Invalid FAQ fields" }); return;
    }
    const updates: any = { updatedAt: new Date() };
    if (question !== undefined) updates.question = question;
    if (answer !== undefined) updates.answer = answer;
    if (category !== undefined) updates.category = category;
    if (isPublished !== undefined) updates.isPublished = isPublished;
    const [faq] = await db.update(supportFaqsTable).set(updates).where(eq(supportFaqsTable.id, id)).returning();
    if (!faq) { res.status(404).json({ error: "FAQ not found" }); return; }
    res.json(faq);
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Delete FAQ ──────────────────────────────────────────────────────── */
router.delete("/admin/support/faqs/:id", async (req, res) => {
  try {
    const id = validTicketId(String(req.params.id));
    if (id === null) { res.status(404).json({ error: "FAQ not found" }); return; }
    await db.delete(supportFaqsTable).where(eq(supportFaqsTable.id, id));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Get support settings ────────────────────────────────────────────── */
router.get("/admin/support/settings", requireAdminToken, async (_req, res) => {
  try {
    const rows = await db.select().from(platformSettingsTable);
    const keys = [
      "support_email", "support_email_legal", "support_email_billing",
      "support_email_press", "support_email_privacy", "support_chat_enabled",
      "support_chat_welcome", "support_chat_offline_msg", "support_hours",
      "support_response_time", "support_telegram_url", "support_discord_url",
      "notif_telegram_token", "notif_telegram_chat_id",
      "notif_ntfy_topic", "notif_ntfy_server",
      "notif_discord_webhook",
      "notif_pushover_token", "notif_pushover_user",
      "notif_enabled",
    ];
    const settings: Record<string, string> = {};
    const configuredSecrets: Record<string, boolean> = {};
    for (const key of keys) {
      const value = rows.find(r => r.key === key)?.value ?? "";
      if (SUPPORT_SECRET_KEYS.has(key)) {
        settings[key] = "";
        configuredSecrets[key] = isPlatformSecretConfigured(value);
      } else {
        settings[key] = value;
      }
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ ...settings, _configuredSecrets: configuredSecrets });
  } catch (err: any) {
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Save support settings ──────────────────────────────────────────── */
router.post("/admin/support/settings", requireAdminToken, async (req, res) => {
  try {
    const body = req.body ?? {};
    const allowed = [
      "support_email", "support_email_legal", "support_email_billing",
      "support_email_press", "support_email_privacy", "support_chat_enabled",
      "support_chat_welcome", "support_chat_offline_msg", "support_hours",
      "support_response_time", "support_telegram_url", "support_discord_url",
      "notif_telegram_token", "notif_telegram_chat_id",
      "notif_ntfy_topic", "notif_ntfy_server",
      "notif_discord_webhook",
      "notif_pushover_token", "notif_pushover_user",
      "notif_enabled",
    ];
    for (const key of allowed) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== "string" || body[key].length > 2048) {
          res.status(400).json({ error: `Invalid value for ${key}` }); return;
        }
        if ((key === "support_telegram_url" || key === "support_discord_url") && body[key].trim()) {
          let ok = false;
          try { const u = new URL(body[key].trim()); ok = u.protocol === "https:" && !u.username && !u.password; } catch { ok = false; }
          if (!ok) { res.status(400).json({ error: `${key} must be an https URL` }); return; }
        }
        if (key.startsWith("support_email") && body[key].trim() && !/^[^\s@\r\n]+@[^\s@.]+\.[^\s@.]+$/.test(body[key].trim())) {
          res.status(400).json({ error: `${key} must be a valid email` }); return;
        }
        if (SUPPORT_SECRET_KEYS.has(key) && String(body[key]).trim().length === 0) continue;
        const value = SUPPORT_SECRET_KEYS.has(key)
          ? encryptPlatformSecret(key, String(body[key]).trim())
          : String(body[key]);
        await db.insert(platformSettingsTable)
          .values({ key, value })
          .onConflictDoUpdate({ target: platformSettingsTable.key, set: { value, updatedAt: new Date() } });
      }
    }
    res.json({ success: true });
  } catch (err: any) {
    if (err?.message?.includes("No encryption key is configured")) {
      res.status(503).json({ error: "Platform secret encryption is not configured." });
      return;
    }
    res.status(500).json({ error: "Internal server error" });
  }
});

/* ── ADMIN: Test notification ───────────────────────────────────────────────── */
router.post("/admin/support/notifications/test", requireAdminToken, async (req, res) => {
  try {
    const { channel, ...submitted } = req.body ?? {};
    if (!channel) { res.status(400).json({ error: "channel is required" }); return; }
    const secretSettings: string[] = ({
      ntfy: ["notif_ntfy_topic"],
      telegram: ["notif_telegram_token"],
      discord: ["notif_discord_webhook"],
      pushover: ["notif_pushover_token", "notif_pushover_user"],
    } as Record<string, string[]>)[String(channel)] ?? [];
    const rows = secretSettings.length
      ? await db.select().from(platformSettingsTable)
      : [];
    const settings = { ...submitted };
    for (const key of secretSettings) {
      if (typeof settings[key] === "string" && settings[key].trim()) continue;
      const stored = rows.find(row => row.key === key)?.value ?? "";
      settings[key === "notif_ntfy_topic" ? "topic"
        : key === "notif_telegram_token" ? "token"
        : key === "notif_discord_webhook" ? "webhookUrl"
        : key === "notif_pushover_token" ? "token"
        : "userKey"] = decryptPlatformSecret(key, stored);
    }
    if (channel === "telegram" && !settings.chatId) {
      settings.chatId = decryptPlatformSecret("notif_telegram_chat_id", rows.find(row => row.key === "notif_telegram_chat_id")?.value ?? "");
    }
    const result = await sendTestNotification(channel, settings);
    res.json(result);
  } catch (err: any) {
    logger.error({ err: err?.message }, "support: notification test failed");
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

export default router;
